// Test harness: mock-mode app on an ephemeral loopback port with a shared FakeDiscord,
// a controllable clock, a recording sleep and a captured log sink.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import type { App } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { FakeDiscord } from '../src/discord/fake.ts';
import type { MockChrisMode } from '../src/discord/fake.ts';
import type { LiveRecogniser } from '../src/live.ts';
import { createLogger } from '../src/log.ts';
import { FakeTranscriber } from '../src/stt.ts';
import type { Transcriber } from '../src/stt.ts';

export const TOKEN = 'test-client-token-0123456789abcdef0123456789';
export const OTHER_TOKEN = 'other-principal-token-0123456789abcdef01234';
export const VOICE_TOKEN = 'voice-client-token-0123456789abcdef0123456789';
// Made up, and joined here so that secret scanners do not take it for a real token.
export const FAKE_BOT_TOKEN = ['MTAwMDAwMDAwMDAwMDAwMDAx', 'GabcDE', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');

export interface Harness {
  app: App;
  fake: FakeDiscord;
  base: string;
  dir: string;
  logs: string[];
  sleeps: number[];
  clock: { t: number };
  advance(ms: number): void;
  post(template: string, opts?: { key?: string; token?: string | null; body?: unknown; target?: string }): Promise<{ status: number; json: any }>;
  get(id: string, token?: string | null): Promise<{ status: number; json: any }>;
  /** P1: POST /v1/ask with the voice token by default. Does not settle (the call itself long-polls). */
  ask(body: unknown, opts?: { token?: string | null; key?: string }): Promise<{ status: number; json: any }>;
  askGet(id: string, wait?: number, token?: string | null): Promise<{ status: number; json: any }>;
  settle(): Promise<void>;
  restart(): Promise<void>;
  close(): Promise<void>;
  relayPosts(): number;
}

export async function harness(
  o: {
    chris?: MockChrisMode;
    contentIntent?: boolean;
    readinessProblems?: string[];
    dir?: string;
    fake?: FakeDiscord;
    transcriber?: Transcriber;
    /** Live text with this recogniser. Without it live text is off (RELAY_LIVE_STT=0): no test starts whisper-server. */
    live?: LiveRecogniser;
    /** Multi-target registry document (written to <dir>/targets.json and named by RELAY_TARGETS_FILE). */
    targets?: unknown;
  } = {},
): Promise<Harness> {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'relay-test-'));
  if (o.targets !== undefined) writeFileSync(join(dir, 'targets.json'), JSON.stringify(o.targets));
  const env = {
    ...(o.targets !== undefined ? { RELAY_TARGETS_FILE: join(dir, 'targets.json') } : {}),
    RELAY_MODE: 'mock',
    RELAY_CLIENT_TOKEN: TOKEN,
    RELAY_PRINCIPAL_ID: 'owner',
    RELAY_DB_PATH: join(dir, 'relay.sqlite'),
    DISCORD_BOT_TOKEN: FAKE_BOT_TOKEN,
    RELAY_RATE_LIMIT_PER_MINUTE: '1000',
    RELAY_VOICE_TOKEN: VOICE_TOKEN,
    RELAY_LIVE_STT: o.live ? '1' : '0',
  };
  const config = { ...loadConfig(env), port: 0 };
  const clock = { t: Date.UTC(2026, 10, 16, 12, 0, 0) };
  const fake =
    o.fake ??
    new FakeDiscord({
      guildId: config.guildId,
      channelId: config.channelId,
      extraChannelIds: config.targets.all.map((t) => t.channelId),
      relayBotId: config.relayBotId,
      chrisBotId: config.chrisBotId,
      responderBotIds: config.targets.responderBotIds(),
      messageContentIntent: o.contentIntent ?? true,
      readinessProblems: o.readinessProblems ?? [],
      chris: { mode: o.chris ?? 'silent', delayMs: 0 },
      now: () => clock.t,
    });
  const logs: string[] = [];
  const sleeps: number[] = [];

  const build = () =>
    createApp(config, {
      adapter: fake,
      logger: createLogger([config.clientToken, config.discordBotToken, OTHER_TOKEN, VOICE_TOKEN], (l) => logs.push(l)),
      now: () => clock.t,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      sweepIntervalMs: 0,
      extraPrincipals: [{ principalId: 'someone-else', token: OTHER_TOKEN }],
      transcriber: o.transcriber ?? new FakeTranscriber(),
      liveRecogniser: o.live,
    });

  let app = build();
  let base = `http://127.0.0.1:${await app.listen()}`;

  const h: Harness = {
    get app() {
      return app;
    },
    fake,
    get base() {
      return base;
    },
    dir,
    logs,
    sleeps,
    clock,
    advance(ms) {
      clock.t += ms;
    },
    async post(template, p = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/json', 'idempotency-key': p.key ?? randomUUID() };
      const tok = p.token === undefined ? TOKEN : p.token;
      if (tok !== null) headers.authorization = `Bearer ${tok}`;
      const body = p.body ?? { target: p.target ?? 'chris-primary', template, arguments: {} };
      const res = await fetch(`${base}/v1/requests`, { method: 'POST', headers, body: JSON.stringify(body) });
      const json = await res.json().catch(() => ({}));
      await h.settle();
      return { status: res.status, json };
    },
    async get(id, token = TOKEN) {
      const headers: Record<string, string> = {};
      if (token !== null) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${base}/v1/requests/${id}`, { headers });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    },
    async ask(body, p = {}) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (p.key) headers['idempotency-key'] = p.key;
      const tok = p.token === undefined ? VOICE_TOKEN : p.token;
      if (tok !== null) headers.authorization = `Bearer ${tok}`;
      const res = await fetch(`${base}/v1/ask`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    },
    async askGet(id, wait = 0, token = VOICE_TOKEN) {
      const headers: Record<string, string> = {};
      if (token !== null) headers.authorization = `Bearer ${token}`;
      const res = await fetch(`${base}/v1/ask/${id}?wait=${wait}`, { headers });
      return { status: res.status, json: await res.json().catch(() => ({})) };
    },
    async settle() {
      // Let FakeDiscord's setTimeout-based mock replies (delay 0 → ≥1ms) fire.
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 2));
        await app.service.idle();
      }
    },
    async restart() {
      await app.close();
      app = build();
      base = `http://127.0.0.1:${await app.listen()}`;
      await h.settle();
    },
    async close() {
      await app.close();
      if (!o.dir) rmSync(dir, { recursive: true, force: true });
    },
    relayPosts() {
      return fake.postsBy(config.relayBotId).length;
    },
  };
  await h.settle();
  return h;
}

