/** 値を取るフラグのホワイトリスト。ここにないフラグは boolean 扱いで次引数を消費しない。 */
const VALUE_FLAGS = new Set(['session']);

export function parseFlags(argv: string[]): { args: string[]; flags: Map<string, string> } {
  const args: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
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
