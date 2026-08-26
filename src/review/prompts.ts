import type { PrInfo, ReviewThread, ThreadComment } from '../github/client.ts';
import type { Verdict } from './state.ts';
import type { ThreadRow } from '../store/db.ts';

export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ACCEPT', 'REJECT', 'NEED_HUMAN'] },
    action: { type: 'string', enum: ['ACTIONABLE', 'REPLY_ONLY'] },
    reason: { type: 'string' },
    recommended_change: { type: 'string' },
    github_reply: { type: 'string' },
  },
  required: ['verdict', 'action', 'reason', 'github_reply'],
  additionalProperties: false,
} as const;

export const APPLY_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          thread_id: { type: 'string' },
          status: { type: 'string', enum: ['FIXED', 'SKIPPED', 'FAILED'] },
          summary: { type: 'string' },
          commit: { type: 'string' },
        },
        required: ['thread_id', 'status', 'summary'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
} as const;

export interface ApplyResult {
  results: { thread_id: string; status: 'FIXED' | 'SKIPPED' | 'FAILED'; summary: string; commit?: string }[];
}

function formatComments(comments: ThreadComment[]): string {
  return comments
    .map((c) => `--- ${c.author}${c.authorIsBot ? ' (bot)' : ''} (${c.createdAt}) [${c.id}]\n${c.body}`)
    .join('\n\n');
}

export function pInitPrompt(pr: PrInfo): string {
  return `あなたはこれから PR #${pr.number}「${pr.title}」（${pr.url}）の main session（P セッション）です。
ここまでの会話履歴は、この PR を作るまでの開発 session の記録です。

この session の役割:
- この PR のレビュー対応ライフサイクル全体の working memory
- コード修正を行う唯一の担当（single writer）。レビュー thread の検討自体は別 session（T）が行い、あなたには判定結果だけがまとめて渡されます
- 修正は orchestrator（pr-agent CLI）から指示されたときにまとめて行います

今はコードを変更せず、この PR の概要（目的・主な変更点・レビューで論点になりそうな箇所）を簡潔にまとめて返答してください。`;
}

export function tInvestigatePrompt(pr: PrInfo, thread: ReviewThread): string {
  const location = thread.path ? `${thread.path}${thread.line != null ? `:${thread.line}` : ''}` : '(ファイル指定なし)';
  return `あなたは PR #${pr.number}（${pr.url}）のレビュー thread を検討する調査 session（T セッション）です。
main session から fork されているため、この PR の開発経緯を把握しています。

対象 thread:
- thread ID: ${thread.id}
- 場所: ${location}${thread.isOutdated ? '（outdated: 指摘対象の diff は既に更新されています）' : ''}
- コメント:

${formatComments(thread.comments)}

タスク: この指摘が妥当かどうかを徹底的に検証してください。

- 必要ならコードを読み、テスト実行や docker 等での動作確認など、実際に動かして検証して構いません
- ただし、このリポジトリのコードを変更・commit してはいけません（修正は main session の担当です）。検証用の一時ファイルは /tmp 等の作業ディレクトリ外に作ってください
- 指摘が誤りだと判断したら、根拠を添えて REJECT してください。レビュー元が bot / AI の場合、その指摘を鵜呑みにしないこと
- 仕様判断・トレードオフ判断など人間にしか決められない内容なら NEED_HUMAN としてください

最終出力（structured output）:
- verdict: ACCEPT（指摘は妥当）/ REJECT(指摘は不当・変更不要) / NEED_HUMAN（人間の判断が必要）
- action: ACTIONABLE（コード変更が必要）/ REPLY_ONLY（返信のみで完結）
- reason: 判断根拠。main session が読むので、修正に必要な文脈を含めること（日本語）
- recommended_change: コード変更が必要な場合の具体的な修正方針（対象ファイル・箇所・変更内容）
- github_reply: GitHub の thread に投稿する返信文（日本語、Markdown 可）。NEED_HUMAN の場合はレビュアーへの質問・選択肢の提示にすること`;
}

export function tResumePrompt(newComments: ThreadComment[], headChanged: { from: string | null; to: string } | null): string {
  const headNote = headChanged
    ? `\n前回の検討以降に PR が更新されています（${headChanged.from ?? '不明'} → ${headChanged.to}）。関連ファイルを読み直してから判断してください。\n`
    : '';
  return `このレビュー thread に新しいコメントが届きました。
${headNote}
${formatComments(newComments)}

前回までの検討を踏まえて再検討し、前回と同じ形式の structured output で判定を返してください。`;
}

export function pApplyPrompt(
  workdir: string,
  branch: string,
  items: { row: ThreadRow; verdict: Verdict }[],
): string {
  const sections = items
    .map(({ row, verdict }, i) => {
      return `### ${i + 1}. thread ${row.github_thread_id}
- 場所: ${row.path ?? '(不明)'}
- 指摘者: ${row.author ?? '(不明)'}
- 検討結果: ${verdict.reason}
- 修正方針: ${verdict.recommended_change ?? '(方針の記載なし。reason から判断すること)'}`;
    })
    .join('\n\n');

  return `レビュー thread の検討が完了しました。以下の指摘をこの作業ディレクトリ（${workdir}, branch: ${branch}）でまとめて修正してください。

${sections}

手順:
1. 現在の HEAD と各指摘の対象箇所を確認し、修正を実装する
2. 関連するテスト・lint があれば実行して確認する
3. Conventional Commits 形式（本文は日本語）で commit する。論理的なまとまりごとに複数 commit に分けてよい
4. push はしないこと（orchestrator が行います）

最終出力（structured output）は各 thread について:
- thread_id: 上記の thread ID
- status: FIXED（修正した）/ SKIPPED（修正不要と判断した）/ FAILED（修正できなかった）
- summary: 実際に行った変更の要約、または修正しなかった理由（日本語）
- commit: 修正を含む commit hash（FIXED の場合）`;
}
