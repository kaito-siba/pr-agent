import { checkApplyReadiness, parseVerdict } from '../../review/state.ts';
import { listThreads } from '../../store/db.ts';
import { resolveTargetPr, shortId } from '../context.ts';

export async function status(args: string[], _flags: Map<string, string>): Promise<void> {
  const cwd = process.cwd();
  const { ref, row: prRow } = await resolveTargetPr(args[0], cwd);

  console.log(`PR ${ref.repo}#${ref.number}`);
  console.log(`  branch:    ${prRow.branch} @ ${prRow.head_sha?.slice(0, 8) ?? '?'}`);
  console.log(`  P session: ${prRow.main_session_id}`);
  if (prRow.worktree_path) console.log(`  worktree:  ${prRow.worktree_path}`);

  const threads = listThreads(ref.repo, ref.number);
  if (threads.length === 0) {
    console.log('\nthread はまだ登録されていません（pr-agent sync を実行してください）');
    return;
  }

  console.log(`\nthreads (${threads.length}):`);
  for (const t of threads) {
    const verdict = t.verdict_json ? parseVerdict(JSON.parse(t.verdict_json)) : null;
    const summary =
      t.state === 'BLOCKED'
        ? (t.blocked_reason ?? '').slice(0, 60)
        : (verdict?.reason ?? '').replaceAll('\n', ' ').slice(0, 60);
    console.log(
      `  ${shortId(t.github_thread_id).padEnd(20)} ${t.state.padEnd(13)} ${(t.author ?? '?').padEnd(20)} ${t.path ?? ''}`,
    );
    if (summary) console.log(`    ${summary}`);
  }

  const readiness = checkApplyReadiness(threads);
  if (readiness.ok) {
    console.log(
      `\napply 可能（修正 ${readiness.readyApply} / 返信のみ ${readiness.readyReply} / 要人間判断 ${readiness.needHuman}）`,
    );
  } else {
    console.log('\napply 不可:');
    for (const reason of readiness.reasons) console.log(`  - ${reason}`);
  }

  const blocked = threads.filter((t) => t.state === 'BLOCKED');
  if (blocked.length > 0) {
    console.log('\nBLOCKED の thread に介入するには:');
    for (const t of blocked) {
      console.log(`  pr-agent attach ${t.github_thread_id}`);
    }
  }
}
