import { createSign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// GitHub App（bot）名義で API を叩くためのトークン発行。
// 設定ファイル: ~/.config/pr-agent/config（KEY=VALUE 形式）
//   APP_ID=123456
//   PRIVATE_KEY=~/.config/pr-agent/app.pem
//   BOT_COMMENT_FOOTER=          # 任意。bot コメント末尾に付ける 1 行
// 未設定なら本人名義（gh の通常認証）にフォールバックする。

interface BotConfig {
  appId: string;
  privateKeyPath: string;
  commentFooter: string;
}

interface TokenCache {
  owner: string;
  token: string;
  expiresAt: string; // ISO8601
  slug: string;
}

let cachedConfig: BotConfig | null | undefined;

function configPath(): string {
  return process.env.PR_AGENT_CONFIG ?? join(homedir(), '.config', 'pr-agent', 'config');
}

function cacheDir(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache');
  const dir = join(base, 'pr-agent');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadBotConfig(): BotConfig | null {
  if (cachedConfig !== undefined) return cachedConfig;
  const path = configPath();
  const values: Record<string, string> = {};
  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      values[trimmed.slice(0, eq).trim()] = trimmed
        .slice(eq + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
    }
  }
  const appId = process.env.PR_AGENT_APP_ID ?? values.APP_ID;
  let keyPath = process.env.PR_AGENT_PRIVATE_KEY ?? values.PRIVATE_KEY;
  if (keyPath?.startsWith('~')) keyPath = join(homedir(), keyPath.slice(1));
  if (!appId || !keyPath || !existsSync(keyPath)) {
    cachedConfig = null;
    return null;
  }
  cachedConfig = { appId, privateKeyPath: keyPath, commentFooter: values.BOT_COMMENT_FOOTER ?? '' };
  return cachedConfig;
}

export function botConfigured(): boolean {
  return loadBotConfig() !== null;
}

export function botCommentFooter(): string {
  return loadBotConfig()?.commentFooter ?? '';
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function makeJwt(config: BotConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: config.appId }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(readFileSync(config.privateKeyPath, 'utf8'), 'base64url');
  return `${header}.${payload}.${signature}`;
}

async function ghApi(path: string, jwt: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${jwt}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers ?? {}),
    },
  });
}

/**
 * installation access token を返す（ファイルキャッシュ付き・約 1 時間有効）。
 * bot 未設定なら null（呼び出し側は本人名義にフォールバック）。
 */
export async function getBotToken(owner: string): Promise<{ token: string; slug: string } | null> {
  const config = loadBotConfig();
  if (!config) return null;

  const cachePath = join(cacheDir(), `bot-token-${owner}.json`);
  if (existsSync(cachePath)) {
    try {
      const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as TokenCache;
      if (cache.owner === owner && Date.parse(cache.expiresAt) - Date.now() > 120_000) {
        return { token: cache.token, slug: cache.slug };
      }
    } catch {
      // キャッシュ破損は無視して再発行
    }
  }

  const jwt = makeJwt(config);

  const appRes = await ghApi('/app', jwt);
  if (!appRes.ok) throw new Error(`GitHub App の情報取得に失敗しました: ${appRes.status} ${await appRes.text()}`);
  const app = (await appRes.json()) as { slug: string };

  let installRes = await ghApi(`/users/${owner}/installation`, jwt);
  if (installRes.status === 404) installRes = await ghApi(`/orgs/${owner}/installation`, jwt);
  if (!installRes.ok) {
    throw new Error(`GitHub App が ${owner} にインストールされていません: ${installRes.status}`);
  }
  const installation = (await installRes.json()) as { id: number };

  const tokenRes = await ghApi(`/app/installations/${installation.id}/access_tokens`, jwt, { method: 'POST' });
  if (!tokenRes.ok) throw new Error(`installation token の発行に失敗しました: ${tokenRes.status} ${await tokenRes.text()}`);
  const tokenBody = (await tokenRes.json()) as { token: string; expires_at: string };

  const cache: TokenCache = { owner, token: tokenBody.token, expiresAt: tokenBody.expires_at, slug: app.slug };
  writeFileSync(cachePath, JSON.stringify(cache), { mode: 0o600 });
  return { token: tokenBody.token, slug: app.slug };
}

/** bot の GitHub 上での login（例: `my-app[bot]`）。未設定なら null。 */
export async function getBotLogin(owner: string): Promise<string | null> {
  const bot = await getBotToken(owner);
  return bot ? `${bot.slug}[bot]` : null;
}
