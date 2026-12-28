# Configuration


```yaml
# .sloppatrol/sloppatrol.yml
agent: auto
prepare: [pnpm install --frozen-lockfile]   # each fresh checkout and worktree
cleanup: [pnpm lint --fix]                  # mechanical tidy-up in the worktree, before the gate
checks:                                     # the oracle
  - { name: typecheck, run: pnpm typecheck }
  - { name: lint, run: pnpm lint }
  - { name: test, run: pnpm test, tests: true }   # tests: true marks the checks a planted bug must turn red
focus: [src/**]                             # where the surveyor looks (default: everywhere)
ignore: [src/generated/**]                  # what no agent may change
uncheckedTests: [tests/e2e/**]              # tests no check runs: no refactor may change them
comments: { ban: false }                    # true: remove comments and fix the ones the code contradicts
guards: { maxFiles: 12, maxLines: 600, fileLines: 600, dirFiles: 40 }   # diff size; then the file-length and folder-width budgets
mutation: { sourceBugs: 2 }                 # bugs planted on lines a source refactor kept; 0 turns it off
metrics: { enabled: true, panel: 100, tolerance: 0.5, judges: 3, parallel: 3 }   # panel: files newly scored per cycle; parallel: assessor sessions at once
agents:
  surveyor: { minBacklog: 3, maxPerSurvey: 8 }
  refactorer: { maxPerCycle: 1, maxFallbacksPerCycle: 1, maxAttempts: 2, timeoutMinutes: 45, cleanupTimeoutMinutes: 15 }
  reviewer: { enabled: true }
github: { enabled: true, draft: false, maxOpen: 3, labels: [sloppatrol] }
patrol: { intervalMinutes: 60, pull: origin/main }
```

## Comments

Off by default: the agents delete comments that narrate or record history and keep the ones that say why. With `comments: { ban: true }` every role also reads [the comments page](../playbook/comments.md). Only tool directives, owned TODOs, `External: … Retires when …` constraints and labelled contract docs on exported names stay. The patrol then works on removing the rest (a name, a type, a contract or the owner's document carries what they said) and on comments that contradict the code. Scores the assessor already gave keep until a file changes, so the clarity mean moves as files are rescored.

## How hard the patrol works

The defaults keep the patrol light, so it can stay on next to your own work on a shared machine:

```yaml
metrics: { panel: 100, judges: 3, parallel: 3 } # 100 new files scored per cycle; three assessor sessions at once
agents:
  refactorer: { maxPerCycle: 1, maxFallbacksPerCycle: 1, maxCheckRuns: 1 } # one verified refactor per cycle, one fallback if an early attempt fails; it runs your checks once before the gate
patrol:
  nice: 10                # CPU niceness of Sloppatrol and everything it starts; on Linux also I/O priority best-effort 7. 0: normal
  checks: []              # the names of the checks the patrol runs, e.g. [typecheck, unit]; empty runs them all
  intervalMinutes: 60     # the shortest wait between cycles
  backoff: true           # double the wait after each cycle that finds nothing...
  maxIntervalMinutes: 1440 # ...up to a day
  maxCyclesPerDay: 6      # 0: no cap
  maxLoad: 8              # skip a cycle while the 1-minute load average is above this; default the CPU count, 0 never skips
```

Every check also has a `timeoutMinutes` (20 by default). The checks run once on each new commit of `patrol.pull`, once when the refactorer asks, and once in the gate; a tests refactor adds one run for its planted bug (two for `characterize`). A source refactor adds up to two runs of the test checks per `mutation.sourceBugs`: one on `main`, and one on the change when the tests on `main` catch the bug. With the default of 2 that is at most four runs, so on a repo with slow tests lower it, or set it to 0. Use `patrol.checks` to leave a slow tier out; add its tests to `uncheckedTests` so no refactor changes them.

## Where the checks run

The checks on the patrolled commit run in a fresh, detached git worktree under `.sloppatrol/runs/checkouts/<sha>`, and a refactor runs in its own worktree under `.sloppatrol/runs/worktrees/`. Both hold the committed files only: nothing that git ignores. The profile itself is always the one in your working tree, for `check --ref` too: `--ref` chooses only the commit whose files the checks run against. A check that reads an ignored cache (a pinned download, a generated input) fails there although it passes in your own checkout. `prepare` runs in each fresh checkout and worktree before the checks, so carry such files in from your own checkout:

```yaml
prepare:
  - mkdir -p tools/.cache
  - cp -a "$(git rev-parse --path-format=absolute --git-common-dir)/../tools/.cache/." tools/.cache/
```

`git rev-parse --git-common-dir` names the repository's `.git` directory, so the step also finds your checkout from a worktree. A cache you can rebuild is often simpler to rebuild in `prepare`.

An assessor session waits on its model, not the CPU: three at once used about 1.2 GB and a fifth of one core in total, scoring about 14 s a file against 46 s for one at a time. On a machine short of memory, set `metrics: { panel: 20, parallel: 1 }`.

For the earlier, heavier schedule, set `agents.refactorer.maxCheckRuns: 20` and `patrol: { nice: 0, backoff: false, maxCyclesPerDay: 0, maxLoad: 0 }`.

Every role also takes `maxSteps`, `timeoutMinutes` and `budgetUsd` (model runtime). Pull requests open with your `gh` login.

`cleanup` runs in the refactorer's worktree after its session and before the gate: deterministic, mechanical tidy-up such as removing an import the edit made unused or formatting. A failing cleanup command is logged and left to the checks, so it never decides a verdict by itself. It is not a check and never weakens one.

`prepare` and `cleanup` take each command as a string, or as `{ run: <command> }` as Speedpatrol writes them; both forms run the same command.

A refactorer session that reaches `timeoutMinutes` hands its worktree to one completion session (`cleanupTimeoutMinutes`, `cleanupMaxSteps`) that finishes the change and removes what it left unused, instead of letting the gate reject a half-finished edit.

`.sloppatrol/sloppatrol.yml` and `.sloppatrol/instructions.md` are committed. `.sloppatrol/runs/` holds local data (checkouts, worktrees, opportunities, refactors, check runs, sessions) as plain JSON, and git ignores it.
