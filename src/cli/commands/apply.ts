import { runClaude } from '../../claude/client.ts';
import { botCommentFooter } from '../../github/bot.ts';
import { getPrInfo, replyToThread, requestCopilotReview, resolveThread } from '../../github/client.ts';
import { APPLY_RESULT_SCHEMA, pApplyPrompt, type ApplyResult } from '../../review/prompts.ts';
import { checkApplyReadiness, parseVerdict, type Verdict } from '../../review/state.ts';
import { listThreads, updatePr, updateThread, type ThreadRow } from '../../store/db.ts';
import { run } from '../../lib/exec.ts';
import { ensureWorkdir, prepareForApply } from '../../lib/workdir.ts';
import { resolveTargetPr, shortId } from '../context.ts';

function verdictOf(row: ThreadRow): Verdict | null {
  if (!row.verdict_json) return null;
  try {
    return parseVerdict(JSON.parse(row.verdict_json));
  } catch {
    return null;
  }
}

export async function apply(args: string[], flags: Map<string, string>): Promise<void> {
  const cwd = process.cwd();
  const { ref, row: prRow } = await resolveTargetPr(args[0], cwd);

  const threads = listThreads(ref.repo, ref.number);
  const readiness = checkApplyReadiness(threads);
  if (!readiness.ok && !flags.has('force')) {
    console.log('apply を実行できません:');
    for (const reason of readiness.reasons) console.log(`  - ${reason}`);
    return;
  }

  const pr = await getPrInfo(ref);
  if (prRow.head_sha && pr.headRefOid !== prRow.head_sha) {
    console.warn(
      `警告: 前回 sync 時から PR の HEAD が変わっています（${prRow.head_sha.slice(0, 8)} → ${pr.headRefOid.slice(0, 8)}）。` +
        '検討結果が古い可能性があります。不安なら先に pr-agent sync を再実行してください',
    );
  }

  const applyItems = threads
    .filter((t) => t.state === 'READY_APPLY')
    .map((row) => ({ row, verdict: verdictOf(row) }))
    .filter((x): x is { row: ThreadRow; verdict: Verdict } => x.verdict !== null);

  const applyResults = new Map<string, ApplyResult['results'][number]>();
  let workdir = prRow.root_path;

  // --- フェーズ 1: コード修正（P セッション・single writer） ---
  if (applyItems.length > 0) {
    workdir = await ensureWorkdir(prRow);
    await prepareForApply(workdir, prRow.branch);
    updatePr(ref.repo, ref.number, { worktree_path: workdir });

    console.log(`P session で ${applyItems.length} 件の修正を実行します（${workdir}）...`);
    const result = await runClaude({
      resume: prRow.main_session_id,
      prompt: pApplyPrompt(workdir, prRow.branch, applyItems),
      cwd: workdir,
      jsonSchema: APPLY_RESULT_SCHEMA,
    });

    if (!result.ok) {
      console.error(`P session での修正に失敗しました (${result.kind}): ${result.message}`);
      console.error(`介入する場合: claude --resume ${prRow.main_session_id}`);
      console.error('介入後に再度 pr-agent apply を実行してください');
      process.exitCode = 1;
      return;
    }

    const parsed = result.structured as ApplyResult;
    for (const r of parsed.results) applyResults.set(r.thread_id, r);

    for (const { row } of applyItems) {
      const r = applyResults.get(row.github_thread_id);
      if (!r) {
        updateThread(row.github_thread_id, { state: 'BLOCKED', blocked_reason: 'P session の結果に含まれていません' });
        console.log(`  ${shortId(row.github_thread_id)} → BLOCKED（結果なし）`);
        continue;
      }
      if (r.status === 'FAILED') {
        updateThread(row.github_thread_id, { state: 'BLOCKED', blocked_reason: `修正失敗: ${r.summary}` });
        console.log(`  ${shortId(row.github_thread_id)} → BLOCKED（修正失敗）`);
      } else {
        updateThread(row.github_thread_id, { state: 'APPLIED', applied_commit: r.commit ?? null });
        console.log(`  ${shortId(row.github_thread_id)} → APPLIED（${r.status}）`);
      }
    }

    // --- フェーズ 2: push（本人名義） ---
    const { stdout: aheadOut } = await run('git', ['rev-list', `origin/${prRow.branch}..HEAD`, '--count'], {
      cwd: workdir,
    });
    if (Number(aheadOut.trim()) > 0) {
      console.log('push します...');
      await run('git', ['push', 'origin', prRow.branch], { cwd: workdir });
    } else {
      console.log('新しい commit はありません（push をスキップ）');
    }
  }

  // --- フェーズ 3: GitHub への返信 / resolve（bot 名義・push 成功後のみ） ---
  const footer = botCommentFooter();
  const toReply = listThreads(ref.repo, ref.number).filter(
    (t) => t.replied === 0 && (t.state === 'APPLIED' || t.state === 'READY_REPLY' || t.state === 'NEED_HUMAN'),
  );

  let copilotInvolved = false;
  for (const row of toReply) {
    const verdict = verdictOf(row);
    if (!verdict) continue;

    let body = verdict.github_reply;
    const applied = applyResults.get(row.github_thread_id);
    if (applied?.status === 'FIXED' && applied.commit) {
      body += `\n\n修正 commit: ${applied.commit}`;
    } else if (applied?.status === 'SKIPPED') {
      body = `${verdict.github_reply}\n\n（検討の結果、コード変更は行いませんでした: ${applied.summary}）`;
    }
    if (footer) body += `\n\n${footer}`;

    try {
      const { commentId } = await replyToThread(ref.repo, row.github_thread_id, body);
      const isBotThread = row.author_is_bot === 1;
      let nextState: ThreadRow['state'] = 'WAITING_HUMAN';
      let resolvedByUs = 0;
      if (isBotThread && row.state !== 'NEED_HUMAN') {
        await resolveThread(ref.repo, row.github_thread_id);
        nextState = 'RESOLVED';
        resolvedByUs = 1;
      }
      updateThread(row.github_thread_id, {
        replied: 1,
        last_posted_comment_id: commentId,
        last_seen_comment_id: commentId,
        state: nextState,
        resolved_by_us: resolvedByUs,
      });
      console.log(`  ${shortId(row.github_thread_id)} 返信済み → ${nextState}`);
      if (row.author?.toLowerCase().includes('copilot')) copilotInvolved = true;
    } catch (err) {
      console.error(`  ${shortId(row.github_thread_id)} 返信に失敗: ${(err as Error).message}`);
      updateThread(row.github_thread_id, { blocked_reason: `返信失敗: ${(err as Error).message}` });
    }
  }

  // --- フェーズ 4: Copilot 再レビュー要求（本人名義） ---
  if (copilotInvolved && applyItems.length > 0) {
    console.log('Copilot に再レビューを要求します...');
    const ok = await requestCopilotReview(ref);
    if (!ok) console.warn('Copilot 再レビューの要求に失敗しました（手動で要求してください）');
  }

  const { stdout: newHead } = await run('git', ['rev-parse', 'HEAD'], { cwd: workdir }).catch(() => ({ stdout: '' }));
  if (newHead.trim()) updatePr(ref.repo, ref.number, { head_sha: newHead.trim() });

  console.log('\napply 完了。pr-agent status で状態を確認できます');
}
