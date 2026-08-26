import { readFileSync } from 'node:fs';
import { handoff } from './commands/handoff.ts';
import { sync } from './commands/sync.ts';
import { apply } from './commands/apply.ts';
import { status } from './commands/status.ts';
import { attach } from './commands/attach.ts';

const HELP = `pr-agent — GitHub の PR / review thread と Claude Code session を対応付けるレビューループ CLI

使い方:
  pr-agent handoff <PR> [--session <ID>]  開発 session (D) から fork して PR main session (P) を登録
  pr-agent sync [PR]                       review thread を取得し、T session で検討させる
  pr-agent apply [PR] [--force]            検討結果をまとめて適用（修正 → push → 返信 → resolve）
  pr-agent status [PR]                     thread の状態を表示
  pr-agent attach <thread ID | PR 番号>    BLOCKED な session に人間が介入する導線

PR の指定: URL / owner/repo#N / 番号（cwd のリポジトリ）。省略時は cwd で登録済みの PR が 1 件なら自動選択。
`;

function parseFlags(argv: string[]): { args: string[]; flags: Map<string, string> } {
  const args: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, 'true');
      }
    } else {
      args.push(a);
    }
  }
  return { args, flags };
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const { args, flags } = parseFlags(rest);

  switch (cmd) {
    case 'handoff':
      return handoff(args, flags);
    case 'sync':
      return sync(args, flags);
    case 'apply':
      return apply(args, flags);
    case 'status':
      return status(args, flags);
    case 'attach':
      return attach(args, flags);
    case 'version':
    case '--version':
    case '-v': {
      const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
        version: string;
      };
      console.log(`pr-agent ${pkg.version}`);
      return;
    }
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      console.log(HELP);
      return;
    default:
      console.error(`不明なコマンド: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
