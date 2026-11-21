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
