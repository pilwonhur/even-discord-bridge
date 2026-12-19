// G2 requirements §4, app modules: A1/A2 recorder and microphone, A3 confirm pages, B4 waiting. Fake clock, synthetic PCM.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { CONFIRM_PAGE_CHARS, blockedText, busyText, confirmLines, confirmPages, sendFailure } from '../app/src/confirm.ts';
import type { Sentence } from '../app/src/confirm.ts';
import { stateText } from '../app/src/history.ts';
import { MAX_PCM_BYTES, MicSwitch, Recorder } from '../app/src/recorder.ts';
import { VERDICT_GRACE_MS, endText, waitForAnswer } from '../app/src/wait.ts';
import type { Waited } from '../app/src/wait.ts';
import { MAX_PCM_BYTES as RELAY_MAX, WHISPER_TIMEOUT_MS } from '../src/stt.ts';

const FRAME = 1_600; // 50 ms, as the glasses deliver it
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('A1/A2 recorder', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 }));
  afterEach(() => mock.timers.reset());

  function recorder() {
    const ends: { bytes: number; pcm: Uint8Array; reason: string; at: number }[] = [];
    const seen = { hearing: 0, noSignal: 0 };
    const rec = new Recorder(
      { onHearing: () => seen.hearing++, onEnd: (pcm, reason) => ends.push({ bytes: pcm.length, pcm, reason, at: Date.now() }), onNoSignal: () => seen.noSignal++ },
      () => Date.now(),
    );
    return { rec, ends, seen };
  }

  it('the limit equals the relay limit', () => assert.equal(MAX_PCM_BYTES, RELAY_MAX));

  it('runs from the first audio, not the press: ends at exactly 120.000 s', () => {
    const { rec, ends, seen } = recorder();
    mock.timers.tick(4_000);
    const t0 = Date.now();
    for (let i = 0; i < 1_199; i++) {
      rec.push(new Uint8Array(FRAME)); // half rate, so time and not size ends it
      mock.timers.tick(100);
    }
    assert.equal(ends.length, 0);
    mock.timers.tick(99);
    assert.equal(ends.length, 0, '119.999 s');
    mock.timers.tick(1);
    assert.deepEqual([ends.length, ends[0]!.reason, ends[0]!.at - t0], [1, 'time', 120_000]);
    assert.equal(seen.hearing, 1);
    rec.push(new Uint8Array(FRAME));
    rec.finish();
    mock.timers.tick(10_000);
    assert.equal(ends.length, 1, 'once only');
  });

  it('a late timer does not let audio past 120 s in', () => {
    let t = 0;
    const ends: number[] = [];
    const rec = new Recorder({ onHearing() {}, onEnd: (p) => ends.push(p.length), onNoSignal() {} }, () => t);
    rec.push(new Uint8Array(FRAME));
    t = 119_999;
    rec.push(new Uint8Array(FRAME));
    t = 120_000; // the 120 s timeout itself has not run
    rec.push(new Uint8Array(FRAME));
    assert.deepEqual(ends, [2 * FRAME]);
  });

  it('size: the last chunk is cut to the limit, never dropped or exceeded', () => {
    const { rec, ends } = recorder();
    const chunk = new Uint8Array(1_000_000).fill(7);
    for (let i = 0; i < 4; i++) rec.push(chunk);
    assert.deepEqual([ends.length, ends[0]!.bytes, ends[0]!.reason], [1, MAX_PCM_BYTES, 'size']);
    assert.equal(ends[0]!.pcm.at(-1), 7);
  });

  it('a relay that takes less: 30 s and 960,000 bytes', () => {
    const ends: [number, string][] = [];
    const ev = { onHearing() {}, onEnd: (p: Uint8Array, r: string) => ends.push([p.length, r]), onNoSignal() {} };
    const bySize = new Recorder(ev, () => Date.now(), 30_000);
    bySize.push(new Uint8Array(1_000_000));
    const byTime = new Recorder(ev, () => Date.now(), 30_000);
    for (let i = 0; i < 30; i++) {
      byTime.push(new Uint8Array(FRAME));
      mock.timers.tick(1_000);
    }
    assert.deepEqual(ends, [[960_000, 'size'], [30 * FRAME, 'time']]);
  });

  it('sound missing in the middle is reported however the recording ends; the usual jitter is not', () => {
    const run = (pausedMs: number) => {
      let t = 0;
      const ends: [string, boolean][] = [];
      const rec = new Recorder({ onHearing() {}, onEnd: (_, r, lost) => ends.push([r, lost]), onNoSignal() {} }, () => t);
      for (; t < 10_000; t += 50) rec.push(new Uint8Array(FRAME));
      t += pausedMs; // the page slept: no frames and no timers
      for (let i = 0; i < 100; i++, t += 50) rec.push(new Uint8Array(FRAME));
      rec.finish();
      return ends;
    };
    assert.deepEqual([run(0), run(600), run(20_000)], [[['press', false]], [['press', false]], [['press', true]]]);
  });

  it('an odd byte at the end is removed: whole samples only', () => {
    const { rec, ends } = recorder();
    rec.push(new Uint8Array(1_601));
    rec.push(new Uint8Array(1_600));
    rec.finish();
    assert.equal(ends[0]!.bytes, 3_200);
  });

  it('no audio for 5 s: no signal, no recognition', () => {
    const { rec, ends, seen } = recorder();
    mock.timers.tick(4_999);
    assert.equal(seen.noSignal, 0);
    mock.timers.tick(251);
    assert.deepEqual([seen.noSignal, ends.length], [1, 0]);
    rec.push(new Uint8Array(FRAME));
    assert.equal(seen.hearing, 0, 'audio after the end is ignored');
  });

  it('audio stops for 3 s: ends with what arrived; a shorter gap does not', () => {
    const { rec, ends } = recorder();
    rec.push(new Uint8Array(FRAME));
    mock.timers.tick(2_900);
    rec.push(new Uint8Array(FRAME));
    mock.timers.tick(2_900);
    assert.equal(ends.length, 0);
    mock.timers.tick(500);
    assert.deepEqual([ends.length, ends[0]!.reason, ends[0]!.bytes], [1, 'stall', 2 * FRAME]);
  });

  it('cancel wins over everything that follows', () => {
    const { rec, ends, seen } = recorder();
    rec.push(new Uint8Array(FRAME));
    rec.cancel();
    rec.finish();
    mock.timers.tick(200_000);
    assert.deepEqual([ends.length, seen.noSignal], [0, 0]);
  });
});

