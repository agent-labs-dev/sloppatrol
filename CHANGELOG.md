# Changelog

## [Unreleased]

### Added

- A `delete_file` tool for the refactorer that deletes tracked files inside its worktree under the same side, frozen-file, and symlink rules as edits, so split refactors can remove the old file without wider CLI permissions.
- `comments: { ban: true }` bans every comment but tool directives, owned TODOs, `External: … Retires when …` constraints and labelled contract docs. Every role then reads `playbook/comments.md` and works on removing the rest and on comments that contradict the code. Off by default.
- Playbook rules: a split makes a folder and moves the whole concept, parse at the boundary once, failures are typed values, hosts discover features instead of importing them, dependencies point inward, and a rule a check can decide is a check. New smells for each, plus silent swallows and suppressions without a reason.
- Gate budgets on the touched files, from nebula-desktop's and nebula-mobile's `check:budgets`: a changed file may not end longer than `guards.fileLines` (600), or than it was at base; a folder that gains a file may not hold more than `guards.dirFiles` (40) source files directly, or than it did at base; and a refactor adds no comment line on balance. Moves and splits are free.
- A comment-only proof for TypeScript and JavaScript: when every changed code file parses to the same tokens as on main, the proof says so and the gate plants no bug, which saves the test runs. Other languages keep the planted bugs.
- The census lists the source files with the most suppressions and comment lines, and a `Ratchets` guardrail for the repo's own budget, ratchet or baseline checks. The surveyor starts with the debt they measure.

### Changed

- The picker ranks smaller in-budget opportunities ahead of oversized `split-module` refactors (files exceeding `guards.maxLines`), and breaks ties by touched file size and file count. The surveyor prompt also carries the configured line and file budgets so large splits can be proposed in single-concept steps.
- The refactorer prompt and `get_opportunity` include the configured guard budgets (max files, max changed lines with verbatim move netting, zero net added comment lines, no suppressions or type escapes) and all guard findings, failed check tails, and rejection reasons from prior attempts on the same opportunity.
- When an attempt in a patrol cycle is rejected or fails before `agents.refactorer.timeoutMinutes` elapses, the cycle tries up to `agents.refactorer.maxFallbacksPerCycle` (default `1`) additional distinct opportunities before finishing.
- The TypeScript, React and Python split moves no longer leave re-exports at the old path: the old path becomes the concept's entry, or every import moves.
- The React page describes one data flow, adapter → service → store → hook → component, with lifecycle effects in one kit of named hooks.

### Fixed

- Publishing a pull request now removes the refactor's worktree and local branch immediately instead of keeping them on disk until the pull request merges or closes. `syncGithub` also removes leftover worktrees for already-published pull requests, and `removeWorktree` prunes stale Git worktree entries when `git worktree remove` fails.
- Authentication errors in refactorer, assessor, and reviewer sessions (for example, expired tokens returning 401) now mark the refactor as `failed` and leave `opportunity.attempts` unchanged instead of spending an attempt. Non-auth session errors (such as exiting without `finish` or per-prompt API errors) still count against `maxAttempts`.
- The `maxLines` size guard nets verbatim code blocks moved across files, so splitting a large file counts only the lines that actually changed instead of double-counting every moved line.
- A cycle fails, with git's error, when it cannot fetch the remote of `patrol.pull`, instead of patrolling the stale remote-tracking ref. `sloppatrol doctor` shows the same error.

## [0.4.1] - 2026-11-18

### Fixed

- The scorecard shows each assessor's whole evidence instead of cutting it at 200 characters.
- The `sloppatrol.yml` that `init` writes says run data is kept in `.sloppatrol/runs/` (git-ignored) and checkouts in the user's cache.
- `sloppatrol publish` prints "No verified refactors to publish." when there is nothing to publish, with or without `--dry-run`.

## [0.4.0] - 2026-11-16

### Breaking

- `sloppatrol init` writes `checks: []` when it cannot find the repository's test command, instead of a placeholder check that always fails. Sloppatrol does not load a config without checks, so add the real ones to `.sloppatrol/sloppatrol.yml` before `sloppatrol check` or a patrol.
- The improvement proof keeps a refactor when at least one target metric improves and no scored metric drops by more than `metrics.tolerance`. Before, every target had to go up and only the non-target metrics had the tolerance.
- Source checkouts and worktrees live in the user's cache (`$XDG_CACHE_HOME/sloppatrol`, or `~/.cache/sloppatrol`), keyed by source and profile, so tools that lint the repository never see them. Reports stay in the profile's `runs/`. On the next run, Sloppatrol moves or prunes the checkouts an older version left under `runs/`.

### Added

- `sloppatrol check --ref <ref>` runs the checks on another commit instead of `patrol.pull`. `--ref HEAD` tries your branch's committed files with the working tree's profile. `check` takes the repository lock, so it cannot prune a checkout a running patrol uses.
- `prepare` and `cleanup` accept `{ run: <command> }`, Speedpatrol's shape, as well as a plain string.
- [Configuration](docs/configuration.md) explains where the checks run and how `prepare` carries an ignored cache into the checkout.

