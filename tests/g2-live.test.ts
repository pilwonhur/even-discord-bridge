// Live text while speaking (G2 requirements §3 C, test C2): relay rules, the app's side of it, and the app
// together with the relay in g2-live-e2e.test.ts. Fake recogniser; speed and accuracy are measured elsewhere.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { unseen } from '../app/src/confirm.ts';
import { LiveCall, LiveWindow } from '../app/src/live.ts';
import type { LiveIo } from '../app/src/live.ts';
import { loadConfig } from '../src/config.ts';
import { LiveHub, Stabiliser, leadingSilenceS, runaway } from '../src/live.ts';
import type { LiveRecogniser, Segment } from '../src/live.ts';
import { createLogger } from '../src/log.ts';
import { call, harness, pairDevice } from './helpers.ts';
import type { Harness } from './helpers.ts';

const S = 32_000;
const loud = (seconds: number) => {
  const b = Buffer.alloc(seconds * S);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(i % 64 < 32 ? 4000 : -4000, i);
  return b;
};
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(ok: () => boolean, what = 'condition'): Promise<void> {
  for (const end = Date.now() + 3_000; !ok(); await tick()) assert.ok(Date.now() < end, what);
}
const seg = (text: string, end_s = 1): Segment[] => [{ end_s, text }];

class FakeLive implements LiveRecogniser {
  jobs: { seconds: number; signal: AbortSignal; res: (s: Segment[]) => void; rej: (e: Error) => void }[] = [];
  /** Answer at once with this; null = the test answers. */
  say: ((seconds: number) => Segment[]) | null = null;
  up = true;
  closed = 0;
  available = () => this.up;
  warm() {}
  close() {
    this.closed++;
  }
  segments(pcm: Buffer, signal: AbortSignal): Promise<Segment[]> {
    const seconds = pcm.length / S;
    if (this.say) return Promise.resolve(this.say(seconds));
    return new Promise((res, rej) => this.jobs.push({ seconds, signal, res, rej }));
  }
}

describe('live text: which words are shown as fixed', () => {
  it('two equal passes fix a word; fixed words never change', () => {
    const v = new Stabiliser();
    v.apply(seg('오늘 회의는'), 2);
    assert.deepEqual([v.fixed, v.open], [[], ['오늘', '회의는']]);
    v.apply(seg('오늘 회의를 세'), 3);
    assert.deepEqual([v.fixed, v.open], [['오늘'], ['회의를', '세']]);
    v.apply(seg('어제 회의를 세 시'), 4);
    assert.deepEqual([v.fixed, v.open], [['오늘', '회의를', '세'], ['시']]);
  });

  it('a pass with one word more or less before the fixed end neither repeats nor loses words', () => {
    const v = new Stabiliser();
    for (let i = 0; i < 2; i++) v.apply(seg('두 번째 발표는 연구이고'), 4);
    v.apply(seg('두번째 발표는 연구이고 세 번째'), 5);
    v.apply(seg('두 번 째 발표는 연구이고 세 번째 발표'), 6);
    assert.equal([...v.fixed, ...v.open].join(' '), '두 번째 발표는 연구이고 세 번째 발표');
  });

  it('the window moves on after finished segments, without repeating the word at the cut', () => {
    const v = new Stabiliser();
    const a = { end_s: 6, text: '오늘 회의를 세 시에' };
    v.apply([a, { end_s: 13, text: '시작해 줘' }], 13);
    v.apply([a, { end_s: 14, text: '시작해 줘 그리고' }], 14);
    assert.equal(v.startS, 6);
    v.apply([{ end_s: 9, text: '시에 시작해 줘 그리고 다음' }], 9);
    v.apply([{ end_s: 10, text: '시작해 줘 그리고 다음 주' }], 10);
    assert.equal([...v.fixed, ...v.open].join(' '), '오늘 회의를 세 시에 시작해 줘 그리고 다음 주');
  });

  it('a window that never settles is cut after 24 s, so passes stay short', () => {
    const v = new Stabiliser();
    for (let s = 2; s <= 30 && !v.startS; s += 2) v.apply([{ end_s: s / 2, text: `말${s}` }, { end_s: s, text: `또${s}` }], s);
    assert.equal(v.startS, 12);
  });

  it('loops and impossible amounts of text are thrown away', () => {
    assert.ok(runaway('네 네 네 네 네'.split(' '), 5));
    assert.ok(runaway('가 나 가 나 가 나 가 나'.split(' '), 10));
    assert.ok(runaway(Array.from({ length: 40 }, (_, i) => `w${i}`), 3));
    assert.ok(!runaway('네 네 알겠습니다 정말 정말 고맙습니다'.split(' '), 5));
    const v = new Stabiliser();
    v.apply(seg('안녕하세요 반갑습니다'), 2);
    assert.equal(v.apply(seg('네 네 네 네 네 네'), 3), false);
    assert.deepEqual(v.open, ['안녕하세요', '반갑습니다']);
  });

  it('quiet at the start is found in 50 ms steps', () => {
    assert.equal(leadingSilenceS(Buffer.concat([Buffer.alloc(S), loud(1)]), 500), 1);
    assert.equal(leadingSilenceS(Buffer.alloc(2 * S), 500), 2);
  });
});

