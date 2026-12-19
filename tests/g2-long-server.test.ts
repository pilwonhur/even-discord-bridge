// G2 requirements §4, server side: A1 (size), A3 (length), A4 (one post per transcript), B1–B4 (deadline).
// Mock Discord, injected clock, synthetic PCM. No real recording, Discord or whisper involved.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.ts';
import { plausiblePost, postedAt, snowflakeTime } from '../src/deadline.ts';
import { MIGRATIONS } from '../src/store/migrations.ts';
import { Store } from '../src/store/store.ts';
import { FakeTranscriber, MAX_PCM_BYTES, cleanTranscript, removeStaleAudio } from '../src/stt.ts';
import { DISCORD_MAX_CHARS, MAX_G2_CHARS, normalizeVoiceText, renderVoiceRequest } from '../src/voice.ts';
import { TOKEN, call, chrisSays, harness, pairDevice, transcriptFor } from './helpers.ts';
import type { Harness } from './helpers.ts';

const MIN = 60_000;
const snowflake = (t: number, low = 1) => String((BigInt(t - 1_420_070_400_000) << 22n) + BigInt(low));

function tone(bytes: number): Buffer {
  const b = Buffer.alloc(bytes);
  for (let i = 0; i + 1 < bytes; i += 2) b.writeInt16LE(i % 64 < 32 ? 4000 : -4000, i);
  return b;
}

async function upload(h: Harness, token: string, body: Buffer) {
  const res = await fetch(`${h.base}/v1/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(body) });
  return { status: res.status, json: (await res.json()) as any };
}

/** G2 question from a ready transcript; wait 0 like the app. */
async function ask(h: Harness, d: { token: string; principalId: string }, o: { text?: string; transcript?: string; key?: string; target?: string } = {}) {
  const transcript = o.transcript ?? transcriptFor(h, d.principalId, o.text ?? '세미나 준비 상황 알려줘');
  const r = await h.ask({ transcript_id: transcript, wait_seconds: 0, ...(o.target ? { target: o.target } : {}) }, { token: d.token, key: o.key ?? randomUUID() });
  await h.settle();
  return { ...r, transcript };
}
const row = (h: Harness, id: string) => h.app.store.get(id)!;
const replyTo = (h: Harness, id: string, text = '답입니다') => chrisSays(h, `${text}\n요청 ID: ${id}`);

async function withDevice(fn: (h: Harness, d: { token: string; principalId: string; deviceId: string }) => Promise<void>, o: Parameters<typeof harness>[0] = {}) {
  const h = await harness(o);
  try {
    await fn(h, await pairDevice(h));
  } finally {
    await h.close();
  }
}

describe('A1 recording size at the relay', () => {
  it('accepts exactly 3,840,000 bytes; one sample more is 413 and never recognised', async () => {
    const stt = new FakeTranscriber('두 분짜리 질문');
    await withDevice(async (h, d) => {
      assert.equal(MAX_PCM_BYTES, 3_840_000);
      const ok = await upload(h, d.token, tone(MAX_PCM_BYTES));
      assert.equal(ok.status, 200);
      assert.equal(ok.json.audio_ms, 120_000);
      const over = await upload(h, d.token, tone(MAX_PCM_BYTES + 2));
      assert.equal(over.status, 413);
      assert.equal(over.json.error_code, 'audio_too_long');
      assert.equal(stt.calls, 1);
    }, { transcriber: stt });
  });

  it('without a Content-Length the answer is still 413, and the relay keeps working', async () => {
    await withDevice(async (h, d) => {
      const status = await new Promise<number>((res, rej) => {
        const req = request(`${h.base}/v1/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/octet-stream' } }, (r) => {
          r.resume();
          res(r.statusCode!);
        });
        req.on('error', rej);
        for (let sent = 0; sent <= MAX_PCM_BYTES; sent += 64_000) req.write(tone(64_000)); // chunked
        req.end();
      });
      assert.equal(status, 413);
      assert.equal((await upload(h, d.token, tone(64_000))).status, 200);
    });
  });
});

