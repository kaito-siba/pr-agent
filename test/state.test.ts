import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkApplyReadiness, parseVerdict, routeThread, stateFromVerdict } from '../src/review/state.ts';
import type { ThreadRow, ThreadState } from '../src/store/db.ts';
import type { ReviewThread } from '../src/github/client.ts';

function threadRow(state: ThreadState, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    github_thread_id: 'PRRT_x',
    repo: 'o/r',
    pr_number: 1,
    session_id: 'sess',
    state,
    path: null,
    author: 'alice',
    author_is_bot: 0,
    last_seen_comment_id: null,
    last_posted_comment_id: null,
    verdict_json: null,
    blocked_reason: null,
    applied_commit: null,
    replied: 0,
    resolved_by_us: 0,
    ...extra,
  };
}

function ghThread(comments: { id: string; author: string }[], overrides: Partial<ReviewThread> = {}): ReviewThread {
  return {
    id: 'PRRT_x',
    isResolved: false,
    isOutdated: false,
    path: 'src/a.ts',
    line: 1,
    comments: comments.map((c) => ({ ...c, authorIsBot: false, body: 'b', createdAt: '2026-01-01T00:00:00Z' })),
    ...overrides,
  };
}

test('parseVerdict: 正常な verdict を受理する', () => {
  const v = parseVerdict({ verdict: 'ACCEPT', action: 'ACTIONABLE', reason: 'r', github_reply: 'g' });
  assert.ok(v);
  assert.equal(v.verdict, 'ACCEPT');
});

test('parseVerdict: 不正な値は null', () => {
  assert.equal(parseVerdict({ verdict: 'MAYBE', action: 'ACTIONABLE', reason: 'r', github_reply: 'g' }), null);
  assert.equal(parseVerdict(null), null);
  assert.equal(parseVerdict('ACCEPT'), null);
});

test('stateFromVerdict: マッピング', () => {
  assert.equal(
    stateFromVerdict({ verdict: 'ACCEPT', action: 'ACTIONABLE', reason: '', github_reply: '' }),
    'READY_APPLY',
  );
  assert.equal(
    stateFromVerdict({ verdict: 'ACCEPT', action: 'REPLY_ONLY', reason: '', github_reply: '' }),
    'READY_REPLY',
  );
  assert.equal(
    stateFromVerdict({ verdict: 'REJECT', action: 'ACTIONABLE', reason: '', github_reply: '' }),
    'READY_REPLY',
  );
  assert.equal(
    stateFromVerdict({ verdict: 'NEED_HUMAN', action: 'REPLY_ONLY', reason: '', github_reply: '' }),
    'NEED_HUMAN',
  );
});

test('checkApplyReadiness: 調査中があると不可', () => {
  const r = checkApplyReadiness([threadRow('READY_APPLY'), threadRow('INVESTIGATING')]);
  assert.equal(r.ok, false);
});

test('checkApplyReadiness: 処理待ちゼロは不可', () => {
  const r = checkApplyReadiness([threadRow('WAITING_HUMAN'), threadRow('RESOLVED')]);
  assert.equal(r.ok, false);
});

test('checkApplyReadiness: READY 系のみなら可', () => {
  const r = checkApplyReadiness([threadRow('READY_APPLY'), threadRow('READY_REPLY'), threadRow('WAITING_HUMAN')]);
  assert.equal(r.ok, true);
  assert.equal(r.readyApply, 1);
  assert.equal(r.readyReply, 1);
});

test('routeThread: 未知の thread は investigate', () => {
  const t = routeThread(ghThread([{ id: 'c1', author: 'alice' }]), undefined, null);
  assert.equal(t.kind, 'investigate');
});

test('routeThread: resolved は mark-resolved / skip', () => {
  const gh = ghThread([{ id: 'c1', author: 'alice' }], { isResolved: true });
  assert.equal(routeThread(gh, threadRow('WAITING_HUMAN'), null).kind, 'mark-resolved');
  assert.equal(routeThread(gh, threadRow('RESOLVED'), null).kind, 'skip');
  assert.equal(routeThread(gh, undefined, null).kind, 'skip');
});

test('routeThread: 新しい人間コメントで reinvestigate', () => {
  const gh = ghThread([
    { id: 'c1', author: 'alice' },
    { id: 'c2', author: 'my-bot[bot]' },
    { id: 'c3', author: 'alice' },
  ]);
  const row = threadRow('WAITING_HUMAN', { last_seen_comment_id: 'c2', last_posted_comment_id: 'c2' });
  const task = routeThread(gh, row, 'my-bot[bot]');
  assert.equal(task.kind, 'reinvestigate');
  if (task.kind === 'reinvestigate') {
    assert.deepEqual(
      task.newComments.map((c) => c.id),
      ['c3'],
    );
  }
});

test('routeThread: agent の返信しか増えていなければ skip', () => {
  const gh = ghThread([
    { id: 'c1', author: 'alice' },
    { id: 'c2', author: 'my-bot[bot]' },
  ]);
  const row = threadRow('WAITING_HUMAN', { last_seen_comment_id: 'c1', last_posted_comment_id: 'c2' });
  assert.equal(routeThread(gh, row, 'my-bot[bot]').kind, 'skip');
});

test('routeThread: bot 未設定でも last_posted_comment_id で自分の返信を除外する', () => {
  const gh = ghThread([
    { id: 'c1', author: 'kaito' },
    { id: 'c2', author: 'kaito' },
  ]);
  const row = threadRow('WAITING_HUMAN', { last_seen_comment_id: 'c1', last_posted_comment_id: 'c2' });
  assert.equal(routeThread(gh, row, null).kind, 'skip');
});

test('routeThread: 調査中は skip', () => {
  const gh = ghThread([{ id: 'c1', author: 'alice' }]);
  assert.equal(routeThread(gh, threadRow('INVESTIGATING'), null).kind, 'skip');
});
