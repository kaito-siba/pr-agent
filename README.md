# pr-agent

GitHub の PR / review thread と Claude Code session を 1:1 で対応付け、
開発 session からレビュー session への handoff とレビューループを自動化する project-agnostic な CLI。

coding agent の再発明ではない。**Claude Code と GitHub の間の「糊」**であり、
実体は GitHub object と Claude session を対応付ける薄い control plane / state machine。

## 解決する課題

- PR レビュー時にローカル (Claude Code) と GitHub を往復するのが苦痛
- レビューコメントのスレッド単位で agent の context を分離したいが、PR 全体の context は共有したい
- レビュー対応の証跡は GitHub に残したい

## セッションモデル: D / P / T

```
D: Issue 開発 session（人間所有・既存ワークフローのまま）
   │ PR 作成後に handoff で fork
   ▼
P: PR main session（orchestrator 所有・single writer・コード修正の唯一の担当）
   │ thread ごとに fork
   ▼
T: review thread session（persistent・調査/判定のみ・コードを書かない）
```

- 1 thread = 1 persistent session。再 fork せず resume し、PR-level の差分（HEAD 変化・新コメント）だけを注入する
- T の長い調査履歴は P を汚さない。P には structured verdict だけが返る
- 会話は event-driven（`sync`）、コード変更は batch-driven（`apply`）

### ターン制の収束モデル

- thread の「ボール所有者」を最後の発言者で判定する（reviewer-last = agent の番 / agent-last = 人間の返答待ち）
- agent 側の終了条件は「全 thread が RESOLVED または WAITING_HUMAN」。**全 resolve を待たない**
- 人間の thread は人間が resolve する。bot（Copilot 等）の thread は返信後にツールが resolve する
- Copilot は返信を読まない one-shot scanner として扱い、修正 push 後に再レビューを要求する

## 使い方

```bash
# 1. Claude Code（D session）で実装し PR を出したら、その session 内から:
pr-agent handoff https://github.com/owner/repo/pull/123

# 2. GitHub 上でレビューが付いたら:
pr-agent sync      # thread ごとに T session が検討し verdict を返す
pr-agent apply     # P session が一括修正 → push → bot 名義で返信 → bot thread を resolve

# 状態確認・介入
pr-agent status
pr-agent attach <thread ID | PR 番号>   # BLOCKED な session に claude --resume で介入
```

## thread state machine

```
NEW → INVESTIGATING → READY_APPLY | READY_REPLY | NEED_HUMAN
    → APPLIED → WAITING_HUMAN → (人間の追加コメントで再 INVESTIGATING) | RESOLVED

任意の状態 → BLOCKED（permission block / 失敗。attach で人間が介入して復帰）
```

## セットアップ

要件: Node.js 24+ / `gh` CLI（認証済み）/ `claude` CLI（ログイン済み）

```bash
npm install
npm link   # pr-agent コマンドとして使えるようにする
```

### GitHub App（bot 名義での返信・resolve）

`~/.config/pr-agent/config`:

```
APP_ID=123456
PRIVATE_KEY=~/.config/pr-agent/app.pem
BOT_COMMENT_FOOTER=
```

未設定の場合は本人名義（gh の通常認証）にフォールバックする。
push と Copilot レビュー要求は常に本人名義。

## Non-goals

- **coding agent そのものは作らない** — 実装・調査は Claude Code (`claude -p`) に委譲する
- **Claude Code harness を再実装しない** — session 管理・ツール・permission は Claude Code のものを使う
- **GitHub の代替 UI を作らない** — レビューの UI は GitHub、介入の UI は Claude Code
- **汎用 workflow engine を作らない** — 対象は PR レビューループのみ
- v0.1 では作らない: daemon / webhook 監視、Issue-wide decision propagation（PR 間の前提伝播）、複数 PR 連携、Issue → 実装の自動化
