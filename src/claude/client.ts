import { spawn } from 'node:child_process';

export interface ClaudeRunOptions {
  prompt: string;
  /** resume 元の session ID */
  resume?: string;
  /** resume 時に新しい session ID へ分岐する（元 session を汚さない） */
  forkSession?: boolean;
  cwd?: string;
  /** structured output を強制する JSON Schema */
  jsonSchema?: object;
  permissionMode?: string;
  /** ミリ秒。デフォルト 30 分 */
  timeout?: number;
}

export interface PermissionDenial {
  tool_name?: string;
  tool_input?: unknown;
  [key: string]: unknown;
}

export interface ClaudeOk {
  ok: true;
  sessionId: string;
  text: string;
  structured: unknown;
  denials: PermissionDenial[];
  costUsd: number | null;
}

export interface ClaudeErr {
  ok: false;
  kind: 'blocked' | 'error' | 'timeout';
  sessionId: string | null;
  message: string;
  denials: PermissionDenial[];
}

export type ClaudeResult = ClaudeOk | ClaudeErr;

interface RawResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  permission_denials?: PermissionDenial[];
  structured_output?: unknown;
  [key: string]: unknown;
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // subscription 認証（Claude Code ログイン）を使う。API キーが残っていると
  // そちらが優先されて従量課金を焼くため必ず外す。
  delete env.ANTHROPIC_API_KEY;
  // ネストした Claude Code セッション由来の変数は子に引き継がない
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

function spawnClaude(opts: ClaudeRunOptions): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const args = ['-p', '--output-format', 'json', '--permission-mode', opts.permissionMode ?? 'auto'];
  if (opts.resume) args.push('--resume', opts.resume);
  if (opts.forkSession) args.push('--fork-session');
  if (opts.jsonSchema) args.push('--json-schema', JSON.stringify(opts.jsonSchema));

  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd: opts.cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
    }, opts.timeout ?? 30 * 60_000);

    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err), timedOut });
    });
    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
}

function parseResult(stdout: string): RawResult | null {
  try {
    const parsed = JSON.parse(stdout) as RawResult;
    return parsed;
  } catch {
    // stream に警告等が混ざった場合に備えて最後の JSON 行を探す
    const lines = stdout.trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim();
      if (!line?.startsWith('{')) continue;
      try {
        return JSON.parse(line) as RawResult;
      } catch {
        continue;
      }
    }
    return null;
  }
}

/** structured output を取り出す。structured_output フィールド優先、なければ result 文字列を JSON として解釈。 */
function extractStructured(raw: RawResult): unknown {
  if (raw.structured_output !== undefined) return raw.structured_output;
  if (typeof raw.result === 'string') {
    const text = raw.result.trim();
    const candidate = text.startsWith('{') ? text : /\{[\s\S]*\}/.exec(text)?.[0];
    if (candidate) {
      try {
        return JSON.parse(candidate);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

async function runOnce(opts: ClaudeRunOptions): Promise<ClaudeResult> {
  const { code, stdout, stderr, timedOut } = await spawnClaude(opts);
  if (timedOut) {
    return { ok: false, kind: 'timeout', sessionId: null, message: 'claude -p がタイムアウトしました', denials: [] };
  }
  const raw = parseResult(stdout);
  if (!raw) {
    return {
      ok: false,
      kind: 'error',
      sessionId: null,
      message: `claude -p の出力を JSON として解釈できません (exit ${code}): ${(stderr || stdout).slice(0, 500)}`,
      denials: [],
    };
  }
  const denials = raw.permission_denials ?? [];
  const sessionId = raw.session_id ?? null;
  if (raw.is_error || code !== 0) {
    const blocked = denials.length > 0;
    return {
      ok: false,
      kind: blocked ? 'blocked' : 'error',
      sessionId,
      message: `claude -p が失敗しました (subtype=${raw.subtype ?? 'unknown'}): ${String(raw.result ?? stderr).slice(0, 500)}`,
      denials,
    };
  }
  if (!sessionId) {
    return { ok: false, kind: 'error', sessionId: null, message: 'session_id が結果に含まれていません', denials };
  }
  const structured = opts.jsonSchema ? extractStructured(raw) : undefined;
  if (opts.jsonSchema && structured === undefined) {
    return {
      ok: false,
      kind: denials.length > 0 ? 'blocked' : 'error',
      sessionId,
      message: `structured output を取得できませんでした: ${String(raw.result ?? '').slice(0, 500)}`,
      denials,
    };
  }
  return {
    ok: true,
    sessionId,
    text: typeof raw.result === 'string' ? raw.result : '',
    structured,
    denials,
    costUsd: raw.total_cost_usd ?? null,
  };
}

/** claude -p を実行する。一時的な失敗（error）は 1 回だけリトライ。blocked / timeout はリトライしない。 */
export async function runClaude(opts: ClaudeRunOptions): Promise<ClaudeResult> {
  const first = await runOnce(opts);
  if (first.ok || first.kind !== 'error') return first;
  return runOnce(opts);
}
