// What is sent straight away and what is asked first (docs/g2-direct-send.md), and the "보낼까요?" screen of the latter
// (G2 requirements §3 A-10…A-13): the whole sentence in pages, its length and target on every page, and which
// send errors leave it on screen. Pure functions for the root test suite.
import { paginate } from './paginate.ts';
import { targetTitle } from './targets.ts';
import type { TargetView } from './targets.ts';

export const CONFIRM_PAGE_CHARS = 150;

export interface Sentence {
  transcriptId: string;
  text: string;
  /** Length as the relay counts it, and its limit (absent from relays before 0.8). */
  chars: number;
  maxChars: number | null;
  /** Why the relay would refuse it; null = it can be sent. */
  sendError: string | null;
}

const n = (x: number) => x.toLocaleString('en-US');

/** Letters and digits outside brackets: whisper writes sounds it made up as "(끝)" or "[박수]". */
const letters = (s: string): string[] => [...s.replace(/\[[^[\]]*\]|\([^()]*\)/g, ' ').toLowerCase()].filter((c) => /[\p{L}\p{N}]/u.test(c));

/** Length of the longest common subsequence. */
function common(a: readonly string[], b: readonly string[]): number {
  let prev = new Uint16Array(b.length + 1);
  for (const x of a) {
    const row = new Uint16Array(b.length + 1);
    for (let j = 0; j < b.length; j++) row[j + 1] = x === b[j] ? prev[j]! + 1 : Math.max(prev[j + 1]!, row[j]!);
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * '' = the final sentence is what the user watched appear while speaking, so it may go without another look; else why
 * not. Whisper turns noise without speech into a sentence every time, so a sentence nobody saw is never sent unasked.
 * Limits from measurements (docs/g2-direct-send.md): the live text agreed to 75 % or more and was up to 15 letters behind.
 */
export function unseen(seen: string, text: string): string {
  const a = letters(seen);
  const b = letters(text);
  if (!b.length) return '말소리가 아닐 수 있음';
  if (a.length < MIN_SEEN) return '말하는 동안 글자가 나오지 않음';
  if (common(a, b) < 0.7 * a.length || b.length - a.length > 25) return '화면에 나온 글자와 다름';
  return '';
}
const MIN_SEEN = 2;

/** Why this sentence cannot be sent and what to do; '' = it can. */
export function blockedText(s: Sentence): string {
  if (!s.sendError) return '';
  if (s.sendError === 'text_too_long') return `${n(s.chars)}자 · 최대 ${s.maxChars === null ? 500 : n(s.maxChars)}자 — 나눠서 다시 말해 주세요`;
  if (s.sendError === 'post_too_long') return '안내문까지 합치면 한 메시지를 넘음 — 나눠서 다시 말해 주세요';
  return '보낼 수 없는 문장 — 다시 말해 주세요';
}

export const confirmPages = (text: string) => paginate(`“${text}”`, CONFIRM_PAGE_CHARS);

export function confirmLines(s: Sentence, pages: readonly string[], page: number, target: TargetView | null, note: string): string[] {
  const blocked = blockedText(s);
  const many = pages.length > 1;
  return [
    [blocked ? '보낼 수 없음' : '보낼까요?', many ? `${page + 1}/${pages.length}` : '', `${n(s.chars)}자`].filter(Boolean).join(' · '),
    target ? `→ ${targetTitle(target)}` : '',
    pages[page] ?? '',
    [blocked, note].filter(Boolean).join(' · '),
    `${many ? '위·아래 넘기기 · ' : ''}${blocked ? '' : '누르기 = 전송 · '}두 번 = 취소`,
  ];
}

/**
 * What a failed send means.
 *  stay      certainly not posted; the sentence stays on screen and can be sent again with a press
 *  blocked   certainly not posted and this sentence never can be
 *  respeak   certainly not posted and the transcript is gone
 *  unsure    the relay may have it: ask again with the same key, never by itself
 */
export function sendFailure(status: number, code: string): 'stay' | 'blocked' | 'respeak' | 'unsure' {
  if (code === 'text_too_long' || code === 'post_too_long' || code === 'text_not_allowed' || code === 'text_empty') return 'blocked';
  if (code === 'transcript_expired' || code === 'transcript_not_found') return 'respeak';
  if (code === 'relay_not_ready') return 'stay';
  // No answer, or an answer that did not come from the relay's own checks (proxy error page, 5xx).
  return status >= 400 && status < 500 && !code.startsWith('http_') ? 'stay' : 'unsure';
}

/** "이전 질문 답 대기 중 (최대 87초)". ms null: the other question's post is unconfirmed, only the Mac can release it. */
export function busyText(ms: unknown): string {
  if (typeof ms === 'number') return `이전 질문의 답을 기다리는 중 (최대 ${Math.ceil(ms / 1000)}초)`;
  return ms === null ? '이전 질문이 게시됐는지 확인 안 됨 — Mac에서 정리 필요' : '이전 질문의 답을 기다리는 중';
}