/** Posts a message as the (mock) Chris bot. */
export function chrisSays(h: Harness, content: string, referenceMessageId: string | null = null) {
  return h.fake.post({ authorId: h.app.config.chrisBotId, authorIsBot: true, content, referenceMessageId });
}

/** Plain JSON call (bearer optional). */
export async function call(h: Harness, path: string, init: { method?: string; token?: string | null; json?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.json !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${h.base}${path}`, { method: init.method ?? 'POST', headers, body: init.json === undefined ? undefined : JSON.stringify(init.json) });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}

/** Pairs a G2 device (start → operator approves → claim). */
export async function pairDevice(h: Harness): Promise<{ token: string; deviceId: string; principalId: string }> {
  const s = await call(h, '/v1/pairing/start');
  const claim = { pairing_id: s.json.pairing_id, claim_secret: s.json.claim_secret };
  if (!h.app.store.approvePairing(s.json.code, h.clock.t)) throw new Error('approve failed');
  const c = await call(h, '/v1/pairing/claim', { json: claim });
  if (c.status !== 200) throw new Error(`claim ${c.status}`);
  return { token: c.json.device_token, deviceId: c.json.device_id, principalId: `${h.app.config.principalId}.g2.${c.json.device_id}` };
}

/** A server-side transcript for a device (as if /v1/transcriptions had recognised `text`). */
export function transcriptFor(h: Harness, principalId: string, text: string): string {
  const id = randomUUID();
  h.app.store.insertTranscript({ id, principal_id: principalId, text, audio_ms: 1000, stt_ms: 100, model: 'fake', created_at: h.clock.t });
  return id;
}
