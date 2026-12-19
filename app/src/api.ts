// Relay client (docs/p1/P1-design.md §4). The device token comes from pairing and lives in Even app
// storage; nothing secret is bundled.
import { HISTORY_MAX } from './history.ts';
import type { LiveIo, LiveText } from './live.ts';
import type { RecentItem } from './history.ts';
import type { TargetItem, TargetView } from './targets.ts';

export const RELAY = import.meta.env.VITE_RELAY_ORIGIN as string; // app/.env.local (untracked); vite.config.ts refuses to run without it

export class RelayError extends Error {
  status: number;
  code: string;
  /** Error body (e.g. 409 target_* carries the current target and a notice). */
  data: Record<string, unknown>;
  constructor(status: number, code: string, data: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** UUID v4 without crypto.randomUUID (not available on the http:// dev origin, which is not a secure context). */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

async function call<T>(path: string, o: { method?: string; token?: string; json?: unknown; body?: Uint8Array<ArrayBuffer>; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  let body: string | Uint8Array<ArrayBuffer> | undefined;
  if (o.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.json);
  } else if (o.body) {
    headers['content-type'] = 'application/octet-stream';
    body = o.body;
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? 15_000);
  if (o.signal?.aborted) ctl.abort();
  o.signal?.addEventListener('abort', () => ctl.abort(), { once: true });
  let res: Response;
  let data: T & { error_code?: string };
  // Chromium forgets CORS permissions with 'no-store' and would ask again for every piece of live audio. The relay marks
  // every answer no-store itself.
  const cache = path.startsWith('/v1/live/') ? 'default' : 'no-store';
  try {
    res = await fetch(`${RELAY}${path}`, { method: o.method ?? 'POST', headers, body, cache, signal: ctl.signal });
    // A success whose body was cut off is a lost answer, not an empty one. Error pages need no JSON.
    data = (await (res.ok ? res.json() : res.json().catch(() => ({})))) as T & { error_code?: string };
  } catch (e) {
    throw new RelayError(0, (e as Error).name === 'AbortError' ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }
  if (res.status >= 400) throw new RelayError(res.status, data.error_code ?? `http_${res.status}`, data as Record<string, unknown>);
  return { status: res.status, data };
}

export interface PairingStart {
  pairing_id: string;
  code: string;
  claim_secret: string;
  expires_at: string;
}
export interface Transcript {
  transcript_id: string | null;
  text: string;
  no_speech: boolean;
  audio_ms: number;
  stt_ms: number;
  max_rms: number;
  /** Length as it would be posted, the limit, and why it cannot be sent (relay 0.8+). */
  chars?: number;
  max_chars?: number;
  send_error?: string | null;
}
export interface AskView {
  request_id: string;
  status: string;
  done: boolean;
  reply_available: boolean;
  reply: string;
  late_reply: boolean;
  error_code: string | null;
  /** Where the question went (relay with multi-target; absent on older relays). */
  target?: TargetView;
  /** Relay 0.8+: is the question on Discord (null = not known), and what is left of the wait (null once done). */
  posted?: boolean | null;
  timeout_ms?: number;
  remaining_ms?: number | null;
}
export interface TargetsView {
  current: TargetView;
  targets: TargetItem[];
  /** Set once when a stored target became unusable and the relay moved the device back to Chris. */
  notice: string | null;
  /** Longest recording this relay accepts; absent on relays before 0.8, which stop at 30 s. */
  max_audio_ms?: number;
  /** The relay offers live text while speaking (absent if switched off there or without whisper-server). */
  live_text?: boolean;
}

/** Upload allowance (60 s: 3.84 MB at about 0.5 Mbit/s) + the relay's whisper limit (60 s) + margin. Must stay above the
 *  relay's own limit, or the app gives up first and the retry meets stt_busy (PRD A-6). */
export const TRANSCRIBE_TIMEOUT_MS = 130_000;

const jsonCall = <T>(token: string, path: string, json: unknown, timeoutMs: number, signal?: AbortSignal) => call<T>(path, { token, json, timeoutMs, signal }).then((r) => r.data);

/** Live text while speaking (live.ts). Short limits: being late is as bad as failing, and failing only ends the live text. */
export const liveIo = (token: string): LiveIo<Transcript> => ({
  start: (signal) => jsonCall<{ live_id: string }>(token, '/v1/live/start', {}, 5_000, signal).then((d) => d.live_id),
  audio: (id, seq, pcm, signal) => call<{ batch_only: string | null }>('/v1/live/audio', { token, body: pcm, headers: { 'x-live': id, 'x-seq': String(seq) }, timeoutMs: 6_000, signal }).then((r) => r.data),
  text: (id, rev, signal) => call<LiveText>('/v1/live/text', { method: 'GET', token, headers: { 'x-live': id, 'x-seq': String(rev) }, timeoutMs: 15_000, signal }).then((r) => r.data),
  finish: (id, bytes, stats, signal) => jsonCall<Transcript>(token, '/v1/live/finish', { live_id: id, bytes, stats }, 70_000, signal), // the relay's whisper limit is 60 s
  cancel: (id) => jsonCall(token, '/v1/live/cancel', { live_id: id }, 5_000),
});

export const api = {
  pairingStart: () => call<PairingStart>('/v1/pairing/start'),
  pairingClaim: (pairing_id: string, claim_secret: string) =>
    call<{ status: 'pending' | 'approved'; device_id?: string; device_token?: string }>('/v1/pairing/claim', { json: { pairing_id, claim_secret } }),
  transcribe: (token: string, pcm: Uint8Array<ArrayBuffer>, signal?: AbortSignal) => call<Transcript>('/v1/transcriptions', { token, body: pcm, timeoutMs: TRANSCRIBE_TIMEOUT_MS, signal }),
  /** Answers as soon as the relay has stored the question, so the app knows its ID before waiting (PRD A-15).
   *  target = the alias the confirm screen showed; the relay refuses (409) rather than send elsewhere. */
  ask: (token: string, transcriptId: string, key: string, target?: string) =>
    call<AskView>('/v1/ask', { token, json: { transcript_id: transcriptId, wait_seconds: 0, ...(target ? { target } : {}) }, headers: { 'idempotency-key': key }, timeoutMs: 40_000 }),
  targets: (token: string) => call<TargetsView>('/v1/targets', { method: 'GET', token }),
  selectTarget: (token: string, target: string) => call<{ current: TargetView }>('/v1/targets/select', { token, json: { target } }),
  displayed: (token: string, id: string, sinceSpeechEndMs?: number) =>
    call<{ recorded: boolean }>(`/v1/ask/${id}/displayed`, { token, json: { page: 1, ...(sinceSpeechEndMs !== undefined ? { since_speech_end_ms: sinceSpeechEndMs } : {}) } }),
  /** The device's last questions, newest first (relay 0.6+; older relays answer 404 not_found). */
  recent: (token: string, limit = HISTORY_MAX) => call<{ items: RecentItem[] }>(`/v1/ask/recent?limit=${limit}`, { method: 'GET', token }),
  askGet: (token: string, id: string, wait = 0, timeoutMs = (wait + 15) * 1000) => call<AskView>(`/v1/ask/${id}?wait=${wait}`, { method: 'GET', token, timeoutMs }),
};