### Changed

- `init` uses the declared package manager or lockfile, including `bun.lock` and `bun.lockb`. Project names come from package metadata or the origin repository before the checkout folder.
- The census counts Lua source files.
- Config validation uses Zod 4, so some error messages read differently.
- CI validates workflows and scans the full Git history for secrets. Superseded PR checks cancel automatically.

### Fixed

- A cached source checkout is checked before reuse, and a stale or half-migrated worktree is recreated.

## [0.3.0] - 2026-11-06

### Breaking

Sloppatrol is a patrol again, and only a patrol: a surveyor, a refactorer, a code gate (your own checks plus a planted bug), three blind assessors and a veto-only reviewer. The audit and the project-rules gate are removed:

- `scripts/gate.py`, `scripts/ledger.py` and `scripts/agents.py`, and their Python tests.
- The skill's audit, verify, rules, docs, setup and contracts routes, and the lens and language references that fed them. The playbook (`playbook/smells.md` and the rest) is the surveyor's reference again.
- The `project-rules` patrol check, and the surveyor's `list_findings` and `get_lens` tools.
- `sloppatrol init` no longer vendors `gate.py`, `agents.py`, `LICENSE` or `SOURCE.md` into `.sloppatrol/`, and `sloppatrol init --refresh` is gone.
- The composite GitHub Action (`uses: agent-labs-dev/sloppatrol@<sha>`).

`sloppatrol review <pr|branch>` stays.

The patrol is light by default, so it can stay on across many repos on a shared machine. Scoring keeps its pace: 100 new files a cycle, three assessor sessions at once, since they wait on the model rather than the CPU.

- Sloppatrol and every check and agent it starts run at niceness 10, and on Linux at I/O priority best-effort 7 (`patrol.nice`, 0 for normal priority).
- `patrol.checks` names a fast check set for the patrol. The refactorer runs the checks at most once per attempt before the gate (`agents.refactorer.maxCheckRuns`).
- A cycle waits while the 1-minute load average is above the CPU count (`patrol.maxLoad`), and at most 6 cycles start in any 24 hours (`patrol.maxCyclesPerDay`). After a cycle that finds nothing, the wait doubles, up to a day (`patrol.backoff`, `patrol.maxIntervalMinutes`).
- **Breaking:** `sloppatrol` no longer serves the dashboard. Add `--dashboard`, or run `sloppatrol dashboard`.
- `sloppatrol --once` runs one cycle and exits, and skips the cycle while the machine is busy or the daily cap is reached: it suits a scheduled CI job.

[Configuration](docs/configuration.md#how-hard-the-patrol-works) lists the settings that bring back the old schedule.

**Migration.** A repository that vendors `.sloppatrol/gate.py` or `.sloppatrol/agents.py`, or calls the action in CI, keeps working from its own copy, but nothing here updates it. Either drop the gate, its CI job and its `sloppatrol:` markers, or own the rules: move them under a path of your own and run them as an ordinary check. Delete `.sloppatrol/ledger.json` and `.sloppatrol/reports/`, which nothing reads now.

### Changed

- The surveyor looks for five more smells, each only in its behaviour-preserving form: defensive noise (checks and `try`/`catch` for cases the contracts rule out), reinvented wheels (hand-rolled code the standard library or an existing dependency does, never by adding one), session residue (debug prints nothing reads, unowned TODOs, commented-out code, placeholder names), comment narration, and incomplete migrations (an old and a new API side by side). [Smells](playbook/smells.md) maps each to an existing opportunity kind.
- Each rubric metric lists look-alikes not to count against a file (`skip`), next to what to look for, and the surveyor has a list of changes not to propose, both drawn from the removed lenses' "Do not flag" sections. The rubric text changed, so its version hash did: cached scores are not compared with new ones, and each file is scored again as the panel reaches it.
- `get_census` and `sloppatrol census` add navigation aids, found by regex without a model, for TypeScript, JavaScript, Python and Lua: how many files import each file (also shown beside the largest and most changed files), functions that only forward their parameters to one call, and top-level symbols named once elsewhere. They are labelled as places to look, not evidence. On nebula's main branch (7,041 such files) the pre-pass reads in about 0.2 seconds and analyses in about 1 second, and the census goes from about 0.4 to about 1.5 seconds.
- A source refactor keeps the tests as strong: the gate plants up to `mutation.sourceBugs` bugs (2 by default) on lines the refactor kept, on main and on the change, and rejects the refactor when the tests catch one on main and miss it on the change. Each bug costs one run of the test checks on main, and one more on the change when main's tests catch it: at most four extra runs per source refactor by default. Set `mutation.sourceBugs: 0` to turn it off.
