// Waiting for the answer (G2 requirements §3 B-5…B-7). The relay decides when the wait is over; the app follows
// its remaining time and, without a connection, stops by itself instead of retrying forever.

export interface Waited {
  status: string;
  done: boolean;
  /** Absent from relays before 0.8. */
  remaining_ms?: number | null;
  timeout_ms?: number;
}

/** No single poll, retry pause or request may outlast the wait, except this long for the relay's verdict to arrive. */
export const VERDICT_GRACE_MS = 2_000;
export const POLL_S = 25;
/** Relays before 0.8 do not say how long they wait. */
export const FALLBACK_MS = 240_000;

export type WaitEnd<V> =
  | { kind: 'done'; view: V }
  /** The wait is over and the relay still does not know whether the question was posted. */
  | { kind: 'unconfirmed'; view: V }
  /** The wait is over and the relay could not be asked: not the same as "no answer". */
  | { kind: 'offline' }
  /** The screen moved on, or `fatal` handled the error. */
  | { kind: 'stopped' };

export interface WaitDeps<V extends Waited> {
  get(waitS: number, timeoutMs: number): Promise<V>;
  alive(): boolean;
  /** A newer state of the request (for the screen). `endsAt`: end of the wait on now(). */
  onView(v: V, endsAt: number): void;
  onRetry(failures: number): void;
  /** true: not a connection problem and dealt with elsewhere (e.g. the device was revoked). */
  fatal(e: unknown): Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** `knownEnd`: end of the wait on now(), when this resumes one (the app was in the background). */
export async function waitForAnswer<V extends Waited>(first: V | null, d: WaitDeps<V>, knownEnd: number | null = null): Promise<WaitEnd<V>> {
  const now = d.now ?? Date.now; // wall clock: it keeps running while the phone sleeps
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let endsAt = knownEnd ?? now() + FALLBACK_MS;
  let last: V | null = null;
  let failures = 0;
  const take = (v: V) => {
    last = v;
    if (typeof v.remaining_ms === 'number') endsAt = now() + v.remaining_ms;
    if (!v.done) d.onView(v, endsAt);
  };
  if (first) take(first);
  for (;;) {
    if (!d.alive()) return { kind: 'stopped' };
    const seen = last as V | null;
    if (seen?.done) return { kind: 'done', view: seen };
    const left = endsAt - now();
    if (left <= 0 && failures > 0) return { kind: 'offline' };
    // Only a posted question has an answer deadline the relay decides; before that the app stops on its own.
    if (left <= 0 && seen && seen.status !== 'awaiting_reply') return { kind: 'unconfirmed', view: seen };
    try {
      const waitS = Math.max(0, Math.min(POLL_S, left / 1000));
      const v = await d.get(Number(waitS.toFixed(3)), Math.min((POLL_S + 15) * 1000, Math.max(0, left) + VERDICT_GRACE_MS));
      if (!d.alive()) return { kind: 'stopped' };
      failures = 0;
      take(v);
      // Over but not decided yet (a moment's difference between the clocks): do not spin.
      if (!v.done && endsAt - now() <= 0) await sleep(200);
    } catch (e) {
      if (!d.alive() || (await d.fatal(e))) return { kind: 'stopped' };
      failures++;
      d.onRetry(failures);
      await sleep(Math.max(0, Math.min(15_000, 2_000 * failures, endsAt - now())));
    }
  }
}

/** The screen for a wait that ended without an answer. */
export function endText(kind: 'unconfirmed' | 'offline' | 'done', status: string, name: string): { title: string; body: string } {
  if (kind === 'offline') return { title: '확인 불가 · 연결 끊김', body: '답이 왔는지 알 수 없음 — iPhone Tailscale 확인' };
  if (kind === 'unconfirmed' || status === 'delivery_unknown') return { title: '게시 확인 불가', body: '질문이 올라갔는지 알 수 없음 — Discord에서 확인' };
  if (status === 'timed_out') return { title: '시간 초과', body: `${name} 답이 제한 시간 안에 오지 않음` };
  if (status === 'ambiguous_response') return { title: '답 연결 불확실', body: '이 질문의 답인지 확실하지 않은 글이 있음 — Discord에서 확인' };
  if (status === 'failed') return { title: '전송 실패', body: '질문이 처리되지 않음' };
  return { title: `${name} 답`, body: '표시할 내용이 없음 — Discord에서 확인' };
}
