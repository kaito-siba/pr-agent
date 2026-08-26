import { runClaude } from '../../claude/client.ts';
import { getBotLogin } from '../../github/bot.ts';
import { getPrInfo, getReviewThreads, type ReviewThread } from '../../github/client.ts';
import { tInvestigatePrompt, tResumePrompt, VERDICT_SCHEMA } from '../../review/prompts.ts';
import { checkApplyReadiness, parseVerdict, routeThread, stateFromVerdict, type ThreadTask } from '../../review/state.ts';
import { getThread, insertThread, listThreads, updatePr, updateThread, type ThreadRow } from '../../store/db.ts';
import { ensureWorkdir } from '../../lib/workdir.ts';
import { resolveTargetPr, shortId } from '../context.ts';

const CONCURRENCY = 3;

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

function lastCommentId(thread: ReviewThread): string | null {
  return thread.comments.at(-1)?.id ?? null;
}

export async function sync(args: string[], _flags: Map<string, string>): Promise<void> {
  const cwd = process.cwd();
  const { ref, row: prRow } = await resolveTargetPr(args[0], cwd);

  console.log(`PR ${ref.repo}#${ref.number} のレビュー thread を取得中...`);
  const [pr, threads, botLogin] = await Promise.all([
    getPrInfo(ref),
    getReviewThreads(ref),
    getBotLogin(ref.repo.split('/')[0]!),
  ]);

  const prevHead = prRow.head_sha;
  const headChanged = prevHead && prevHead !== pr.headRefOid ? { from: prevHead, to: pr.headRefOid } : null;

  // T セッションは PR ブランチのコードが見える worktree を cwd にする
  const workdir = await ensureWorkdir(prRow);
  updatePr(ref.repo, ref.number, { worktree_path: workdir });

  const tasks: ThreadTask[] = threads.map((t) => routeThread(t, getThread(t.id), botLogin));

  for (const task of tasks) {
    if (task.kind === 'mark-resolved') {
      updateThread(task.thread.id, { state: 'RESOLVED' });
      console.log(`  ${shortId(task.thread.id)} → RESOLVED（GitHub 側で解決済み）`);
    }
  }

  const work = tasks.filter((t) => t.kind === 'investigate' || t.kind === 'reinvestigate');
  if (work.length === 0) {
    console.log('新しく処理する thread はありません');
  } else {
    console.log(`${work.length} 件の thread を検討します（並列数 ${CONCURRENCY}）...`);
  }

  await pool(work, CONCURRENCY, async (task) => {
    if (task.kind === 'investigate') {
      const thread = task.thread;
      const firstComment = thread.comments[0];
      insertThread({
        github_thread_id: thread.id,
        repo: ref.repo,
        pr_number: ref.number,
        state: 'INVESTIGATING',
        path: thread.path,
        author: firstComment?.author ?? null,
        author_is_bot: firstComment?.authorIsBot ?? false,
      });
      updateThread(thread.id, { state: 'INVESTIGATING' });
      console.log(`  ${shortId(thread.id)} [${firstComment?.author ?? '?'}] 検討開始（新規 T session）`);

      const result = await runClaude({
        resume: prRow.main_session_id,
        forkSession: true,
        prompt: tInvestigatePrompt(pr, thread),
        cwd: workdir,
        jsonSchema: VERDICT_SCHEMA,
      });
      finishInvestigation(thread, result, null);
    } else if (task.kind === 'reinvestigate') {
      const { thread, row, newComments } = task;
      updateThread(thread.id, { state: 'INVESTIGATING', replied: 0 });
      console.log(`  ${shortId(thread.id)} 新コメント ${newComments.length} 件 → T session を resume`);

      const result = row.session_id
        ? await runClaude({
            resume: row.session_id,
            prompt: tResumePrompt(newComments, headChanged),
            cwd: workdir,
            jsonSchema: VERDICT_SCHEMA,
          })
        : await runClaude({
            resume: prRow.main_session_id,
            forkSession: true,
            prompt: tInvestigatePrompt(pr, thread),
            cwd: workdir,
            jsonSchema: VERDICT_SCHEMA,
          });
      finishInvestigation(thread, result, row);
    }
  });

  updatePr(ref.repo, ref.number, { head_sha: pr.headRefOid });

  const all = listThreads(ref.repo, ref.number);
  const readiness = checkApplyReadiness(all);
  console.log('\n--- sync 結果 ---');
  for (const t of all) {
    console.log(`  ${shortId(t.github_thread_id)}  ${t.state.padEnd(13)} ${t.path ?? ''}`);
  }
  if (readiness.ok) {
    console.log(
      `\napply 可能です（修正 ${readiness.readyApply} 件 / 返信のみ ${readiness.readyReply} 件 / 要人間判断 ${readiness.needHuman} 件）`,
    );
    console.log('`pr-agent apply` を実行してください');
  } else {
    console.log(`\napply はまだ実行できません:`);
    for (const reason of readiness.reasons) console.log(`  - ${reason}`);
  }
}

function finishInvestigation(
  thread: ReviewThread,
  result: Awaited<ReturnType<typeof runClaude>>,
  _row: ThreadRow | null,
): void {
  if (!result.ok) {
    updateThread(thread.id, {
      state: 'BLOCKED',
      blocked_reason: `${result.kind}: ${result.message}`,
      session_id: result.sessionId ?? undefined,
      last_seen_comment_id: lastCommentId(thread),
    });
    console.log(`  ${shortId(thread.id)} → BLOCKED (${result.kind})`);
    return;
  }
  const verdict = parseVerdict(result.structured);
  if (!verdict) {
    updateThread(thread.id, {
      state: 'BLOCKED',
      blocked_reason: `verdict の形式が不正: ${JSON.stringify(result.structured).slice(0, 300)}`,
      session_id: result.sessionId,
      last_seen_comment_id: lastCommentId(thread),
    });
    console.log(`  ${shortId(thread.id)} → BLOCKED（verdict 不正）`);
    return;
  }
  const state = stateFromVerdict(verdict);
  updateThread(thread.id, {
    state,
    session_id: result.sessionId,
    verdict_json: JSON.stringify(verdict),
    blocked_reason: null,
    last_seen_comment_id: lastCommentId(thread),
  });
  console.log(`  ${shortId(thread.id)} → ${state}（${verdict.verdict}/${verdict.action}）`);
}
