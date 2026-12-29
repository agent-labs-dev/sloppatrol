import { editTools, finishTool, type RoleOutcome, repoTools, runRole, tool } from '../../agents/index.js';
import { resolveRuntime, type SloppatrolConfig } from '../../config/index.js';
import type { CheckRun, Mutation, Opportunity, Refactor } from '../../domain/index.js';
import { git } from '../../git/index.js';
import { changeTools } from './change-tools.js';
import { type RoleContext, systemPrompt } from './context.js';
import { REFACTORER, REFACTORER_COMPLETE, REFACTORER_TESTS } from './prompts.js';

const CHECK_OUTPUT_TAIL = 1200;

export function opportunityMarkdown(opportunity: Opportunity): string {
  return [
    `# ${opportunity.title}`,
    `Kind: \`${opportunity.kind}\`. Side: ${opportunity.side} files only. Target metrics: ${(opportunity.metrics ?? []).join(', ') || 'none named'}.`,
    `Files: ${opportunity.files.map((f) => `\`${f}\``).join(', ')}`,
    `## Problem\n\n${opportunity.problem}`,
    `## Change\n\n${opportunity.change}`,
    `## Benefits\n\n${opportunity.benefits}`,
  ].join('\n\n');
}

function guardLimitsMarkdown(guards: SloppatrolConfig['guards']): string {
  return [
    '## Guard limits (every finding rejects the refactor)',
    `- At most ${guards.maxFiles} changed files and ${guards.maxLines} changed lines. Verbatim contiguous blocks moved across files are netted; rewritten code, new glue, and edited imports count against ${guards.maxLines}, so move code verbatim when splitting.`,
    '- Zero net added comment lines across the diff: do not add docstrings, section headers, or explanatory comments.',
    '- Zero new lint suppressions (`# noqa`, `eslint-disable`, `biome-ignore`, etc.), type suppressions (`# type: ignore`, `@ts-ignore`, etc.), type escapes (`: any`, `as any`, `as unknown as`), or coverage exclusions.',
    `- File length budget: ${guards.fileLines} lines (or the file's length at base). Folder width budget: ${guards.dirFiles} direct source files (or the folder's width at base).`,
  ].join('\n');
}

function tailOutput(output: string): string {
  const trimmed = output.trim();
  if (!trimmed) return '';
  return trimmed.length <= CHECK_OUTPUT_TAIL ? trimmed : `...\n${trimmed.slice(-CHECK_OUTPUT_TAIL)}`;
}

function priorAttemptsMarkdown(opportunity: Opportunity, prior: Refactor[], checkRuns: CheckRun[]): string {
  if (prior.length === 0) {
    if (!opportunity.reason) return '';
    return `## Previous attempt failed\n\nA prior attempt at this opportunity was rejected. Do not repeat it:\n- ${opportunity.reason}`;
  }
  const sections = prior.map((attempt, index) => {
    const lines: string[] = [`### Attempt ${index + 1} (${attempt.status})`];
    if (attempt.reason) lines.push(`Rejection: ${attempt.reason}`);
    if (attempt.verdict?.guards.length) {
      lines.push('Guard findings:');
      for (const finding of attempt.verdict.guards) {
        lines.push(`- ${finding.guard}${finding.file ? ` \`${finding.file}\`` : ''}: ${finding.detail}`);
      }
    }
    const verdictFailed = (attempt.verdict?.checks ?? []).filter((check) => !check.ok);
    const sessionFailed =
      verdictFailed.length > 0
        ? []
        : (
            checkRuns
              .filter((run) => run.refactorId === attempt.id && run.purpose === 'refactorer')
              .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
              .at(-1)?.results ?? []
          ).filter((check) => !check.ok);
    const failedChecks = verdictFailed.length > 0 ? verdictFailed : sessionFailed;
    if (failedChecks.length) {
      lines.push('Failed checks:');
      for (const check of failedChecks) {
        const tail = tailOutput(check.output);
        lines.push(`- \`${check.name}\`${tail ? `:\n\`\`\`\n${tail}\n\`\`\`` : ''}`);
      }
    }
    if (attempt.verdict?.review && !attempt.verdict.review.approve) {
      lines.push(`Reviewer rejected: ${attempt.verdict.review.reasons}`);
    }
    return lines.join('\n');
  });
  return [
    '## Previous attempts failed',
    'Fix every issue below before calling `finish`; do not repeat a rejected approach.',
    ...sections,
  ].join('\n\n');
}

/** Lets one refactorer session edit `worktree` to make the opportunity real. */
export async function refactor(
  ctx: RoleContext,
  input: { opportunity: Opportunity; worktree: string; baseSha: string; refactorId: string; branch: string },
): Promise<RoleOutcome & { mutation?: Mutation; timedOut?: boolean }> {
  const { config } = ctx.loaded;
  const { opportunity, worktree, baseSha } = input;
  const prior = (await ctx.store.listRefactors())
    .filter(
      (r) =>
        r.opportunityId === opportunity.id &&
        r.id !== input.refactorId &&
        (r.status === 'rejected' || (r.status === 'failed' && !r.runtimeError)),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const checkRuns = prior.length > 0 ? await ctx.store.listCheckRuns() : [];
  const brief = [
    opportunityMarkdown(opportunity),
    guardLimitsMarkdown(config.guards),
    priorAttemptsMarkdown(opportunity, prior, checkRuns),
  ]
    .filter(Boolean)
    .join('\n\n');
  const change = changeTools(ctx, input);
  const tools = [
    tool(
      'get_opportunity',
      'The opportunity to make real, its guard limits, and any prior rejection.',
      {},
      [],
      async () => ({
        text: brief,
      }),
    ),
    ...change.tools,
    tool('git_diff', 'Your change so far.', {}, [], async () => {
      await git(worktree, ['add', '-A']);
      return { text: (await git(worktree, ['diff', '--cached', '-M', baseSha])) || 'No change yet.' };
    }),
    ...repoTools(worktree),
    ...editTools(worktree),
    finishTool('Finish with the pull request summary, or with the reason you changed nothing.'),
  ];
  const role = opportunity.side === 'tests' ? `${REFACTORER}\n\n${REFACTORER_TESTS}` : REFACTORER;
  const system = await systemPrompt(ctx, role, opportunity.files);
  const run = (prompt: string, limits: { maxSteps: number; timeoutMinutes: number }) =>
    runRole({
      role: 'refactorer',
      runtime: ctx.runtimeFor(resolveRuntime(config, 'refactorer')),
      system,
      prompt,
      tools,
      limits,
      subject: `refactor:${input.refactorId}`,
      workdir: worktree,
      store: ctx.store,
      log: ctx.log,
    });
  const first = await run(`Make this opportunity real.\n\n${brief}`, {
    maxSteps: config.agents.refactorer.maxSteps,
    timeoutMinutes: config.agents.refactorer.timeoutMinutes,
  });
  let outcome = first;
  const timedOut = first.stop === 'timeout';
  if (timedOut) {
    // The session ran out of time mid-edit. It hands its worktree to one bounded
    // completion session, so a half-finished change or its leftover imports are
    // finished instead of being committed and rejected by a check.
    ctx.log(`[refactorer] timed out after ${config.agents.refactorer.timeoutMinutes} min; running a completion pass`);
    await change.settle();
    outcome = await run(`${REFACTORER_COMPLETE}\n\n${brief}`, {
      maxSteps: config.agents.refactorer.cleanupMaxSteps,
      timeoutMinutes: config.agents.refactorer.cleanupTimeoutMinutes,
    });
  }
  await change.settle();
  return { ...outcome, mutation: change.mutation(), timedOut };
}
