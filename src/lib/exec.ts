import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  input?: string;
  /** ミリ秒。デフォルト 2 分 */
  timeout?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export class ExecError extends Error {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;

  constructor(command: string, stdout: string, stderr: string, exitCode: number | null) {
    super(`command failed (exit ${exitCode}): ${command}\n${stderr || stdout}`);
    this.command = command;
    this.stdout = stdout;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

/** サブプロセスを実行して stdout/stderr を返す。非ゼロ exit は ExecError を投げる。 */
export async function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      timeout: opts.timeout ?? 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { stdout, stderr };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
    throw new ExecError(
      `${cmd} ${args.join(' ')}`,
      e.stdout ?? '',
      e.stderr ?? e.message,
      typeof e.code === 'number' ? e.code : null,
    );
  }
}

/** 非ゼロ exit でも投げずに結果を返したい場合 */
export async function runSafe(
  cmd: string,
  args: string[],
  opts: ExecOptions = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const r = await run(cmd, args, opts);
    return { ok: true, ...r };
  } catch (err) {
    const e = err as ExecError;
    return { ok: false, stdout: e.stdout, stderr: e.stderr };
  }
}
