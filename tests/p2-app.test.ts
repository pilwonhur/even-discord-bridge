// G2 app 0.5 target list (docs/multi-target.md decisions 1–6): pure lens logic from app/src/targets.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LIST_ROWS, initialIndex, listLines, moveIndex, reasonText, targetTitle, windowStart } from '../app/src/targets.ts';
import type { TargetItem } from '../app/src/targets.ts';

const item = (alias: string, label: string, tf: string | null = null, available = true, reason: string | null = null): TargetItem => ({
  alias, label, kind: tf ? 'thread' : 'channel', tf_id: tf, available, reason,
});
const LIST = [
  item('chris-primary', 'Chris 기본'),
  item('tf-demo', '예시 TF', 'TF-2099-001'),
  item('tf-2099-002', '새 워크샵', 'TF-2099-002', false, 'thread_archived'),
  item('tf-2099-003', '신제품', 'TF-2099-003'),
  item('tf-2099-004', '사내 교육', 'TF-2099-004'),
  item('tf-2099-005', '예산 2099', 'TF-2099-005'),
];

describe('G2 app target list (0.5)', () => {
  it('titles name the TF ID once', () => {
    assert.equal(targetTitle(LIST[0]!), 'Chris 기본');
    assert.equal(targetTitle(LIST[1]!), '예시 TF · TF-2099-001');
    assert.equal(targetTitle({ ...LIST[1]!, label: 'TF-2099-001' }), 'TF-2099-001');
    assert.equal(targetTitle(null), 'Chris');
  });

  it('opens on the current target; the cursor stops at both ends (no wrap)', () => {
    assert.equal(initialIndex(LIST, 'tf-demo'), 1);
    assert.equal(initialIndex(LIST, 'gone'), 0);
    assert.equal(moveIndex(0, -1, LIST.length), 0);
    assert.equal(moveIndex(5, 1, LIST.length), 5);
    assert.equal(moveIndex(2, 1, LIST.length), 3);
    assert.equal(moveIndex(0, 1, 0), 0);
  });

  it('shows at most LIST_ROWS rows and keeps the cursor visible', () => {
    for (let i = 0; i < LIST.length; i++) {
      const s = windowStart(i, LIST.length);
      assert.ok(i >= s && i < s + LIST_ROWS, `cursor ${i} visible`);
      assert.ok(s >= 0 && s + LIST_ROWS <= LIST.length);
    }
    assert.equal(windowStart(1, 3), 0);
  });

  it('marks cursor, current and unavailable; explains the cursor row', () => {
    const lines = listLines(LIST, 2, 'tf-demo');
    assert.equal(lines[0], `대화 대상 (3/${LIST.length})`);
    const rows = lines.slice(1, 1 + LIST_ROWS);
    assert.equal(rows.length, LIST_ROWS);
    assert.ok(rows.includes('   예시 TF ✓'));
    assert.ok(rows.includes('▶ 새 워크샵 ✕'));
    assert.equal(lines[1 + LIST_ROWS], 'TF-2099-002 · 보관됨');
    assert.equal(lines.at(-1), '누르기 선택 · 두 번 취소');
    assert.equal(listLines(LIST.slice(0, 2), 0, 'chris-primary', '바꾸는 중…').at(-1), '바꾸는 중…');
    assert.equal(listLines(LIST.slice(0, 2), 0, 'chris-primary')[0], '대화 대상', 'no counter when everything fits');
  });

  it('turns relay reason codes into a few words', () => {
    assert.equal(reasonText('thread_locked'), '잠김');
    assert.equal(reasonText('not_thread_member'), '중계 봇이 멤버 아님');
    assert.equal(reasonText('parent_no_access'), '접근 권한 없음');
    assert.equal(reasonText('missing_permission_send_messages_in_threads'), '권한 부족');
    assert.equal(reasonText('check_http_502'), '확인 실패 — 잠시 후');
    assert.equal(reasonText('something_new'), '사용 불가');
    assert.equal(reasonText(null), '사용 불가');
  });
});

// G2 app 0.6 answer history: pure lens logic from app/src/history.ts.
import { clip, historyLines, shortTime, stateText } from '../app/src/history.ts';
import type { RecentItem } from '../app/src/history.ts';

describe('G2 app answer history (0.6)', () => {
  const at = (h: number, m: number, day = 22) => new Date(2026, 10, day, h, m).getTime();
  const NOW = at(15, 0);
  const rec = (i: number, extra: Partial<RecentItem> = {}): RecentItem => ({
    request_id: `id-${i}`, created_at: at(14, 50 - i), question: `질문 ${i}`, status: 'completed', done: true,
    reply_available: true, late_reply: false, target: { alias: 'chris-primary', label: 'Chris 기본', kind: 'channel', tf_id: null }, ...extra,
  });

  it('time is HH:MM today and M/D HH:MM on another day; long questions are clipped', () => {
    assert.equal(shortTime(at(9, 5), NOW), '09:05');
    assert.equal(shortTime(at(18, 0, 21), NOW), '11/21 18:00');
    assert.equal(clip('가나다라마', 3), '가나다…');
    assert.equal(clip('가나다', 3), '가나다');
  });

  it('answer state in a few words', () => {
    assert.equal(stateText(rec(1)), '');
    assert.equal(stateText(rec(1, { late_reply: true })), '늦은 답');
    assert.equal(stateText(rec(1, { reply_available: false })), '답 없음');
    assert.equal(stateText(rec(1, { done: false, reply_available: false })), '답 기다리는 중');
  });

  it('ten rows scroll four at a time with the cursor; the cursor row shows source and state', () => {
    const demo = { alias: 'tf-demo', label: '예시 TF', kind: 'thread' as const, tf_id: 'TF-2099-001' };
    const list = Array.from({ length: 10 }, (_, i) => rec(i, i === 6 ? { target: demo, late_reply: true, question: '지금 결정할 안건 알려줘 그리고 더 긴 말' } : i === 9 ? { question: null } : {}));
    const lines = historyLines(list, 6, NOW);
    assert.equal(lines[0], '지난 답 (7/10)');
    const rows = lines.slice(1, 1 + LIST_ROWS);
    assert.equal(rows.length, LIST_ROWS);
    assert.ok(rows.includes('▶ 14:44 지금 결정할 안건 알려줘 …'), rows.join('|'));
    assert.equal(lines[1 + LIST_ROWS], '예시 TF · TF-2099-001 · 늦은 답');
    assert.equal(lines.at(-1), '누르기 보기 · 두 번 닫기');
    assert.ok(historyLines(list, 9, NOW).some((l) => l.endsWith('(질문 보관 기간 지남)')));
    assert.equal(historyLines([rec(0)], 0, NOW)[0], '지난 답', 'no counter for one row');
    assert.equal(historyLines([rec(0)], 0, NOW, '여는 중…').at(-1), '여는 중…');
  });
});

import { responderName } from '../app/src/targets.ts';

describe('G2 app responder name (0.7)', () => {
  it('names the assistant of the target; older relays (no field) and no target mean Chris', () => {
    assert.equal(responderName({ alias: 'dana', label: 'Dana 일정', kind: 'channel', tf_id: null, responder: 'Dana' }), 'Dana');
    assert.equal(responderName({ alias: 'tf-demo', label: '예시 TF', kind: 'thread', tf_id: 'TF-2099-001' }), 'Chris');
    assert.equal(responderName({ alias: 'old', label: 'old', kind: 'channel', tf_id: null, responder: '' }), 'Chris', 'unregistered target');
    assert.equal(responderName(null), 'Chris');
  });
});