describe('A2 cancelled recognition', () => {
  it('a client that goes away stops the transcriber; nothing is stored and the next recording is not refused', async () => {
    let aborted = false;
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    let first = true;
    const stt = {
      model: 'slow',
      available: async () => true,
      transcribe: (_: Buffer, signal?: AbortSignal) => {
        if (!first) return Promise.resolve('다음 질문');
        first = false;
        started();
        return new Promise<string>((_res, rej) => signal!.addEventListener('abort', () => ((aborted = true), rej(new Error('aborted')))));
      },
    };
    await withDevice(async (h, d) => {
      const ctl = new AbortController();
      const p = fetch(`${h.base}/v1/transcriptions`, { method: 'POST', headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(tone(64_000)), signal: ctl.signal }).catch(() => null);
      await running;
      ctl.abort();
      await p;
      for (let i = 0; i < 100 && !aborted; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(aborted, 'transcriber told to stop');
      const next = await upload(h, d.token, tone(64_000));
      assert.equal(next.status, 200);
      assert.equal(next.json.text, '다음 질문');
    }, { transcriber: stt as any });
  });
});

describe('A3 sentence length', () => {
  it('1,100 characters can be sent, 1,101 cannot, and the recognition answer says so already', async () => {
    const stt = new FakeTranscriber('가'.repeat(MAX_G2_CHARS));
    await withDevice(async (h, d) => {
      const ok = await upload(h, d.token, tone(64_000));
      assert.deepEqual([ok.json.chars, ok.json.max_chars, ok.json.send_error], [1100, 1100, null]);
      const sent = await ask(h, d, { transcript: ok.json.transcript_id });
      assert.equal(sent.status, 201);
      assert.ok(h.fake.postsBy(h.app.config.relayBotId).at(-1)!.content.includes('가'.repeat(1100)), 'whole sentence, not shortened');

      stt.text = '나'.repeat(MAX_G2_CHARS + 1);
      const over = await upload(h, d.token, tone(64_000));
      assert.deepEqual([over.json.chars, over.json.send_error], [1101, 'text_too_long']);
      assert.equal([...over.json.text].length, 1101, 'shown in full');
      const refused = await ask(h, d, { transcript: over.json.transcript_id });
      assert.equal(refused.status, 400);
      assert.equal(refused.json.error_code, 'text_too_long');
      assert.match(refused.json.reply, /1100자/);
      assert.equal(h.relayPosts(), 1);
    }, { transcriber: stt });
  });

  it('counts the normalised sentence: extra spaces are free', () => {
    assert.ok(normalizeVoiceText(`${'가 '.repeat(549)}  나나\n\n  `, MAX_G2_CHARS).ok);
    assert.ok(!normalizeVoiceText('가'.repeat(501)).ok, 'Siri stays at 500');
  });

  it('the longest allowed sentence fits into one Discord message with either fixed text', () => {
    for (const voiceActions of ['allowed', 'confirm'] as const) {
      const post = renderVoiceRequest({ requestId: randomUUID(), principalId: `owner.g2.${randomUUID()}`, responderBotId: '9'.repeat(19), voiceActions, text: '가'.repeat(MAX_G2_CHARS), ownerTitle: '대표님' });
      assert.ok(post.length <= DISCORD_MAX_CHARS, `${voiceActions}: ${post.length}`);
    }
  });

  it('a post over 2,000 is not sent and nothing is stored: 1,100 emoji are 2,200 UTF-16 units', async () => {
    await withDevice(async (h, d) => {
      const r = await ask(h, d, { text: '😀'.repeat(1100) });
      assert.equal(r.status, 400);
      assert.equal(r.json.error_code, 'post_too_long');
      assert.equal(h.relayPosts(), 0);
      assert.equal((await ask(h, d)).status, 201, 'the target is not left locked');
    });
  });

  it('speech in brackets survives; known non-speech tags go', () => {
    assert.equal(cleanTranscript('예산(재료비 제외)은 [삼백만 원] 정도'), '예산(재료비 제외)은 [삼백만 원] 정도');
    assert.equal(cleanTranscript('[BLANK_AUDIO] 시작 (웃음소리) 계속 [배경 음악] 끝 (Music playing)'), '시작 계속 끝');
    assert.equal(cleanTranscript('음악 (음악 치료 연구) 이야기'), '음악 (음악 치료 연구) 이야기');
    assert.equal(cleanTranscript('기온은 -3도'), '기온은 -3도');
  });
});

describe('A4 one post per transcript', () => {
  it('same key, or another key with the same transcript: the same request, one post', async () => {
    await withDevice(async (h, d) => {
      const key = randomUUID();
      const a = await ask(h, d, { key });
      const b = await ask(h, d, { key, transcript: a.transcript });
      const c = await ask(h, d, { transcript: a.transcript });
      assert.deepEqual([a.status, b.status, c.status], [201, 200, 200]);
      assert.equal(b.json.request_id, a.json.request_id);
      assert.equal(c.json.request_id, a.json.request_id);
      assert.ok(b.json.replayed && c.json.replayed);
      assert.equal(h.relayPosts(), 1);
      const other = await ask(h, d, { key });
      assert.equal(other.json.error_code, 'idempotency_conflict', 'a key never moves to another sentence');
    });
  });

  it('asking again works after the transcript expired and after the target went away', async () => {
    await withDevice(async (h, d) => {
      const key = randomUUID();
      const a = await ask(h, d, { key });
      h.advance(11 * MIN);
      const b = await ask(h, d, { key, transcript: a.transcript, target: 'no-such-target' });
      assert.equal(b.status, 200);
      assert.equal(b.json.request_id, a.json.request_id);
      const fresh = await ask(h, d, { transcript: transcriptFor(h, d.principalId, '새 질문') });
      assert.equal(fresh.status, 201);
    });
  });

  it('two sends at once: one request', async () => {
    await withDevice(async (h, d) => {
      const transcript = transcriptFor(h, d.principalId, '동시에 두 번');
      const rs = await Promise.all([1, 2, 3].map(() => h.ask({ transcript_id: transcript, wait_seconds: 0 }, { token: d.token, key: randomUUID() })));
      await h.settle();
      assert.equal(new Set(rs.map((r) => r.json.request_id)).size, 1);
      assert.equal(h.relayPosts(), 1);
    });
  });

  it('certainly not posted → the same transcript may be sent again; unknown outcome → never', async () => {
    await withDevice(async (h, d) => {
      h.fake.injectFault({ kind: 'not_sent' });
      const a = await ask(h, d);
      const av = await h.askGet(a.json.request_id, 0, d.token);
      assert.equal(av.json.status, 'failed');
      assert.equal(av.json.posted, false);
      h.fake.injectFault({ kind: 'unknown_without_post' });
      const b = await ask(h, d, { transcript: a.transcript });
      assert.equal(b.status, 201);
      assert.notEqual(b.json.request_id, a.json.request_id);
      assert.equal(row(h, b.json.request_id).status, 'delivery_unknown');
      const c = await ask(h, d, { transcript: a.transcript });
      assert.equal(c.json.request_id, b.json.request_id);
      assert.equal(h.relayPosts(), 0, 'never reposted');
    });
  });

  it('another device cannot use or learn of the transcript', async () => {
    await withDevice(async (h, d) => {
      const a = await ask(h, d);
      const other = await pairDevice(h);
      const r = await ask(h, other, { transcript: a.transcript });
      assert.equal(r.status, 404);
      assert.equal(r.json.request_id, undefined);
    });
  });

  it('busy: says how long at most; unknown delivery has no such time', async () => {
    await withDevice(async (h, d) => {
      const a = await ask(h, d);
      h.advance(100_000);
      const b = await ask(h, d, { text: '다음 질문' });
      assert.equal(b.json.error_code, 'channel_busy');
      assert.equal(b.json.busy_remaining_ms, row(h, a.json.request_id).deadline_at! - h.clock.t);
      replyTo(h, a.json.request_id);
      h.fake.injectFault({ kind: 'unknown_without_post' });
      await ask(h, d, { transcript: b.transcript });
      assert.equal((await ask(h, d, { text: '셋째' })).json.busy_remaining_ms, null);
    });
  });
});

describe('B1 deadline from the Discord post time', () => {
  it('message ID → time; clamped to [send start, now]; confirm-posted range', () => {
    assert.equal(snowflakeTime('175928847299117063'), 1_462_015_105_796); // example ID of the public API reference
    assert.equal(snowflakeTime('abc'), null);
    const r = { created_at: 1_790_000_000_000, send_started_at: 1_790_000_001_000, deadline_at: null, reply_timeout_ms: 240_000 };
    const now = r.send_started_at + 5_000;
    assert.equal(postedAt(r, snowflake(r.send_started_at + 2_000), now), r.send_started_at + 2_000);
    assert.equal(postedAt(r, snowflake(r.send_started_at - 60_000), now), r.send_started_at);
    assert.equal(postedAt(r, snowflake(now + 60_000), now), now);
    assert.ok(plausiblePost(r, snowflake(r.send_started_at - 9_000), now));
    assert.ok(!plausiblePost(r, snowflake(r.send_started_at - 11_000), now));
    assert.ok(!plausiblePost(r, snowflake(now + 11_000), now));
    assert.ok(!plausiblePost(r, 'abc', now));
  });

  it('G2: 239.999 s is in time, 240.000 s is late — whether or not the timer ran', async () => {
    for (const [ms, status, late] of [[239_999, 'completed', false], [240_000, 'timed_out', true]] as const) {
      await withDevice(async (h, d) => {
        const { json } = await ask(h, d);
        const r = row(h, json.request_id);
        assert.equal(r.deadline_at! - r.sent_at!, 240_000);
        h.clock.t = r.sent_at! + ms;
        replyTo(h, json.request_id); // no sweep() here on purpose
        const v = await h.askGet(json.request_id, 0, d.token);
        assert.equal(v.json.status, status);
        assert.equal(v.json.late_reply, late);
        assert.equal(v.json.reply_available, true, 'a late answer can still be read');
        h.app.service.sweep();
        assert.equal(row(h, json.request_id).status, status, 'final results do not flip');
      });
    }
  });

  it('every read ends an expired wait by itself: view, history, next question', async () => {
    for (const read of ['ask', 'recent', 'next'] as const) {
      await withDevice(async (h, d) => {
        const { json } = await ask(h, d);
        h.advance(240_000);
        if (read === 'ask') assert.equal((await h.askGet(json.request_id, 0, d.token)).json.remaining_ms, null);
        else if (read === 'recent') assert.equal((await call(h, '/v1/ask/recent', { method: 'GET', token: d.token })).status, 200);
        else assert.equal((await ask(h, d, { text: '다음' })).status, 201, 'the target is free again');
        assert.equal(row(h, json.request_id).status, 'timed_out');
      });
    }
  });

  it('Siri and CLI keep 120 s, also while a G2 device uses 240 s', async () => {
    const h = await harness();
    try {
      const siri = await h.ask({ text: '안녕', wait_seconds: 0 });
      await h.settle();
      let r = row(h, siri.json.request_id);
      assert.equal(r.deadline_at! - r.sent_at!, 120_000);
      assert.equal(siri.json.timeout_ms, 120_000);
      h.advance(120_000);
      const cli = await h.post('connection_check');
      assert.equal(cli.status, 202);
      r = row(h, cli.json.request_id);
      assert.equal(r.deadline_at! - r.sent_at!, 120_000);
      assert.equal(row(h, siri.json.request_id).status, 'timed_out');
      assert.equal((await h.ask({ text: '가'.repeat(501), wait_seconds: 0 })).json.error_code, 'text_too_long');
    } finally {
      await h.close();
    }
  });

  it('remaining time is relative and falls; a long poll ends with the verdict', async () => {
    await withDevice(async (h, d) => {
      const { json } = await ask(h, d);
      assert.equal(json.timeout_ms, 240_000);
      h.advance(90_000);
      const v = await h.askGet(json.request_id, 0, d.token);
      assert.equal(v.json.remaining_ms, 150_000);
      const poll = h.askGet(json.request_id, 25, d.token);
      h.advance(150_000);
      const t0 = Date.now();
      assert.equal((await poll).json.status, 'timed_out');
      assert.ok(Date.now() - t0 < 2_000);
    });
  });

  it('settings above 240 s are refused at start', () => {
    const env = { RELAY_MODE: 'mock', RELAY_CLIENT_TOKEN: TOKEN, RELAY_PRINCIPAL_ID: 'owner' };
    assert.equal(loadConfig({ ...env, RELAY_REPLY_TIMEOUT_SECONDS: '240' }).replyTimeoutMs, 240_000);
    assert.throws(() => loadConfig({ ...env, RELAY_REPLY_TIMEOUT_SECONDS: '241' }), ConfigError);
    assert.equal(loadConfig(env).replyTimeoutMs, 120_000);
  });
});

describe('B2 recovery never extends the wait', () => {
  it('restart and gateway reconnect keep the deadline', async () => {
    await withDevice(async (h, d) => {
      const { json } = await ask(h, d);
      const { deadline_at, sent_at } = row(h, json.request_id);
      h.advance(100_000);
      await h.restart();
      h.fake.disconnect();
      h.fake.reconnect();
      await h.settle();
      assert.deepEqual([row(h, json.request_id).deadline_at, row(h, json.request_id).sent_at], [deadline_at, sent_at]);
    });
  });

  it('lost response, found by the scan after a restart: the wait counts from the post', async () => {
    await withDevice(async (h, d) => {
      h.fake.disconnect(); // the relay does not see its own post arrive
      h.fake.setChrisMode('silent');
      h.fake.injectFault({ kind: 'lost_response' });
      const t0 = h.clock.t;
      h.fake.reconnect();
      const fetchMessages = h.fake.fetchMessages;
      h.fake.fetchMessages = async () => []; // not visible yet
      const { json } = await ask(h, d);
      assert.equal(row(h, json.request_id).status, 'delivery_unknown');
      h.fake.fetchMessages = fetchMessages;
      h.advance(200_000);
      await h.restart();
      const r = row(h, json.request_id);
      assert.equal(r.status, 'awaiting_reply');
      assert.ok(Math.abs(r.deadline_at! - (t0 + 240_000)) < 1_000, String(r.deadline_at! - t0));
      assert.equal(h.relayPosts(), 1);
    });
  });

  it('a reply that arrived while the relay was down, read after the deadline, is late', async () => {
    await withDevice(async (h, d) => {
      const { json } = await ask(h, d);
      h.advance(10_000);
      h.fake.disconnect();
      replyTo(h, json.request_id); // posted on Discord in time, but the relay receives it after the deadline
      h.advance(230_000);
      await h.restart();
      const v = await h.askGet(json.request_id, 0, d.token);
      assert.equal(v.json.status, 'timed_out');
      assert.equal(v.json.late_reply, true);
    });
  });

  it('the limit is fixed at acceptance: rows waiting with their own deadline keep it', async () => {
    const h = await harness();
    try {
      const { json } = await h.post('connection_check');
      (h.app.config as { replyTimeoutMs: number }).replyTimeoutMs = 60_000;
      await h.restart();
      const r = row(h, json.request_id);
      assert.equal(r.deadline_at! - r.sent_at!, 120_000);
      assert.equal(r.reply_timeout_ms, 120_000);
    } finally {
      await h.close();
    }
  });
});

describe('B3 unknown delivery', () => {
  it('reported at once, counted from the send, and never reposted or released by itself', async () => {
    await withDevice(async (h, d) => {
      h.fake.injectFault({ kind: 'unknown_without_post' });
      const { json } = await ask(h, d);
      const v = await h.askGet(json.request_id, 0, d.token);
      assert.deepEqual([v.json.status, v.json.posted, v.json.done], ['delivery_unknown', null, false]);
      assert.equal(v.json.remaining_ms, 240_000);
      h.advance(300_000);
      h.app.service.sweep();
      assert.equal(row(h, json.request_id).status, 'delivery_unknown', 'the lock stays until an operator looks');
      assert.equal((await h.askGet(json.request_id, 0, d.token)).json.remaining_ms, 0);
      assert.equal((await ask(h, d, { text: '다음' })).json.error_code, 'channel_busy');
      assert.equal(h.relayPosts(), 0);
    });
  });

  it('a matching answer decides it by the provisional deadline', async () => {
    for (const [ms, status] of [[239_999, 'completed'], [240_000, 'timed_out']] as const) {
      await withDevice(async (h, d) => {
        h.fake.injectFault({ kind: 'unknown_without_post' });
        const { json } = await ask(h, d);
        h.clock.t = row(h, json.request_id).send_started_at! + ms;
        replyTo(h, json.request_id);
        const r = row(h, json.request_id);
        assert.equal(r.status, status);
        assert.equal((await h.askGet(json.request_id, 0, d.token)).json.late_reply, status === 'timed_out');
      });
    }
  });

  it('names who was asked', async () => {
    await withDevice(async (h, d) => {
      const { json } = await ask(h, d);
      h.advance(240_000);
      assert.match((await h.askGet(json.request_id, 0, d.token)).json.reply, /^Chris가 제한 시간 안에/);
    });
  });
});

describe('operator tool and upgrade', () => {
  const ADMIN = join(import.meta.dirname, '..', 'src', 'admin.ts');
  const admin = (db: string, ...args: string[]) =>
    new Promise<{ code: number; out: any }>((res) =>
      // A wrong value here must not matter: the request's own limit counts.
      execFile(process.execPath, [ADMIN, ...args], { env: { ...process.env, RELAY_DB_PATH: db, RELAY_REPLY_TIMEOUT_SECONDS: '9999' } }, (e, out) => res({ code: e ? Number(e.code) : 0, out: JSON.parse(out) })),
    );

  it('confirm-posted: deadline = post time + the stored limit; an ID from another time is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-admin-'));
    const db = join(dir, 'relay.sqlite');
    try {
      const now = Date.now();
      const sendStart = now - 30_000;
      const id = randomUUID();
      const store = new Store(db);
      store.insertAccepted({ id, principal_id: 'owner.g2.x', idempotency_key: randomUUID(), body_hash: 'h', target: 'chris-primary', guild_id: '1', channel_id: '2', template: 'free_text', rendered_text: 'x', nonce: 'n', reply_timeout_ms: 240_000 } as any, sendStart);
      store.transition(id, ['accepted'], 'sending', sendStart, { send_started_at: sendStart });
      store.transition(id, ['sending'], 'delivery_unknown', sendStart + 1, {});
      store.close();

      const wrong = await admin(db, 'confirm-posted', id, snowflake(now - 10 * MIN));
      assert.deepEqual([wrong.code, wrong.out.ok], [1, false]);
      const right = await admin(db, 'confirm-posted', id, snowflake(sendStart + 2_000));
      assert.equal(right.out.ok, true);
      const after = new Store(db);
      assert.equal(after.get(id)!.deadline_at, sendStart + 2_000 + 240_000);
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migration 4 on a database of the running version: rows, deadline and lock are kept', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-mig-'));
    const file = join(dir, 'relay.sqlite');
    try {
      // Build a version 3 file with the released migrations.
      const full = new Store(file);
      const waiting = randomUUID();
      const base = { principal_id: 'owner', body_hash: 'h', target: 'chris-primary', guild_id: '1', channel_id: '2', template: 'connection_check', rendered_text: 'x', nonce: 'n' };
      full.insertAccepted({ ...base, id: waiting, idempotency_key: randomUUID() } as any, 1_000);
      full.transition(waiting, ['accepted'], 'sending', 1_000, { send_started_at: 1_000 });
      full.transition(waiting, ['sending'], 'awaiting_reply', 1_500, { discord_message_id: '5', sent_at: 1_500, deadline_at: 121_500 });
      full.close();
      const raw = new DatabaseSync(file);
      raw.exec('DROP INDEX requests_one_per_transcript; ALTER TABLE requests DROP COLUMN transcript_id; ALTER TABLE requests DROP COLUMN reply_timeout_ms; DELETE FROM schema_migrations WHERE version = 4;');
      raw.close();

      const up = new Store(file);
      const r = up.get(waiting)!;
      assert.deepEqual([r.status, r.deadline_at, r.reply_timeout_ms, r.transcript_id], ['awaiting_reply', 121_500, null, null]);
      assert.throws(() => up.insertAccepted({ ...base, id: randomUUID(), idempotency_key: randomUUID() } as any, 2_000), 'still one question per target');
      up.close();
      new Store(file).close(); // opening again applies nothing twice
      assert.deepEqual(MIGRATIONS.map((m) => m.version), [1, 2, 3, 4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recordings left by a killed relay are removed at start, newer ones and other files are not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-clean-'));
    try {
      for (const n of ['relay-stt-old', 'relay-stt-new', 'other-old']) mkdirSync(join(dir, n));
      const old = new Date(Date.now() - 20 * MIN);
      for (const n of ['relay-stt-old', 'other-old']) utimesSync(join(dir, n), old, old);
      assert.equal(await removeStaleAudio(dir), 1);
      assert.deepEqual(['relay-stt-old', 'relay-stt-new', 'other-old'].map((n) => existsSync(join(dir, n))), [false, true, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