describe('A2 microphone switch', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  function bridge() {
    const calls: { on: boolean; answer: (ok: boolean) => void; fail: () => void }[] = [];
    const mic = new MicSwitch((on) => new Promise((res, rej) => calls.push({ on, answer: res, fail: () => rej(new Error('x')) })), () => {});
    return { mic, calls };
  }

  it('cancelled while still opening: closed as soon as it has opened', async () => {
    const { mic, calls } = bridge();
    const open = mic.open();
    mic.close();
    await flush();
    assert.deepEqual(calls.map((c) => c.on), [true]);
    calls[0]!.answer(true);
    await flush();
    assert.deepEqual(calls.map((c) => c.on), [true, false]);
    calls[1]!.answer(true);
    assert.equal(await open, true);
  });

  it('a close that never answers does not block the next recording', async () => {
    const { mic, calls } = bridge();
    const first = mic.open();
    calls[0]!.answer(true);
    await first;
    mic.close(); // returns at once
    await flush();
    const second = mic.open();
    await flush();
    mock.timers.tick(1_500);
    await flush();
    // Whatever happened to the close, the microphone must end up open.
    for (const c of calls.slice(1)) c.answer(true);
    await flush();
    for (const c of calls.slice(1)) c.answer(true);
    assert.equal(await second, true);
  });

  it('refused: reported, nothing left open', async () => {
    const { mic, calls } = bridge();
    const open = mic.open();
    calls[0]!.answer(false);
    assert.equal(await open, false);
    assert.equal(calls.length, 1);
  });

  it('opening never answers: reported after 4 s and closed, also if it opens later', async () => {
    const { mic, calls } = bridge();
    const open = mic.open();
    mock.timers.tick(4_000);
    await flush();
    assert.deepEqual(calls.map((c) => c.on), [true, false]);
    calls[1]!.answer(true);
    assert.equal(await open, false);
    calls[0]!.answer(true); // late
    await flush();
    assert.deepEqual(calls.map((c) => c.on), [true, false, false]);
  });
});

