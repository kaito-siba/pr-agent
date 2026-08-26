import { run } from '../../lib/exec.ts';
import { runClaude } from '../../claude/client.ts';
import { getPrInfo, resolvePrRef } from '../../github/client.ts';
import { pInitPrompt } from '../../review/prompts.ts';
import { getPr, upsertPr } from '../../store/db.ts';

export async function handoff(args: string[], flags: Map<string, string>): Promise<void> {
  const prArg = args[0];
  if (!prArg) throw new Error('使い方: pr-agent handoff <PR URL|owner/repo#N|番号> [--session <D session ID>]');

  const cwd = process.cwd();
  const ref = await resolvePrRef(prArg, cwd);
  if (!ref) throw new Error(`PR の指定を解釈できません: ${prArg}`);

  const dSession = flags.get('session') ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!dSession) {
    throw new Error(
      'D セッションを特定できません。Claude Code セッション内から実行するか、--session <session ID> を指定してください',
    );
  }

  const existing = getPr(ref.repo, ref.number);
  if (existing && !flags.has('force')) {
    console.log(`PR ${ref.repo}#${ref.number} は登録済みです（P session: ${existing.main_session_id}）`);
    console.log('作り直す場合は --force を付けてください');
    return;
  }

  const pr = await getPrInfo(ref);
  const { stdout: rootOut } = await run('git', ['rev-parse', '--show-toplevel'], { cwd });
  const rootPath = rootOut.trim();

  console.log(`D session ${dSession} から fork して P session を作成します...`);
  const result = await runClaude({
    resume: dSession,
    forkSession: true,
    prompt: pInitPrompt(pr),
    cwd: rootPath,
  });

  if (!result.ok) {
    throw new Error(`P session の作成に失敗しました (${result.kind}): ${result.message}`);
  }

  upsertPr({
    repo: ref.repo,
    number: ref.number,
    root_path: rootPath,
    branch: pr.headRefName,
    head_sha: pr.headRefOid,
    main_session_id: result.sessionId,
    source_session_id: dSession,
  });

  console.log(`\nhandoff 完了: ${pr.url}`);
  console.log(`  P session: ${result.sessionId}`);
  console.log(`  branch:    ${pr.headRefName} @ ${pr.headRefOid.slice(0, 8)}`);
  console.log(`\nP session による PR の要約:\n${result.text}`);
  console.log('\nレビューコメントが付いたら `pr-agent sync` を実行してください');
}
