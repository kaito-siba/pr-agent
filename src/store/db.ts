import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export type ThreadState =
  | 'NEW'
  | 'INVESTIGATING'
  | 'READY_APPLY'
  | 'READY_REPLY'
  | 'NEED_HUMAN'
  | 'APPLIED'
  | 'WAITING_HUMAN'
  | 'RESOLVED'
  | 'BLOCKED';

export interface PrRow {
  repo: string;
  number: number;
  root_path: string;
  branch: string;
  head_sha: string | null;
  main_session_id: string;
  source_session_id: string | null;
  worktree_path: string | null;
  state: string;
}

export interface ThreadRow {
  github_thread_id: string;
  repo: string;
  pr_number: number;
  session_id: string | null;
  state: ThreadState;
  path: string | null;
  author: string | null;
  author_is_bot: number;
  last_seen_comment_id: string | null;
  last_posted_comment_id: string | null;
  verdict_json: string | null;
  blocked_reason: string | null;
  applied_commit: string | null;
  replied: number;
  resolved_by_us: number;
}

function dbPath(): string {
  const base = process.env.PR_AGENT_DATA_DIR ?? process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
  const dir = process.env.PR_AGENT_DATA_DIR ?? join(base, 'pr-agent');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'state.db');
}

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  db = new DatabaseSync(dbPath());
  db.exec(`
    CREATE TABLE IF NOT EXISTS pull_request (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      root_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      head_sha TEXT,
      main_session_id TEXT NOT NULL,
      source_session_id TEXT,
      worktree_path TEXT,
      state TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (repo, number)
    );
    CREATE TABLE IF NOT EXISTS review_thread (
      github_thread_id TEXT PRIMARY KEY,
      repo TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      session_id TEXT,
      state TEXT NOT NULL,
      path TEXT,
      author TEXT,
      author_is_bot INTEGER NOT NULL DEFAULT 0,
      last_seen_comment_id TEXT,
      last_posted_comment_id TEXT,
      verdict_json TEXT,
      blocked_reason TEXT,
      applied_commit TEXT,
      replied INTEGER NOT NULL DEFAULT 0,
      resolved_by_us INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    );
  `);
  return db;
}

export function upsertPr(row: Omit<PrRow, 'worktree_path' | 'state'> & Partial<PrRow>): void {
  getDb()
    .prepare(
      `INSERT INTO pull_request (repo, number, root_path, branch, head_sha, main_session_id, source_session_id, worktree_path, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo, number) DO UPDATE SET
         root_path = excluded.root_path,
         branch = excluded.branch,
         head_sha = excluded.head_sha,
         main_session_id = excluded.main_session_id,
         source_session_id = excluded.source_session_id,
         state = excluded.state`,
    )
    .run(
      row.repo,
      row.number,
      row.root_path,
      row.branch,
      row.head_sha ?? null,
      row.main_session_id,
      row.source_session_id ?? null,
      row.worktree_path ?? null,
      row.state ?? 'active',
    );
}

export function getPr(repo: string, number: number): PrRow | undefined {
  return getDb().prepare('SELECT * FROM pull_request WHERE repo = ? AND number = ?').get(repo, number) as
    | PrRow
    | undefined;
}

export function listActivePrs(repo: string): PrRow[] {
  return getDb()
    .prepare("SELECT * FROM pull_request WHERE repo = ? AND state = 'active' ORDER BY number")
    .all(repo) as unknown as PrRow[];
}

export function updatePr(repo: string, number: number, patch: Partial<PrRow>): void {
  const keys = Object.keys(patch) as (keyof PrRow)[];
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  getDb()
    .prepare(`UPDATE pull_request SET ${sets} WHERE repo = ? AND number = ?`)
    .run(...keys.map((k) => patch[k] as string | number | null), repo, number);
}

export function getThread(threadId: string): ThreadRow | undefined {
  return getDb().prepare('SELECT * FROM review_thread WHERE github_thread_id = ?').get(threadId) as
    | ThreadRow
    | undefined;
}

export function listThreads(repo: string, prNumber: number): ThreadRow[] {
  return getDb()
    .prepare('SELECT * FROM review_thread WHERE repo = ? AND pr_number = ? ORDER BY rowid')
    .all(repo, prNumber) as unknown as ThreadRow[];
}

export function insertThread(row: {
  github_thread_id: string;
  repo: string;
  pr_number: number;
  state: ThreadState;
  path?: string | null;
  author?: string | null;
  author_is_bot?: boolean;
}): void {
  getDb()
    .prepare(
      `INSERT INTO review_thread (github_thread_id, repo, pr_number, state, path, author, author_is_bot, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(github_thread_id) DO NOTHING`,
    )
    .run(
      row.github_thread_id,
      row.repo,
      row.pr_number,
      row.state,
      row.path ?? null,
      row.author ?? null,
      row.author_is_bot ? 1 : 0,
    );
}

export function updateThread(threadId: string, patch: Partial<ThreadRow>): void {
  const keys = Object.keys(patch) as (keyof ThreadRow)[];
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  getDb()
    .prepare(`UPDATE review_thread SET ${sets}, updated_at = datetime('now') WHERE github_thread_id = ?`)
    .run(...keys.map((k) => patch[k] as string | number | null), threadId);
}

export function findThreadByPrefix(prefix: string): ThreadRow[] {
  return getDb()
    .prepare('SELECT * FROM review_thread WHERE github_thread_id LIKE ?')
    .all(`${prefix}%`) as unknown as ThreadRow[];
}
