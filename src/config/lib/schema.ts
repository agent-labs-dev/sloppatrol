import { z } from 'zod';
import { DEFAULT_TEST_PATTERNS } from '../../globs/index.js';

const CLI_AGENTS = ['claude', 'codex', 'opencode'] as const;
export type CliAgent = (typeof CLI_AGENTS)[number];

/**
 * How a role runs (ADR 0003): a local agent CLI that gets the role's tools
 * over MCP, or Sloppatrol's own loop on an API key.
 */
const runtimeSchema = z.union([
  /** The first agent CLI on PATH: claude, then codex, then opencode. */
  z.literal('auto'),
  z.enum(CLI_AGENTS).transform((agent) => ({ runtime: 'cli' as const, agent })),
  z.object({
    runtime: z.literal('cli'),
    agent: z.enum(CLI_AGENTS).optional(),
    /** Placeholders: {prompt}, {mcp}, {mcpUrl}, {workdir}. */
    command: z.string().optional(),
  }),
  z.object({
    runtime: z.literal('model'),
    via: z.enum(['anthropic', 'openai', 'openrouter', 'custom']),
    model: z.string(),
    endpoint: z.string().optional(),
  }),
]);
export type RoleRuntimeInput = z.infer<typeof runtimeSchema>;

const limits = {
  /** Overrides the top-level `agent` for this role. */
  use: runtimeSchema.optional(),
  maxSteps: z.number().int().positive().default(60),
  timeoutMinutes: z.number().positive().default(30),
  budgetUsd: z.number().positive().optional(),
};

/**
 * A command as a plain string, or as Speedpatrol's `{ run: <command> }`: both
 * profiles sit side by side in the same repos, so the two shapes are accepted
 * and stored the same way.
 */
const commandSchema = z.union(
  [
    z.string().min(1),
    z
      .object({ run: z.string().min(1) })
      .strict()
      .transform((entry) => entry.run),
  ],
  { error: 'expected a command string such as "bun install", or { run: <command> }' },
);

const checkSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, 'lowercase letters, digits, dot, dash and underscore'),
  run: z.string().min(1),
  timeoutMinutes: z.number().positive().default(20),
  /** This check runs tests: the mutation proof of a tests refactor must turn it red. */
  tests: z.boolean().default(false),
});

