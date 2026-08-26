import { run, runSafe } from '../lib/exec.ts';
import { getBotToken } from './bot.ts';

export interface PrRef {
  repo: string; // "owner/name"
  number: number;
}

export interface PrInfo extends PrRef {
  id: string; // GraphQL node ID
  url: string;
  title: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  state: string;
}

export interface ThreadComment {
  id: string;
  author: string;
  authorIsBot: boolean;
  body: string;
  createdAt: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: ThreadComment[];
}

/**
 * PR の指定を解決する。受け付ける形式:
 *   - https://github.com/owner/repo/pull/123
 *   - owner/repo#123
 *   - 123（repo は cwd から解決）
 */
export async function resolvePrRef(input: string | undefined, cwd: string): Promise<PrRef | null> {
  if (input) {
    const urlMatch = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(input);
    if (urlMatch) return { repo: urlMatch[1]!, number: Number(urlMatch[2]) };
    const shortMatch = /^([^/#\s]+\/[^/#\s]+)#(\d+)$/.exec(input);
    if (shortMatch) return { repo: shortMatch[1]!, number: Number(shortMatch[2]) };
    if (/^\d+$/.test(input)) {
      return { repo: await currentRepo(cwd), number: Number(input) };
    }
    throw new Error(`PR の指定を解釈できません: ${input}`);
  }
  return null;
}

export async function currentRepo(cwd: string): Promise<string> {
  const { stdout } = await run('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd });
  const repo = stdout.trim();
  if (!repo) throw new Error('カレントディレクトリから GitHub リポジトリを特定できません');
  return repo;
}

export async function getPrInfo(ref: PrRef): Promise<PrInfo> {
  const { stdout } = await run('gh', [
    'pr',
    'view',
    String(ref.number),
    '--repo',
    ref.repo,
    '--json',
    'id,url,title,headRefName,headRefOid,isDraft,state,number',
  ]);
  const data = JSON.parse(stdout) as Omit<PrInfo, 'repo'>;
  return { ...data, repo: ref.repo };
}

interface GraphQlThreadNode {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string | null;
  line: number | null;
  comments: {
    nodes: {
      id: string;
      body: string;
      createdAt: string;
      author: { login: string; __typename: string } | null;
    }[];
  };
}

const THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          comments(first: 100) {
            nodes {
              id
              body
              createdAt
              author { login __typename }
            }
          }
        }
      }
    }
  }
}`;

export async function getReviewThreads(ref: PrRef): Promise<ReviewThread[]> {
  const [owner, name] = ref.repo.split('/') as [string, string];
  const threads: ReviewThread[] = [];
  let cursor: string | null = null;
  for (;;) {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${THREADS_QUERY}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${ref.number}`,
    ];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    const { stdout } = await run('gh', args);
    const data = JSON.parse(stdout) as {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: GraphQlThreadNode[] };
          };
        };
      };
    };
    const conn = data.data.repository.pullRequest.reviewThreads;
    for (const node of conn.nodes) {
      threads.push({
        id: node.id,
        isResolved: node.isResolved,
        isOutdated: node.isOutdated,
        path: node.path,
        line: node.line,
        comments: node.comments.nodes.map((c) => ({
          id: c.id,
          author: c.author?.login ?? '(unknown)',
          authorIsBot: c.author?.__typename === 'Bot',
          body: c.body,
          createdAt: c.createdAt,
        })),
      });
    }
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  return threads;
}

/** bot 名義で gh を叩くための環境変数を返す。bot 未設定なら空（本人名義）。 */
async function botEnv(repo: string): Promise<{ env: Record<string, string>; asBot: boolean }> {
  const owner = repo.split('/')[0]!;
  const bot = await getBotToken(owner);
  if (!bot) return { env: {}, asBot: false };
  return { env: { GH_TOKEN: bot.token }, asBot: true };
}

/** レビュー thread に返信する。戻り値は投稿されたコメントの node ID。 */
export async function replyToThread(repo: string, threadId: string, body: string): Promise<{ commentId: string; asBot: boolean }> {
  const { env, asBot } = await botEnv(repo);
  const mutation = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;
  const { stdout } = await run(
    'gh',
    ['api', 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`, '-f', `body=${body}`],
    { env },
  );
  const data = JSON.parse(stdout) as { data: { addPullRequestReviewThreadReply: { comment: { id: string } } } };
  return { commentId: data.data.addPullRequestReviewThreadReply.comment.id, asBot };
}

export async function resolveThread(repo: string, threadId: string): Promise<void> {
  const { env } = await botEnv(repo);
  const mutation = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;
  await run('gh', ['api', 'graphql', '-f', `query=${mutation}`, '-f', `threadId=${threadId}`], { env });
}

/**
 * Copilot に再レビューを要求する（本人名義。Copilot の利用資格は実行者に紐づくため）。
 * 第一候補は gh 公式の @copilot エイリアス、失敗時は GraphQL の botLogins にフォールバック。
 */
export async function requestCopilotReview(ref: PrRef): Promise<boolean> {
  const first = await runSafe('gh', ['pr', 'edit', String(ref.number), '--repo', ref.repo, '--add-reviewer', '@copilot']);
  if (first.ok) return true;
  const prId = (await getPrInfo(ref)).id;
  const mutation = `
mutation($prId: ID!, $bot: String!) {
  requestReviewsByLogin(input: { pullRequestId: $prId, botLogins: [$bot], union: true }) {
    pullRequest { number }
  }
}`;
  const second = await runSafe('gh', [
    'api',
    'graphql',
    '-f',
    `query=${mutation}`,
    '-f',
    `prId=${prId}`,
    '-f',
    'bot=copilot-pull-request-reviewer[bot]',
  ]);
  return second.ok;
}