describe('A3 confirm screen', () => {
  const sentence = (text: string, extra: Partial<Sentence> = {}): Sentence => ({ transcriptId: 't', text, chars: [...text].length, maxChars: 1100, sendError: null, ...extra });
  const demo = { alias: 'tf-demo', label: '예시 TF', kind: 'thread' as const, tf_id: 'TF-2099-001' };

  it('pages hold the whole sentence, in order, with nothing lost', () => {
    const text = Array.from({ length: 220 }, (_, i) => `낱말${i}`).join(' ').slice(0, 1100);
    const pages = confirmPages(text);
    assert.ok(pages.length >= 7);
    assert.ok(pages.every((p) => [...p].length <= CONFIRM_PAGE_CHARS));
    assert.equal(pages.join('').replace(/\s/g, ''), `“${text}”`.replace(/\s/g, ''));
  });

  it('every page shows page, length and target, can send, and fits the lens container', () => {
    const s = sentence('가'.repeat(1100));
    const pages = confirmPages(s.text);
    pages.forEach((p, i) => {
      const out = confirmLines(s, pages, i, demo, '').join('\n');
      assert.ok(out.includes(`${i + 1}/${pages.length}`) && out.includes('1,100자') && out.includes('예시 TF') && out.includes('누르기 = 전송') && out.includes(p));
      assert.ok(out.length < 2_000);
    });
    const one = confirmLines(sentence('짧은 질문'), confirmPages('짧은 질문'), 0, null, '').join('\n');
    assert.ok(!one.includes('1/1') && !one.includes('넘기기'));
  });

  it('too long: says the numbers and what to do, offers no send', () => {
    const s = sentence('가'.repeat(1240), { sendError: 'text_too_long' });
    assert.equal(blockedText(s), '1,240자 · 최대 1,100자 — 나눠서 다시 말해 주세요');
    const out = confirmLines(s, confirmPages(s.text), 3, demo, '').join('\n');
    assert.ok(out.includes('보낼 수 없음') && out.includes('1,240자') && !out.includes('전송'));
  });

  it('send errors: kept for another press, blocked, speak again, or not sure', () => {
    for (const [status, code, want] of [
      [409, 'channel_busy', 'stay'], [429, 'rate_limited', 'stay'], [503, 'relay_not_ready', 'stay'], [400, 'text_too_long', 'blocked'], [400, 'post_too_long', 'blocked'],
      [410, 'transcript_expired', 'respeak'], [0, 'network', 'unsure'], [0, 'timeout', 'unsure'], [502, 'http_502', 'unsure'], [404, 'http_404', 'unsure'], [500, 'internal_error', 'unsure'],
    ] as const) assert.equal(sendFailure(status, code), want, code);
    assert.equal(busyText(86_400), '이전 질문의 답을 기다리는 중 (최대 87초)');
    assert.match(busyText(null), /Mac에서 정리/);
    assert.equal(busyText(undefined), '이전 질문의 답을 기다리는 중', 'older relay');
  });
});