describe('live text: sessions on the Mac (C2)', () => {
  let rec: FakeLive, hub: LiveHub, logs: string[];
  beforeEach(() => {
    rec = new FakeLive();
    logs = [];
    hub = new LiveHub({ recogniser: rec, minRms: 500, logger: createLogger([], (l) => logs.push(l)) });
  });
  afterEach(() => hub.close());

  it('cancel: the running pass is stopped, its result ignored, the audio released', async () => {
    const id = hub.start('a')!;
    hub.push('a', id, 0, loud(1));
    await until(() => rec.jobs.length === 1);
    hub.cancel('a', id);
    assert.ok(rec.jobs[0]!.signal.aborted);
    rec.jobs[0]!.res(seg('늦은 결과'));
    await tick();
    assert.deepEqual([hub.heldBytes, hub.push('a', id, 1, loud(1)), hub.take('a', id, 2)], [0, undefined, null]);
  });

  it('a missing piece ends the live text and the finish; a repeated piece is taken once', async () => {
    const id = hub.start('a')!;
    hub.push('a', id, 0, loud(1));
    hub.push('a', id, 1, loud(1));
    hub.push('a', id, 1, loud(1));
    assert.equal(hub.heldBytes, 2 * S);
    assert.equal(hub.push('a', id, 3, loud(1))!.batch_only, 'gap');
    assert.deepEqual([hub.heldBytes, hub.take('a', id, 3 * S)], [0, null]);
  });

  it('finish hands over exactly the recording; too little audio is refused', () => {
    const one = hub.start('a')!;
    hub.push('a', one, 0, loud(2));
    assert.equal(hub.take('a', one, 2 * S - 1_600)!.length, 2 * S - 1_600);
    const two = hub.start('a')!;
    hub.push('a', two, 0, loud(1));
    assert.equal(hub.take('a', two, 2 * S), null);
  });

  it('one pass at a time; audio that came meanwhile is in the next one', async () => {
    const id = hub.start('a')!;
    for (let i = 0; i < 4; i++) hub.push('a', id, i, loud(1));
    await tick();
    assert.deepEqual(rec.jobs.map((j) => j.seconds), [1]);
    rec.jobs[0]!.res(seg('하나'));
    await until(() => rec.jobs.length === 2);
    assert.equal(rec.jobs[1]!.seconds, 4);
  });

  it('the final recognition stops passes and no new one starts before it is done', async () => {
    const id = hub.start('a')!;
    hub.push('a', id, 0, loud(1));
    await until(() => rec.jobs.length === 1);
    let done!: () => void;
    const f = hub.final(() => new Promise<void>((r) => (done = r)));
    assert.ok(rec.jobs[0]!.signal.aborted);
    rec.jobs[0]!.rej(new Error('aborted'));
    await tick();
    hub.push('a', id, 1, loud(1));
    await tick();
    assert.equal(rec.jobs.length, 1);
    done();
    await f;
    hub.push('a', id, 2, loud(1));
    await until(() => rec.jobs.length === 2);
    assert.equal(hub.push('a', id, 3, loud(1))!.batch_only, null);
  });

  it('a failing recogniser ends the live text only', async () => {
    const id = hub.start('a')!;
    hub.push('a', id, 0, loud(1));
    await until(() => rec.jobs.length === 1);
    rec.jobs[0]!.rej(new Error('down'));
    const v = await hub.wait('a', id, 0, 1_000, () => false);
    assert.equal(v!.batch_only, 'recogniser_failed');
    assert.equal(hub.heldBytes, 0);
  });

  it('at most 120 s are held; other devices cannot see a session; a third device waits its turn', () => {
    const id = hub.start('a')!;
    for (let i = 0; i < 12; i++) hub.push('a', id, i, Buffer.alloc(320_000));
    assert.equal(hub.push('a', id, 12, Buffer.alloc(64_000))!.batch_only, 'too_long');
    assert.equal(hub.heldBytes, 0);
    assert.equal(hub.push('b', id, 13, loud(1)), undefined);
    const b = hub.start('b');
    assert.ok(b && b !== id);
    assert.equal(hub.start('c'), null);
    assert.ok(hub.start('a')); // replaces its own
  });

  it('silence is not sent to the recogniser, and words after it are', async () => {
    const id = hub.start('a')!;
    for (let i = 0; i < 5; i++) hub.push('a', id, i, Buffer.alloc(S));
    await tick();
    assert.equal(rec.jobs.length, 0);
    hub.push('a', id, 5, loud(1));
    await until(() => rec.jobs.length === 1);
    assert.ok(rec.jobs[0]!.seconds <= 1.4, String(rec.jobs[0]!.seconds));
  });
});

