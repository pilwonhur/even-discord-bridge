// When a question was posted and until when its answer counts (G2 requirements §3 B). Pure functions shared by
// the service, the store view and the operator tool, so every path gives a request the same deadline.

/** Ceiling for any reply timeout; the G2 value (owner decision 1, 2026-12-19). */
export const MAX_REPLY_TIMEOUT_MS = 240_000;
/** Siri, CLI and anything that is not a paired G2 device, unless RELAY_REPLY_TIMEOUT_SECONDS says otherwise. */
export const DEFAULT_REPLY_TIMEOUT_MS = 120_000;
/** confirm-posted: how far a message ID's time may lie outside [send start, now] (clock difference Mac ↔ Discord). */
export const CLOCK_TOLERANCE_MS = 10_000;

const DISCORD_EPOCH_MS = 1_420_070_400_000;

export interface Timed {
  created_at: number;
  send_started_at: number | null;
  deadline_at: number | null;
  reply_timeout_ms: number | null;
}

/** Creation time inside a Discord message ID (snowflake: milliseconds since 2015 above bit 22). null: not an ID. */
export function snowflakeTime(id: string): number | null {
  return /^\d{1,20}$/.test(id) ? Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS : null;
}

/** The earliest the question can have been posted. */
const earliest = (r: Timed) => r.send_started_at ?? r.created_at;

/** T: when Discord created the post, kept between the start of the send and now in case the clocks differ. */
export function postedAt(r: Timed, messageId: string, now: number): number {
  const lo = Math.min(earliest(r), now);
  return Math.min(now, Math.max(lo, snowflakeTime(messageId) ?? now));
}

/** Could this message be the request's post, judged by its time alone? */
export function plausiblePost(r: Timed, messageId: string, now: number): boolean {
  const t = snowflakeTime(messageId);
  return t !== null && t >= earliest(r) - CLOCK_TOLERANCE_MS && t <= now + CLOCK_TOLERANCE_MS;
}

/** The timeout fixed at acceptance. Requests from before migration 4 have none: `fallback`. */
export const timeoutOf = (r: Timed, fallback: number) => r.reply_timeout_ms ?? fallback;

/** The deadline, or while the post time is unknown a provisional one that is never later than the real one. */
export const dueAt = (r: Timed, fallback: number) => r.deadline_at ?? earliest(r) + timeoutOf(r, fallback);