export const configSchema = z
  .object({
    version: z.literal(1).default(1),
    project: z.object({ name: z.string().default('app'), source: z.string().default('.') }).prefault({}),
    /** The runtime of every role, unless a role sets its own `use`. */
    agent: runtimeSchema.default('auto'),
    /** Runs once in each fresh checkout or worktree, before the checks: install, codegen. */
    prepare: z.array(commandSchema).default([]),
    /**
     * Mechanical tidy-up commands run in the refactorer's worktree after its
     * session and before the gate: remove the imports and helpers an edit left
     * unused, format, sort. They run on every attempt, so residue from a session
     * that ran out of time never reaches a check. A failing command is logged
     * and left to the checks: cleanup never decides the verdict.
     */
    cleanup: z.array(commandSchema).default([]),
    /**
     * The oracle. Each check must pass on the patrolled commit before
     * Sloppatrol starts work, and again on every refactor.
     */
    checks: z.array(checkSchema).min(1, 'add at least one check: the tests'),
    /** Which files are tests. A refactor changes tests or source, never both. */
    tests: z.array(z.string()).default([...DEFAULT_TEST_PATTERNS]),
    /**
     * Test files that no check runs, e.g. an integration tier that needs
     * services. Nothing would prove a change to them, so no refactor may make one.
     */
    uncheckedTests: z.array(z.string()).default([]),
    /** Where the surveyor looks. Empty means the whole repository. */
    focus: z.array(z.string()).default([]),
    /** Files no agent may change: generated code, vendored code, migrations. */
    ignore: z.array(z.string()).default([]),
    /**
     * `ban` bans every comment but the kinds `playbook/comments.md` lists: every
     * role then works to remove the rest and to fix comments the code contradicts.
     * Off, comments that say why stay.
     */
    comments: z.object({ ban: z.boolean().default(false) }).prefault({}),
    guards: z
      .object({
        maxFiles: z.number().int().positive().default(12),
        maxLines: z.number().int().positive().default(600),
        /** A changed file may not end longer than this, or than it was at base. */
        fileLines: z.number().int().positive().default(600),
        /** A folder that gains a file may not hold more source files directly than this, or than it did at base. */
        dirFiles: z.number().int().positive().default(40),
      })
      .prefault({}),
    mutation: z
      .object({
        /**
         * Bugs planted on the lines a source refactor kept. Each costs one test
         * run on main, and one more on the change when main's tests catch it.
         * 0 turns the proof off.
         */
        sourceBugs: z.number().int().nonnegative().default(2),
      })
      .prefault({}),
    agents: z
      .object({
        surveyor: z
          .object({
            ...limits,
            enabled: z.boolean().default(true),
            /** Survey again when fewer open opportunities than this remain. */
            minBacklog: z.number().int().nonnegative().default(3),
            /** The most opportunities one survey records. */
            maxPerSurvey: z.number().int().positive().default(8),
          })
          .prefault({}),
        refactorer: z
          .object({
            ...limits,
            enabled: z.boolean().default(true),
            maxPerCycle: z.number().int().positive().default(1),
            /**
             * Extra opportunities to try in a cycle when an earlier attempt is
             * rejected or fails before `timeoutMinutes` elapses. 0 disables fallback.
             */
            maxFallbacksPerCycle: z.number().int().nonnegative().default(1),
            /** Attempts per opportunity before it is exhausted. */
            maxAttempts: z.number().int().positive().default(2),
            /** Times one attempt may run the checks with run_checks. The gate runs them again on the commit. */
            maxCheckRuns: z.number().int().positive().default(1),
            /**
             * A session that stops at its timeout hands its worktree to one
             * bounded completion session, which finishes the change and tidies
             * what it left unused instead of letting the gate reject a
             * half-finished edit. These are that session's limits.
             */
            cleanupTimeoutMinutes: z.number().positive().default(15),
            cleanupMaxSteps: z.number().int().positive().default(30),
          })
          .prefault({}),
        /** Scores files against the metrics rubric, for the scorecard and for each refactor's proof. */
        assessor: z.object({ ...limits }).prefault({}),
        reviewer: z.object({ ...limits, enabled: z.boolean().default(true) }).prefault({}),
      })
      .prefault({}),
    /** The LLM-judged quality metrics (ADR 0004). */
    metrics: z
      .object({
        enabled: z.boolean().default(true),
        /**
         * Files the assessor scores per cycle that have no valid score yet: the
         * most changed first, then the largest. Coverage grows until every file is scored.
         */
        panel: z.number().int().positive().default(100),
        /** How far a metric that is not a target may drop before the refactor is rejected, for judge noise. */
        tolerance: z.number().nonnegative().default(0.5),
        /** Independent assessor sessions per proof; each score is their mean. */
        judges: z.number().int().positive().default(3),
        /** Assessor sessions that run at once, for the scorecard and for the judges of a proof. */
        parallel: z.number().int().positive().default(3),
      })
      .prefault({}),
    github: z
      .object({
        enabled: z.boolean().default(false),
        repo: z.string().optional(),
        labels: z.array(z.string()).default(['sloppatrol']),
        draft: z.boolean().default(false),
        /** Sloppatrol waits while this many of its pull requests are open. */
        maxOpen: z.number().int().positive().default(3),
      })
      .prefault({}),
    patrol: z
      .object({
        intervalMinutes: z.number().positive().default(60),
        /** Double the wait after each cycle that found and did nothing, up to `maxIntervalMinutes`. */
        backoff: z.boolean().default(true),
        maxIntervalMinutes: z
          .number()
          .positive()
          .default(24 * 60),
        /** The most cycles that start in any 24 hours. 0 sets no cap. */
        maxCyclesPerDay: z.number().int().nonnegative().default(6),
        /** Skip a cycle while the 1-minute load average is above this. The CPU count by default; 0 never skips. */
        maxLoad: z.number().nonnegative().optional(),
        /** The ref to patrol. A `remote/branch` is fetched first. */
        pull: z.string().default('origin/main'),
        /**
         * The CPU niceness Sloppatrol and every process it starts run at (and on
         * Linux, the lowest best-effort I/O priority). 0 runs them at normal priority.
         */
        nice: z.number().int().min(0).max(19).default(10),
        /**
         * The names of the checks the patrol runs, e.g. a fast set without the
         * slow integration tier. Empty runs every check.
         */
        checks: z.array(z.string()).default([]),
      })
      .prefault({}),
  })
  .superRefine((config, issues) => {
    const names = new Set(config.checks.map((c) => c.name));
    for (const [index, name] of config.patrol.checks.entries())
      if (!names.has(name))
        issues.addIssue({ code: 'custom', path: ['patrol', 'checks', index], message: `no check is named ${name}` });
  })
  // Every consumer reads `checks`, so it holds only the checks the patrol runs.
  .transform((config) => {
    const picked = new Set(config.patrol.checks);
    return picked.size ? { ...config, checks: config.checks.filter((c) => picked.has(c.name)) } : config;
  });

export type SloppatrolConfig = z.infer<typeof configSchema>;
export const CLI_AGENT_NAMES: readonly string[] = CLI_AGENTS;