describe('sent straight away only if it is what was shown', () => {
  it('measured pairs of live and final text: speech goes, noise and differences ask', () => {
    for (const [seen, text] of [
      ['오늘 일정', '오늘 일정 알려줘.'],
      ['세미나오.', '세미나 언제야?'],
      ['이번 탈 지출 내역을 항목별로 요약해서 표루시킬 수', '이번 탈 지출 내역을 항목별로 요약해서 표로 보여줘.'],
    ] as const) assert.equal(unseen(seen, text), '', text);
    for (const [seen, text, why] of [
      ['', '감사합니다.', /나오지 않음/],
      [' ', 'MBC 뉴스 이준범입니다.', /나오지 않음/],
      ['[구독 / 좋아요]', '[끝까지 다가오는 중] [끝까지 다가오는 중]', /말소리가 아닐/],
      ['[감사합니다]', '감사합니다.', /나오지 않음/],
      ['내일 회의를 취소해 줘', '날씨였습니다.', /다름/],
      ['임시로 들린 문장 입니다', '최종으로 확정된 문장입니다', /다름/], // only the ending is the same (60 %)
      ['내일 회의를', `내일 회의를 ${'가나다라마 '.repeat(6)}`, /다름/],
    ] as const) assert.match(unseen(seen, text), why, text);
  });
  it('1,100 characters are compared quickly enough for a phone', () => {
    const long = Array.from({ length: 1_100 }, (_, i) => String.fromCharCode(0xac00 + ((i * 37) % 900))).join('');
    const t0 = performance.now();
    assert.equal(unseen(long.slice(0, 1_090), long), '');
    assert.ok(performance.now() - t0 < 300);
  });
});

describe('live text: setting', () => {
  const on = (v?: string) => loadConfig({ RELAY_CLIENT_TOKEN: 'x'.repeat(32), RELAY_PRINCIPAL_ID: 'owner', ...(v === undefined ? {} : { RELAY_LIVE_STT: v }) }).liveStt;
  it('on by default, RELAY_LIVE_STT=0 switches it off', () => assert.deepEqual([on(), on(''), on('1'), on('0')], [true, true, true, false]));
});

