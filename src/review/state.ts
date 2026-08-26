import type { ThreadRow, ThreadState } from '../store/db.ts';
import type { ReviewThread } from '../github/client.ts';

export interface Verdict {
  verdict: 'ACCEPT' | 'REJECT' | 'NEED_HUMAN';
  action: 'ACTIONABLE' | 'REPLY_ONLY';
  reason: string;
  recommended_change?: string;
  github_reply: string;
}

export function parseVerdict(value: unknown): Verdict | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (
    (v.verdict === 'ACCEPT' || v.verdict === 'REJECT' || v.verdict === 'NEED_HUMAN') &&
    (v.action === 'ACTIONABLE' || v.action === 'REPLY_ONLY') &&
    typeof v.reason === 'string' &&
    typeof v.github_reply === 'string'
  ) {
    return {
      verdict: v.verdict,
      action: v.action,
      reason: v.reason,
      recommended_change: typeof v.recommended_change === 'string' ? v.recommended_change : undefined,
      github_reply: v.github_reply,
    };
  }
  return null;
}

/** T セッションの verdict から thread の次状態を決める */
export function stateFromVerdict(v: Verdict): ThreadState {
  if (v.verdict === 'NEED_HUMAN') return 'NEED_HUMAN';
  if (v.verdict === 'ACCEPT' && v.action === 'ACTIONABLE') return 'READY_APPLY';
  return 'READY_REPLY';
}

export interface ApplyReadiness {
  ok: boolean;
  reasons: string[];
  readyApply: number;
  readyReply: number;
  needHuman: number;
}

/**
 * apply（バッチ処理）を開始できるか判定する。
 * 条件: 調査中 / 未処理の thread がなく、処理待ちの結果が 1 つ以上あること。
 */
export function checkApplyReadiness(threads: ThreadRow[]): ApplyReadiness {
  const reasons: string[] = [];
  const count = (s: ThreadState) => threads.filter((t) => t.state === s).length;

  const investigating = count('INVESTIGATING');
  const fresh = count('NEW');
  const blocked = count('BLOCKED');
  const readyApply = count('READY_APPLY');
  const readyReply = count('READY_REPLY');
  const needHuman = count('NEED_HUMAN');

  if (investigating > 0) reasons.push(`調査中の thread が ${investigating} 件あります（sync の完了待ち）`);
  if (fresh > 0) reasons.push(`未処理の thread が ${fresh} 件あります（先に sync を実行してください）`);
  if (blocked > 0) reasons.push(`BLOCKED の thread が ${blocked} 件あります（pr-agent attach で介入してください）`);
  if (readyApply + readyReply + needHuman === 0) reasons.push('処理待ちの検討結果がありません');

  return { ok: reasons.length === 0, reasons, readyApply, readyReply, needHuman };
}

export type ThreadTask =
  | { kind: 'investigate'; thread: ReviewThread }
  | { kind: 'reinvestigate'; thread: ReviewThread; row: ThreadRow; newComments: ReviewThread['comments'] }
  | { kind: 'mark-resolved'; thread: ReviewThread; row: ThreadRow }
  | { kind: 'skip'; thread: ReviewThread; reason: string };

/**
 * GitHub 上の thread と DB の状態を突き合わせて、この sync で何をすべきか決める。
 * - 未知の thread → investigate（T を fork）
 * - 既知の thread に agent 以外からの新コメント → reinvestigate（T を resume）
 * - GitHub 側で resolve 済み → mark-resolved
 */
export function routeThread(thread: ReviewThread, row: ThreadRow | undefined, botLogin: string | null): ThreadTask {
  if (thread.isResolved) {
    if (row && row.state !== 'RESOLVED') return { kind: 'mark-resolved', thread, row };
    return { kind: 'skip', thread, reason: 'resolved' };
  }
  if (!row) return { kind: 'investigate', thread };
  if (row.state === 'INVESTIGATING') return { kind: 'skip', thread, reason: '調査中' };

  const lastSeenIndex = row.last_seen_comment_id
    ? thread.comments.findIndex((c) => c.id === row.last_seen_comment_id)
    : -1;
  const newComments = thread.comments.slice(lastSeenIndex + 1).filter((c) => {
    if (c.id === row.last_posted_comment_id) return false;
    if (botLogin && c.author === botLogin) return false;
    return true;
  });
  if (newComments.length > 0) return { kind: 'reinvestigate', thread, row, newComments };
  return { kind: 'skip', thread, reason: `変化なし (${row.state})` };
}
