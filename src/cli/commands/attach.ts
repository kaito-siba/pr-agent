import { findThreadByPrefix, getPr } from '../../store/db.ts';
import { currentRepo } from '../../github/client.ts';

/**
 * BLOCKED 等の session に人間が interactive に介入するための導線。
 * 引数: thread ID（前方一致可）または PR 番号（P session を対象にする）。
 */
export async function attach(args: string[], _flags: Map<string, string>): Promise<void> {
  const target = args[0];
  if (!target) throw new Error('使い方: pr-agent attach <thread ID | PR 番号>');

  let sessionId: string | null = null;
  let label = '';

  if (/^\d+$/.test(target)) {
    const repo = await currentRepo(process.cwd());
    const pr = getPr(repo, Number(target));
    if (!pr) throw new Error(`PR ${repo}#${target} は未登録です`);
    sessionId = pr.main_session_id;
    label = `P session (PR ${repo}#${target})`;
  } else {
    const matches = findThreadByPrefix(target);
    if (matches.length === 0) throw new Error(`thread が見つかりません: ${target}`);
    if (matches.length > 1) {
      throw new Error(`複数の thread に一致します: ${matches.map((m) => m.github_thread_id).join(', ')}`);
    }
    const row = matches[0]!;
    if (!row.session_id) throw new Error(`thread ${row.github_thread_id} にはまだ session がありません`);
    sessionId = row.session_id;
    label = `T session (thread ${row.github_thread_id}, state: ${row.state})`;
  }

  console.log(`${label} に介入するには以下を実行してください:\n`);
  console.log(`  claude --resume ${sessionId}\n`);
  console.log('介入して作業が済んだら `pr-agent sync` で状態を更新できます');
}