describe('live text: relay API', () => {
  let h: Harness, rec: FakeLive, dev: { token: string; principalId: string };
  const post = (path: string, headers: Record<string, string>, body: Buffer | string) =>
    fetch(`${h.base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${dev.token}`, ...headers }, body: typeof body === 'string' ? body : new Uint8Array(body) }).then(async (r) => ({ status: r.status, json: (await r.json()) as any }));
  const audio = (id: string, seq: number, pcm: Buffer) => post('/v1/live/audio', { 'content-type': 'application/octet-stream', 'x-live': id, 'x-seq': String(seq) }, pcm);
  const finish = (id: string, bytes: number, stats = {}) => call(h, '/v1/live/finish', { token: dev.token, json: { live_id: id, bytes, stats } });
  afterEach(() => h.close());

  it('switched off: no route, not offered, batch recognition as before', async () => {
    h = await harness();
    dev = await pairDevice(h);
    assert.equal((await call(h, '/v1/live/start', { token: dev.token, json: {} })).status, 404);
    assert.ok(!('live_text' in (await call(h, '/v1/targets', { method: 'GET', token: dev.token })).json));
    const t = await post('/v1/transcriptions', { 'content-type': 'application/octet-stream' }, loud(1));
    assert.equal(t.status, 200);
    assert.ok(t.json.transcript_id);
  });

  it('provisional text cannot be sent, stored or logged; finish recognises the whole recording', async () => {
    rec = new FakeLive();
    rec.say = () => seg('임시로 들린 비밀 문장');
    h = await harness({ live: rec });
    dev = await pairDevice(h);
    assert.equal((await call(h, '/v1/targets', { method: 'GET', token: dev.token })).json.live_text, true);
    const { json } = await call(h, '/v1/live/start', { token: dev.token, json: {} });
    for (let i = 0; i < 3; i++) assert.deepEqual((await audio(json.live_id, i, loud(1))).status, 200);
    const t = await fetch(`${h.base}/v1/live/text`, { headers: { authorization: `Bearer ${dev.token}`, 'x-live': json.live_id, 'x-seq': '0' } }).then((r) => r.json() as any);
    assert.match(`${t.fixed} ${t.open}`, /임시로/);
    assert.deepEqual(Object.keys(t).sort(), ['batch_only', 'fixed', 'open', 'rev']);
    assert.equal((await call(h, '/v1/ask', { token: dev.token, json: { transcript_id: json.live_id, wait_seconds: 0 } })).status, 404);
    const f = await finish(json.live_id, 3 * S, { updates: 2, secret: 7, first_text_ms: '임시로' });
    assert.equal(f.status, 200);
    assert.equal(f.json.audio_ms, 3_000);
    assert.ok(f.json.transcript_id && !f.json.text.includes('임시로'));
    assert.ok(!h.logs.join('\n').includes('임시로') && !h.logs.join('\n').includes('secret'));
    assert.ok(h.logs.some((l) => l.includes('"live_app"') && l.includes('"updates":2')));
    assert.equal(h.relayPosts(), 0);
    assert.equal((await finish(json.live_id, 3 * S)).status, 409);
  });

  it('gap → finish refused, the normal upload works; Siri cannot use it; closing the relay stops the recogniser', async () => {
    rec = new FakeLive();
    rec.say = () => seg('하나');
    h = await harness({ live: rec });
    dev = await pairDevice(h);
    assert.equal((await h.ask({}, {})).status, 400);
    const { json } = await call(h, '/v1/live/start', { token: dev.token, json: {} });
    await audio(json.live_id, 0, loud(1));
    assert.equal((await audio(json.live_id, 2, loud(1))).json.batch_only, 'gap');
    assert.deepEqual([(await finish(json.live_id, 2 * S)).status, (await audio('nope', 0, loud(1))).status], [409, 404]);
    assert.equal((await post('/v1/transcriptions', { 'content-type': 'application/octet-stream' }, loud(2))).status, 200);
    const other = await call(h, '/v1/live/start', { token: 'voice-client-token-0123456789abcdef0123456789', json: {} });
    assert.equal(other.status, 403);
    await h.restart();
    assert.equal(rec.closed, 1);
  });
});