describe('B4 waiting in the app', () => {
  /** A relay double on a fake clock. get() takes `took(waitS)` ms, then answers or fails. */
  function run(o: { first?: Waited | null; knownEnd?: number; answer: (t: number) => Waited | 'fail'; took?: (waitS: number) => number; alive?: (t: number) => boolean }) {
    let t = 0;
    const gets: { at: number; waitS: number; timeoutMs: number }[] = [];
    const views: number[] = [];
    const end = waitForAnswer<Waited>(
      o.first === undefined ? { status: 'awaiting_reply', done: false, remaining_ms: 240_000 } : o.first,
      {
        now: () => t,
        sleep: async (ms) => void (t += ms),
        alive: () => (o.alive ? o.alive(t) : true),
        get: async (waitS, timeoutMs) => {
          gets.push({ at: t, waitS, timeoutMs });
          assert.ok(gets.length < 1_000, 'must not spin');
          const a = o.answer(t);
          t += a === 'fail' ? timeoutMs : (o.took?.(waitS) ?? waitS * 1_000);
          if (a === 'fail') throw new Error('network');
          return o.answer(t) as Waited;
        },
        onView: (_, endsAt) => views.push(endsAt),
        onRetry: () => {},
        fatal: async () => false,
      },
      o.knownEnd ?? null,
    );
    return end.then((e) => ({ end: e, t, gets, views }));
  }
  const relay = (decided: number) => (t: number): Waited => (t >= decided ? { status: 'timed_out', done: true, remaining_ms: null } : { status: 'awaiting_reply', done: false, remaining_ms: 240_000 - t });

  it('follows the relay to its verdict at 240 s; no request outlasts the wait', async () => {
    const r = await run({ answer: relay(240_000) });
    assert.equal(r.end.kind, 'done');
    assert.ok(r.t >= 240_000 && r.t <= 240_000 + VERDICT_GRACE_MS, String(r.t));
    for (const g of r.gets) assert.ok(g.at + g.waitS * 1_000 <= 240_000 + 1 && g.at + g.timeoutMs <= 240_000 + VERDICT_GRACE_MS + 1, JSON.stringify(g));
  });

  it('never connected again: stops at the deadline and says offline, not "no answer"', async () => {
    const r = await run({ answer: (t) => (t < 50_000 ? relay(240_000)(t) : 'fail') });
    assert.equal(r.end.kind, 'offline');
    assert.ok(r.t >= 240_000 && r.t <= 240_000 + VERDICT_GRACE_MS, String(r.t));
    assert.equal(endText('offline', 'awaiting_reply', 'Chris').title, '확인 불가 · 연결 끊김');
  });

  it('a short break is retried and the answer arrives normally', async () => {
    const r = await run({ answer: (t) => (t >= 100_000 ? { status: 'completed', done: true } : t >= 30_000 && t < 60_000 ? 'fail' : relay(240_000)(t)) });
    assert.deepEqual([r.end.kind, (r.end as any).view.status], ['done', 'completed']);
  });

  it('post not confirmed by the provisional deadline: the app stops by itself', async () => {
    for (const status of ['delivery_unknown', 'sending']) {
      const v = (t: number): Waited => ({ status, done: false, remaining_ms: Math.max(0, 240_000 - t) });
      const r = await run({ first: v(0), answer: v });
      assert.equal(r.end.kind, 'unconfirmed', status);
      assert.ok(r.t <= 240_000 + VERDICT_GRACE_MS);
    }
  });

  it('reopened after 200 s: 40 s are left, not 240 s — also before the relay has answered', async () => {
    const r = await run({ first: null, knownEnd: 40_000, answer: () => 'fail' });
    assert.equal(r.end.kind, 'offline');
    assert.ok(r.t <= 40_000 + VERDICT_GRACE_MS, String(r.t));
  });

  it('screen closed: stops without an outcome', async () => {
    const r = await run({ answer: relay(240_000), alive: (t) => t < 30_000 });
    assert.equal(r.end.kind, 'stopped');
  });

  it('the endings read differently', () => {
    const t = ['timed_out', 'ambiguous_response', 'failed', 'delivery_unknown'].map((s) => endText('done', s, 'Dana').title);
    assert.equal(new Set(t).size, 4);
    assert.match(endText('done', 'timed_out', 'Dana').body, /Dana/);
    const item = { request_id: 'x', created_at: 0, question: null, done: true, reply_available: false, late_reply: false, target: null as any };
    assert.deepEqual(['timed_out', 'failed', 'ambiguous_response'].map((status) => stateText({ ...item, status })), ['시간 초과', '전송 실패', '답 연결 불확실']);
    assert.equal(stateText({ ...item, status: 'delivery_unknown', done: false }), '게시 확인 안 됨');
  });
});

describe('A-6 time limits fit together', () => {
  it('the app waits longer than upload + whisper', async () => {
    const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../app/src/api.ts', import.meta.url), 'utf8'));
    const ms = Number(/TRANSCRIBE_TIMEOUT_MS = ([\d_]+)/.exec(src)![1]!.replaceAll('_', ''));
    assert.ok(ms >= 60_000 + WHISPER_TIMEOUT_MS + 5_000);
  });
});
