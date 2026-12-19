// Answer history on the lens (G2 app 0.6): the device's last 10 questions from the relay (GET /v1/ask/recent).
// Pure functions so the root test suite can check them; main.ts owns the state and the relay calls.
//   idle 위로 쓸기 → list (newest first) · 위/아래 = move · 누르기 = open the answer · 두 번 = close
//   answer screen: 누르기 = back to the list
import { LIST_ROWS, targetTitle, windowStart } from './targets.ts';
import type { TargetView } from './targets.ts';

export interface RecentItem {
  request_id: string;
  /** Epoch ms (relay clock). */
  created_at: number;
  /** null once the relay's text retention cleared it. */
  question: string | null;
  status: string;
  done: boolean;
  reply_available: boolean;
  late_reply: boolean;
  target: TargetView;
}

export const HISTORY_MAX = 10;
/** Question characters on a row after the time (the lens fits about 24 Korean characters per line). */
export const ROW_QUESTION_CHARS = 14;

const two = (n: number) => String(n).padStart(2, '0');

/** "14:33" today, "11/21 18:00" on another day (phone's local time). */
export function shortTime(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === n.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

export function clip(text: string, max: number): string {
  const c = [...text];
  return c.length > max ? c.slice(0, max).join('') + '…' : text;
}

/** How the answer stands, in a few words; '' for a normal answer. */
export function stateText(r: RecentItem): string {
  if (r.status === 'delivery_unknown') return '게시 확인 안 됨';
  if (!r.done) return '답 기다리는 중';
  if (!r.reply_available) return r.status === 'timed_out' ? '시간 초과' : r.status === 'failed' ? '전송 실패' : r.status === 'ambiguous_response' ? '답 연결 불확실' : '답 없음';
  return r.late_reply ? '늦은 답' : '';
}

/**
 * The list screen. ▶ = cursor. Rows: time and the start of the question. Under the rows, for the cursor row:
 * where it went and how the answer stands.
 */
export function historyLines(list: readonly RecentItem[], index: number, now: number, note = ''): string[] {
  const start = windowStart(index, list.length);
  const rows = list.slice(start, start + LIST_ROWS).map((r, k) => {
    const q = r.question === null ? '(질문 보관 기간 지남)' : clip(r.question, ROW_QUESTION_CHARS);
    return `${start + k === index ? '▶' : '  '} ${shortTime(r.created_at, now)} ${q}`;
  });
  const cur = list[index];
  const more = list.length > 1 ? ` (${index + 1}/${list.length})` : '';
  const detail = cur ? [targetTitle(cur.target), stateText(cur)].filter(Boolean).join(' · ') : '';
  return [`지난 답${more}`, ...rows, detail, note || '누르기 보기 · 두 번 닫기'];
}