describe('live text: the app side', () => {
  const frame = new Uint8Array(1_600);
  function rig(over: Partial<LiveIo<any>> = {}) {
    const sent: { seq: number; bytes: number }[] = [];
    const seen = { finish: 0, cancel: 0, changes: 0, log: [] as string[] };
    const io: LiveIo<any> = {
      start: async () => 'id',
      audio: async (_id, seq, pcm) => (sent.push({ seq, bytes: pcm.length }), { batch_only: null }),
      text: (_id, _rev, signal) => new Promise((_r, x) => signal.addEventListener('abort', () => x(new Error('abort')))),
      finish: async () => (seen.finish++, { transcript_id: 't', text: '전체 문장' } as any),
      cancel: async () => seen.cancel++,
      ...over,
    };
    return { sent, seen, live: new LiveCall(io, { onChange: () => seen.changes++, log: (m) => seen.log.push(m) }) };
  }
  const speak = (live: LiveCall<any>, seconds: number) => {
    for (let i = 0; i < seconds * 20; i++) live.push(frame);
  };
  const never = new AbortController().signal;

  it('sends every byte once, in order, and the rest at the end', async () => {
    const { live, sent, seen } = rig();
    for (let i = 0; i < 3; i++) (speak(live, 1), await tick());
    speak(live, 0.5);
    assert.equal((await live.finish(112_000, never))!.text, '전체 문장');
    assert.deepEqual(sent.map((x) => x.seq), sent.map((_, i) => i));
    assert.equal(sent.reduce((n, x) => n + x.bytes, 0), 112_000);
    assert.deepEqual([seen.finish, seen.cancel], [1, 0]);
  });

  it('a lost answer is sent again with the same number; a second loss ends the live text only', async () => {
    let lose = 1;
    const seqs: number[] = [];
    const flaky = async (_: string, seq: number) => {
      seqs.push(seq);
      if (lose-- > 0) throw Object.assign(new Error('network'), { code: 'network', status: 0 });
      return { batch_only: null };
    };
    const a = rig({ audio: flaky });
    speak(a.live, 1);
    await until(() => seqs.length === 2);
    assert.deepEqual([seqs, a.live.off], [[0, 0], null]);
    lose = 9;
    const b = rig({ audio: flaky });
    speak(b.live, 1);
    await until(() => b.live.off !== null);
    assert.equal(b.live.off, 'network');
    assert.equal(await b.live.finish(32_000, never), null);
    assert.deepEqual([b.seen.finish, b.seen.cancel, b.seen.log.length], [0, 1, 1]);
  });

  it('too slow a connection, a relay that says no, or a failed finish: all fall back', async () => {
    const slow = rig({ audio: () => new Promise(() => {}) });
    speak(slow.live, 1);
    await tick();
    speak(slow.live, 16);
    assert.equal(slow.live.off, 'too_slow');
    const no = rig({ start: async () => Promise.reject(Object.assign(new Error(), { code: 'live_busy', status: 409 })) });
    await until(() => no.live.off === 'live_busy');
    const bad = rig({ finish: async () => Promise.reject(Object.assign(new Error(), { code: 'live_incomplete' })) });
    speak(bad.live, 1);
    assert.equal(await bad.live.finish(32_000, never), null);
    assert.equal(bad.live.off, 'finish_live_incomplete');
  });

  it('cancel while the final text is being made: nothing more is shown', async () => {
    const stop = new AbortController();
    const { live, seen } = rig({ audio: () => new Promise(() => {}) });
    speak(live, 1);
    await tick();
    const f = live.finish(32_000, stop.signal);
    void f.catch(() => {});
    stop.abort();
    assert.equal(live.off, 'cancelled');
    assert.deepEqual([seen.cancel, seen.finish, seen.log], [1, 0, []]);
  });

  it('the lens window: words are added in place, it only moves on when full', () => {
    const w = new LiveWindow();
    const words = Array.from({ length: 60 }, (_, i) => `낱말${i}`);
    const starts = new Set<string>();
    for (let i = 1; i <= words.length; i++) {
      const t = w.text(words.slice(0, i - 1).join(' '), words[i - 1]!);
      assert.ok(t.endsWith(words[i - 1]!) && t.length <= 112, t);
      starts.add(t.split(' ').slice(0, 2).join(' '));
    }
    assert.ok(starts.size <= 7, [...starts].join('|'));
  });
});
