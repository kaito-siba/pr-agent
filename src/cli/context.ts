import { currentRepo, resolvePrRef, type PrRef } from '../github/client.ts';
import { getPr, listActivePrs, type PrRow } from '../store/db.ts';

/**
 * コマンド引数（省略可）から対象 PR を解決する。
 * 引数がなければ cwd のリポジトリで active な登録 PR が 1 件のときだけ自動選択。
 */
export async function resolveTargetPr(arg: string | undefined, cwd: string): Promise<{ ref: PrRef; row: PrRow }> {
  const ref = await resolvePrRef(arg, cwd);
  if (ref) {
    const row = getPr(ref.repo, ref.number);
    if (!row) {
      throw new Error(`PR ${ref.repo}#${ref.number} は未登録です。先に pr-agent handoff を実行してください`);
    }
    return { ref, row };
  }
  const repo = await currentRepo(cwd);
  const rows = listActivePrs(repo);
  if (rows.length === 1) {
    const row = rows[0]!;
    return { ref: { repo: row.repo, number: row.number }, row };
  }
  if (rows.length === 0) {
    throw new Error(`${repo} に登録済みの PR がありません。先に pr-agent handoff <PR> を実行してください`);
  }
  throw new Error(
    `${repo} に複数の PR が登録されています。番号を指定してください: ${rows.map((r) => `#${r.number}`).join(', ')}`,
  );
}

export function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 18)}…` : id;
}
