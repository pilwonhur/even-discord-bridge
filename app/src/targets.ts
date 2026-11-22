// Conversation targets on the lens (docs/multi-target.md, owner decisions 1–6). Pure functions so the root
// test suite can check them; main.ts owns the state and the relay calls.
//   idle 아래로 쓸기 → list · 위/아래 = move · 누르기 = select · 두 번 = cancel

export interface TargetView {
  alias: string;
  label: string;
  kind: 'channel' | 'thread';
  tf_id: string | null;
  /** Assistant that answers here ("Chris", "Dana"); absent from relays before 2026-11-22 (= Chris). */
  responder?: string;
}

export interface TargetItem extends TargetView {
  available: boolean;
  reason: string | null;
}

/** Rows of targets visible at once; the rest scroll with the cursor. */
export const LIST_ROWS = 4;

/** One line naming a target: "Chris 기본", "예시 TF · TF-2099-001". */
export function targetTitle(t: TargetView | null): string {
  if (!t) return 'Chris';
  return t.tf_id && !t.label.includes(t.tf_id) ? `${t.label} · ${t.tf_id}` : t.label;
}

/** Name shown where the answering assistant is meant ("Dana 답"): the target's responder, else Chris. */
export function responderName(t: TargetView | null | undefined): string {
  return t?.responder || 'Chris';
}

/** Why a target cannot be used, in a few words for the lens (reason codes from the relay). */
export function reasonText(reason: string | null): string {
  if (!reason) return '사용 불가';
  if (reason === 'thread_archived') return '보관됨';
  if (reason === 'thread_locked') return '잠김';
  if (reason === 'not_thread_member') return '중계 봇이 멤버 아님';
  if (reason === 'no_access' || reason.endsWith('_no_access')) return '접근 권한 없음';
  if (reason === 'not_found' || reason.endsWith('_not_found')) return '찾을 수 없음';
  if (reason === 'removed') return '목록에서 빠짐';
  if (reason === 'changed') return '설정이 바뀜';
  if (reason === 'unchecked') return '아직 확인 전';
  if (reason.startsWith('missing_permission_')) return '권한 부족';
  if (reason.startsWith('check_') || reason.startsWith('permissions_unverifiable')) return '확인 실패 — 잠시 후';
  return '사용 불가';
}

/** Cursor move without wrapping (a ring tick past the end stays on the last row). */
export function moveIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, index + delta));
}

/** First row shown so that the cursor stays visible. */
export function windowStart(index: number, count: number, rows = LIST_ROWS): number {
  if (count <= rows) return 0;
  return Math.min(Math.max(0, index - Math.floor(rows / 2)), count - rows);
}

/**
 * The list screen. ▶ = cursor, ✓ = current target, ✕ = unavailable. Under the rows: the cursor's TF ID and,
 * for an unavailable one, why. Labels come from the relay (≤ 20 chars, no markup).
 */
export function listLines(list: readonly TargetItem[], index: number, currentAlias: string | null, note = ''): string[] {
  const start = windowStart(index, list.length);
  const rows = list.slice(start, start + LIST_ROWS).map((t, k) => {
    const i = start + k;
    const mark = t.alias === currentAlias ? ' ✓' : !t.available ? ' ✕' : '';
    return `${i === index ? '▶' : '  '} ${t.label}${mark}`;
  });
  const cur = list[index];
  const more = list.length > LIST_ROWS ? ` (${index + 1}/${list.length})` : '';
  const detail = !cur ? '' : !cur.available ? `${cur.tf_id ? cur.tf_id + ' · ' : ''}${reasonText(cur.reason)}` : cur.tf_id ?? '';
  return [`대화 대상${more}`, ...rows, detail, note || '누르기 선택 · 두 번 취소'];
}

/** Index to open the list at: the current target, else the first row. */
export function initialIndex(list: readonly TargetItem[], currentAlias: string | null): number {
  const i = list.findIndex((t) => t.alias === currentAlias);
  return i < 0 ? 0 : i;
}
