import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run, runSafe } from './exec.ts';
import type { PrRow } from '../store/db.ts';

/**
 * PR ブランチがチェックアウトされた作業ディレクトリを返す。
 * root が既に PR ブランチ上ならそれを使い、そうでなければ .worktrees/pr-<n> を作成/再利用する。
 * T / P セッションの cwd はここで返るディレクトリを使う（PR のコードが見える状態を保証する）。
 */
export async function ensureWorkdir(prRow: PrRow): Promise<string> {
  const root = prRow.root_path;
  const branch = prRow.branch;

  await runSafe('git', ['fetch', 'origin', branch], { cwd: root });

  const { stdout: currentBranch } = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
  if (currentBranch.trim() === branch) return root;

  const workdir = join(root, '.worktrees', `pr-${prRow.number}`);
  if (!existsSync(workdir)) {
    console.log(`worktree を作成します: ${workdir}`);
    await run('git', ['worktree', 'add', workdir, branch], { cwd: root });
  }
  return workdir;
}

/** apply（コード変更）前の安全確認: 未コミット変更がないこと・origin と同期していること */
export async function prepareForApply(workdir: string, branch: string): Promise<void> {
  const { stdout: status } = await run('git', ['status', '--porcelain'], { cwd: workdir });
  if (status.trim() !== '') {
    throw new Error(`作業ディレクトリ ${workdir} に未コミットの変更があります。先に整理してください`);
  }
  const pull = await runSafe('git', ['pull', '--ff-only', 'origin', branch], { cwd: workdir });
  if (!pull.ok) {
    console.warn(`警告: origin/${branch} との同期に失敗しました（続行します）: ${pull.stderr.trim()}`);
  }
}
