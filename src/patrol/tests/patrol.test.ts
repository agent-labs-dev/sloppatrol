import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime, finishTool } from '../../agents/index.js';
import { loadConfig } from '../../config/index.js';
import { fingerprintOf, type Opportunity } from '../../domain/index.js';
import { FakeGitHub } from '../../github/index.js';
import {
  checkNow,
  cycle,
  openBase,
  type PatrolDeps,
  publish,
  refactorNow,
  scoreNow,
  surveyNow,
} from '../../patrol/index.js';
import { Store } from '../../store/index.js';
import { agentCommand, fixtureRepo, gitIn, read, script, scriptQueue } from './fixture.js';

const SIMPLIFY = {
  kind: 'simplify',
  title: 'Compute the total with reduce',
  files: ['src/price.js'],
  problem: 'total() accumulates by hand.',
  change: 'Use reduce.',
  benefits: 'One expression, no mutable sum.',
  metrics: ['simplicity'],
  strength: 'strong',
};

const LOOP = `  let sum = 0;
  for (const item of items) {
    sum = sum + item.price * item.qty;
  }
`;
const REDUCE = '  const sum = items.reduce((acc, item) => acc + item.price * item.qty, 0);\n';

const approve = [
  { tool: 'get_change' },
  { tool: 'approve', input: { reasons: 'Same arithmetic, same rounding.', rules: 'No AGENTS.md in this repo.' } },
];
/** The assessor scores the version with `reduce(` higher: the refactor's own change. */
const reduceIsBetter = [
  { assess: [{ contains: 'reduce(', score: 3 }, { score: 2 }] },
  { tool: 'finish', input: { summary: 'Scored.' } },
];

function opportunity(overrides: Partial<Opportunity> = {}): Opportunity {
  const now = new Date().toISOString();
  return {
    id: `20260101T000000-${Math.random().toString(16).slice(2, 6)}`,
    fingerprint: fingerprintOf('simplify', ['src/price.js']),
    kind: 'simplify',
    side: 'source',
    title: 'Compute the total with reduce',
    files: ['src/price.js'],
    problem: 'p',
    change: 'c',
    benefits: 'b',
    metrics: ['simplicity'],
    strength: 'strong',
    status: 'open',
    attempts: 0,
    foundAt: 'x',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/**
 * The whole team end to end, with a scripted CLI agent in place of a model:
 * each role reaches Sloppatrol only through its MCP tools, as claude or
 * codex would, and only the gate decides what is kept.
 */
describe('a patrol', () => {
  const repos: string[] = [];
  afterEach(() => {
    for (const repo of repos.splice(0)) rmSync(repo, { recursive: true, force: true });
  });

  async function setUp(github = true) {
    const repo = fixtureRepo(github);
    repos.push(repo);
    const loaded = await loadConfig(repo);
    const fake = new FakeGitHub();
    const deps: PatrolDeps = { store: new Store(loaded.dir), github: fake, runtimeFor: createRuntime, log: () => {} };
    return { repo, loaded, deps, github: fake };
  }

  it('removes legacy and unregistered source copies when moving checkouts outside the repo', async () => {
    const { repo, loaded, deps } = await setUp(false);
    deps.store = new Store(loaded.dir, loaded.source);
    repos.push(deps.store.workspaceRoot);
    const legacy = deps.store.path('checkouts', 'legacy');
    gitIn(repo, 'worktree', 'add', '--detach', legacy, 'main');
    const stale = deps.store.workspacePath('checkouts', 'unregistered');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'residue'), 'old source');

    const base = await openBase(loaded, deps);

    expect(base.checks.status).toBe('passed');
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(base.dir.startsWith(deps.store.workspaceRoot)).toBe(true);
  });

  it('fails a CLI session that exits cleanly without finishing', async () => {
    const { repo } = await setUp();
    const runtime = createRuntime({ runtime: 'cli', command: 'true', label: 'scripted' });
    const outcome = await runtime.run(
      {
        system: '',
        prompt: '',
        workdir: repo,
        maxSteps: 2,
        timeoutMs: 5000,
        tools: [finishTool('Finish the session.')],
      },
      () => {},
    );
    expect(outcome).toMatchObject({ stop: 'error', cause: 'agent', finished: false });
  });

  it('surveys, refactors, verifies and opens a pull request; a merge finishes the opportunity', async () => {
    const { loaded, deps, github } = await setUp();
    deps.store = new Store(loaded.dir, loaded.source);
    repos.push(deps.store.workspaceRoot);
    script('surveyor', [
      { tool: 'get_census' },
      { tool: 'record_opportunity', input: { ...SIMPLIFY, kind: 'replace-mock' }, mustSucceed: false },
      { tool: 'record_opportunity', input: SIMPLIFY },
      { tool: 'finish', input: { summary: 'One opportunity.' } },
    ]);
    script('refactorer', [
      { tool: 'get_opportunity' },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'check_guards' },
      { tool: 'run_checks' },
      { tool: 'finish', input: { summary: 'total() now uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const first = await cycle(loaded, deps);

    expect(first.blocked).toBeUndefined();
    expect(first.surveyed).toBe(1);
    expect(first.refactors.map((r) => r.status)).toEqual(['verified']);
    expect(first.published).toEqual(['https://github.com/fake/repo/pull/1']);
    const pr = github.pullRequests[0]!;
    expect(pr.title).toBe('refactor: Compute the total with reduce');
    expect(pr.body).toContain('total() now uses reduce.');
    expect(pr.body).toContain('Same arithmetic, same rounding.');
    expect(pr.body).toContain('| Simplicity (target) | 50 → 75 (+25) |');
    expect(pr.body).toContain('2 tests passed on main, 2 on this change.');
    const refactored = (await deps.store.listRefactors())[0]!;
    expect(refactored.proof?.improvement).toMatchObject({ improved: true, targets: ['simplicity'] });
    expect(refactored.proof?.rules?.compliance).toBe('No AGENTS.md in this repo.');
    const [scorecard] = await deps.store.listScorecards();
    expect(scorecard?.units.map((u) => u.path).sort()).toEqual(['src/price.js', 'test/price.test.js']);
    expect(scorecard?.means.simplicity).toBe(2);
    expect(gitIn(loaded.source, 'show', `${refactored.headSha}:src/price.js`)).toContain('items.reduce(');
    expect(existsSync(pr.worktree)).toBe(false);
    expect(gitIn(loaded.source, 'branch', '--list', refactored.branch)).toBe('');
    expect(gitIn(loaded.source, 'worktree', 'list', '--porcelain')).not.toContain(pr.worktree);
    const [recorded] = await deps.store.listOpportunities();
    expect(recorded).toMatchObject({ status: 'proposed', kind: 'simplify', side: 'source' });
    const runs = await deps.store.listCheckRuns();
    // Two planted bugs on lines the refactor kept, each caught on main and on the change.
    expect(runs.map((r) => [r.purpose, r.branch === 'main' ? 'main' : r.branch ? 'change' : '', r.status])).toEqual([
      ['base', '', 'passed'],
      ['refactorer', 'change', 'passed'],
      ['gate', 'change', 'passed'],
      ['mutation', 'main', 'failed'],
      ['mutation', 'change', 'failed'],
      ['mutation', 'main', 'failed'],
      ['mutation', 'change', 'failed'],
    ]);
    expect(refactored.proof?.behaviour.held?.map((b) => [b.caughtBefore, b.caughtAfter])).toEqual([
      [true, true],
      [true, true],
    ]);
    expect(pr.body).toContain('The tests are as strong.');
    expect(await deps.store.listCycles()).toMatchObject([
      { sha: refactored.baseSha, surveyed: 1, refactors: [{ id: refactored.id, status: 'verified' }], published: 1 },
    ]);

    // A previously published open PR with a lingering legacy checkout (and any partial cached copy)
    // is cleaned up on the next cycle without waiting for merge or close.
    const legacy = deps.store.path('worktrees', refactored.id);
    const cached = deps.store.workspacePath('worktrees', refactored.id);
    mkdirSync(join(legacy, '..'), { recursive: true });
    gitIn(loaded.source, 'worktree', 'add', '-q', '-b', refactored.branch, legacy, refactored.headSha!);
    const { cpSync } = await import('node:fs');
    cpSync(legacy, cached, { recursive: true });
    rmSync(join(cached, 'src', 'price.js'));
    await deps.store.saveRefactor({ ...refactored, status: 'published', prUrl: pr.url, worktree: legacy });
    script('surveyor', [{ tool: 'finish', input: { summary: 'Nothing new.' } }]);
    await cycle(loaded, deps);
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(cached)).toBe(false);
    expect(gitIn(loaded.source, 'branch', '--list', refactored.branch)).toBe('');
    expect((await deps.store.listRefactors())[0]?.status).toBe('published');

    // A verified refactor still migrates a legacy checkout (and recovers from an interrupted copy)
    // without contacting GitHub when publishing is disabled.
    const retryLegacy = deps.store.path('worktrees', refactored.id);
    gitIn(loaded.source, 'worktree', 'add', '-q', '-b', refactored.branch, retryLegacy, refactored.headSha!);
    cpSync(retryLegacy, cached, { recursive: true });
    rmSync(join(cached, 'src', 'price.js'));
    await deps.store.saveRefactor({ ...refactored, status: 'verified', worktree: retryLegacy });
    loaded.config.github.enabled = false;
    const connected = deps.github;
    deps.github = new (class extends FakeGitHub {
      override async openPullRequest(): Promise<string> {
        throw new Error('Publishing-disabled migration must not contact GitHub');
      }
    })();
    expect(await publish(loaded, deps)).toEqual({ urls: [], errors: [], dryRun: true, verified: 1 });
    expect(existsSync(retryLegacy)).toBe(false);
    const localOnly = (await deps.store.listRefactors())[0]!;
    expect(localOnly.worktree).toBe(cached);
    expect(localOnly.status).toBe('verified');
    expect(read(localOnly.worktree, 'src/price.js')).toContain('items.reduce(');

    // Failed publication keeps the verified worktree and branch so the next cycle can retry.
    loaded.config.github.enabled = true;
    deps.github = new (class extends FakeGitHub {
      override async openPullRequest(): Promise<string> {
        throw new Error('GitHub unavailable');
      }
    })();
    const failedPublish = await publish(loaded, deps);
    expect(failedPublish.urls).toEqual([]);
    expect(failedPublish.errors).toEqual([`${refactored.id}: GitHub unavailable`]);
    expect(existsSync(localOnly.worktree)).toBe(true);
    expect(gitIn(loaded.source, 'branch', '--list', refactored.branch)).toContain(refactored.branch);

    // A lingering cached worktree on an open published PR is also cleaned up on the next cycle.
    deps.github = connected;
    await deps.store.saveRefactor({ ...localOnly, status: 'published', prUrl: pr.url });
    script('surveyor', [{ tool: 'finish', input: { summary: 'Nothing new.' } }]);
    await cycle(loaded, deps);
    expect(existsSync(localOnly.worktree)).toBe(false);
    expect(gitIn(loaded.source, 'branch', '--list', refactored.branch)).toBe('');
    expect((await deps.store.listRefactors())[0]?.status).toBe('published');

    github.setState(pr.url, 'merged');
    script('surveyor', [{ tool: 'finish', input: { summary: 'Nothing new.' } }]);
    await cycle(loaded, deps);
    expect((await deps.store.listOpportunities())[0]?.status).toBe('done');
    expect((await deps.store.listRefactors())[0]?.status).toBe('merged');
  });

  it('rejects a refactor that changes behaviour, because a check fails', async () => {
    const { loaded, deps } = await setUp();
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      { edit: { file: 'src/price.js', from: 'Math.round(sum * 100) / 100', to: 'Math.floor(sum * 100) / 100' } },
      { tool: 'finish', input: { summary: 'Simpler rounding.' } },
    ]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.reason).toBe('The check test failed.');
    expect(refactor.verdict?.checks[0]?.ok).toBe(false);
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'open', attempts: 1 });
  });

  it("rejects a source refactor that moves tested code out of the tests' reach", async () => {
    const { repo, deps } = await setUp(false);
    const file = join(repo, '.sloppatrol/sloppatrol.yml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}mutation: { sourceBugs: 10 }\n`);
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      {
        edit: {
          file: 'src/price.js',
          from: '  return Math.round(sum * 100) / 100;\n',
          to: '  if (items.length > 99) {\n    return Math.round(sum * 100) / 100;\n  }\n  return Math.round(100 * sum) / 100;\n',
        },
      },
      { tool: 'finish', input: { summary: 'Same rounding, written twice.' } },
    ]);

    const refactor = await refactorNow(await loadConfig(repo), deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.reason).toBe(
      'The tests catch a planted bug on main but not on this change, in `src/price.js`: the refactor moved code out of their reach.',
    );
    expect(refactor.proof?.behaviour.held?.find((b) => b.caughtBefore && !b.caughtAfter)?.find).toBe(
      '    return Math.round(sum * 100) / 100;',
    );
  });

  it('rejects a source refactor that edits a test, before any check runs', async () => {
    const { loaded, deps } = await setUp();
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      { edit: { file: 'src/price.js', from: 'Math.round(sum * 100) / 100', to: 'Math.floor(sum * 100) / 100' } },
      { edit: { file: 'test/price.test.js', from: '21.2);', to: '21.19);' } },
      { tool: 'finish', input: { summary: 'Rounding, and the test to match.' } },
    ]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.verdict?.guards).toEqual([
      { guard: 'one-side', file: 'test/price.test.js', detail: 'A source refactor may not change a test file.' },
    ]);
    expect(refactor.verdict?.checks).toEqual([]);
  });

  it('keeps nothing the reviewer rejects, and exhausts an opportunity after its last attempt', async () => {
    const { loaded, deps } = await setUp();
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', [{ tool: 'reject', input: { reasons: 'Not clearer than the loop.', rules: 'None apply.' } }]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor).toMatchObject({ status: 'rejected', reason: 'Not clearer than the loop.' });
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'exhausted', attempts: 2 });
    expect(gitIn(loaded.source, 'branch', '--list', 'sloppatrol/*')).toBe('');
  });

  it('does no work while the checks fail on the patrolled commit', async () => {
    const { repo, loaded, deps } = await setUp();
    writeFileSync(
      join(repo, 'test/price.test.js'),
      "import { test } from 'node:test';\ntest('red', () => { throw new Error('red'); });\n",
    );
    gitIn(repo, 'commit', '-q', '-am', 'break the tests');
    script('surveyor', [{ tool: 'finish', input: { summary: 'Should never run.' } }]);

    const result = await cycle(loaded, deps);

    expect(result.blocked).toMatch(/^The check test fails on [0-9a-f]{10}/);
    expect(await deps.store.listOpportunities()).toEqual([]);
    expect(await deps.store.listCycles()).toMatchObject([{ blocked: result.blocked, refactors: [], published: 0 }]);
  });

  it('ends the agent sessions that a stopped Sloppatrol left open', async () => {
    const { loaded, deps } = await setUp();
    const open = {
      sessionId: 's-open',
      role: 'refactorer',
      subject: 'refactor:r1',
      at: '2026-01-01T00:00:00.000Z',
    } as const;
    await deps.store.appendEvent({ ...open, kind: 'start', summary: 'refactorer started.' });
    script('surveyor', [{ tool: 'finish', input: { summary: 'Nothing new.' } }]);

    await surveyNow(loaded, deps);

    expect((await deps.store.events('s-open')).at(-1)).toMatchObject({
      kind: 'error',
      role: 'refactorer',
      subject: 'refactor:r1',
      summary: 'Interrupted: Sloppatrol stopped.',
    });
  });

  it('runs the checks on main once per commit, and again when the check commands change', async () => {
    const { repo, deps } = await setUp();
    const baseRuns = async () => (await deps.store.listCheckRuns()).filter((r) => r.purpose === 'base').length;
    await openBase(await loadConfig(repo), deps);
    await openBase(await loadConfig(repo), deps);
    expect(await baseRuns()).toBe(1);

    const file = join(repo, '.sloppatrol/sloppatrol.yml');
    writeFileSync(file, readFileSync(file, 'utf8').replace('run: node --test', 'run: node --test --test-reporter=dot'));
    await openBase(await loadConfig(repo), deps);
    expect(await baseRuns()).toBe(2);
  });

  it('checks another commit when a ref is given, before a branch merges', async () => {
    const { repo, deps } = await setUp();
    gitIn(repo, 'checkout', '-q', '-b', 'feature');
    writeFileSync(
      join(repo, 'test/price.test.js'),
      "import { test } from 'node:test';\ntest('red', () => { throw new Error('red'); });\n",
    );
    gitIn(repo, 'commit', '-q', '-am', 'break the tests on the branch');
    const sha = gitIn(repo, 'rev-parse', 'HEAD');
    gitIn(repo, 'checkout', '-q', 'main');

    expect((await checkNow(await loadConfig(repo), deps)).blocked).toBeUndefined();
    const base = await checkNow(await loadConfig(repo), deps, 'feature');

    expect(base.sha).toBe(sha);
    expect(base.blocked).toBe(
      `The check test fails on ${sha.slice(0, 10)}: without a green oracle no refactor can be verified.`,
    );
  });

  it('runs only the checks patrol.checks names, and the refactorer only maxCheckRuns times', async () => {
    const { repo, deps } = await setUp(false);
    const file = join(repo, '.sloppatrol/sloppatrol.yml');
    const yaml = readFileSync(file, 'utf8')
      .replace('checks:\n', 'checks:\n  - { name: slow, run: exit 1 }\n')
      .replace('patrol: { pull: main }', 'patrol: { pull: main, checks: [test] }');
    writeFileSync(file, yaml);
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'run_checks' },
      { tool: 'run_checks' },
      { tool: 'finish', input: { summary: 'total() now uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const refactor = await refactorNow(await loadConfig(repo), deps);

    expect(refactor.status).toBe('verified');
    const runs = await deps.store.listCheckRuns();
    expect(runs.map((r) => [r.purpose, r.results.map((c) => c.name)])).toEqual([
      ['base', ['test']],
      ['refactorer', ['test']],
      ['gate', ['test']],
      ...Array.from({ length: 4 }, () => ['mutation', ['test']]),
    ]);
    writeFileSync(file, yaml.replace('checks: [test]', 'checks: [fast]'));
    await expect(loadConfig(repo)).rejects.toThrow('patrol.checks.0: no check is named fast');
  });

  it('names the branch without the type prefix, and never attempts a verified opportunity again by hand', async () => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ title: 'refactor(price): compute the total with reduce' }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('verified');
    expect(refactor.branch).toMatch(/^sloppatrol\/simplify-compute-the-total-with-reduce-[0-9a-f]{4}$/);
    await expect(refactorNow(loaded, deps)).rejects.toThrow('No open opportunity');
  });

  it('dismisses an opportunity the config now forbids, before any attempt', async () => {
    const { repo, deps } = await setUp(false);
    const file = join(repo, '.sloppatrol/sloppatrol.yml');
    writeFileSync(file, `${readFileSync(file, 'utf8')}uncheckedTests: [test/**]\n`);
    const loaded = await loadConfig(repo);
    const pinned = opportunity({ kind: 'characterize', side: 'tests', files: ['test/price.test.js'] });
    await deps.store.saveOpportunity(pinned);

    await expect(refactorNow(loaded, deps, pinned.id)).rejects.toThrow(
      'is dismissed, not open: No check runs test/price.test.js (uncheckedTests).',
    );
    expect(await deps.store.listRefactors()).toEqual([]);
  });

  it.each([
    { scores: { simplicity: 3, clarity: 2 }, status: 'verified' },
    { scores: { simplicity: 2, clarity: 2 }, status: 'rejected' },
    { scores: { simplicity: 3, clarity: 1 }, status: 'rejected' },
  ])('requires one target gain and no collateral drop: $scores', async ({ scores, status }) => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ metrics: ['simplicity', 'clarity'] }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'reduce.' } },
    ]);
    script('assessor', [
      { assess: [{ contains: 'reduce(', score: 2, scores }, { score: 2 }] },
      { tool: 'finish', input: { summary: 'Scored.' } },
    ]);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status, refactor.reason).toBe(status);
    expect(refactor.proof?.improvement?.improved).toBe(status === 'verified');
  });

  it('rejects a change the blind assessor does not score better', async () => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'reduce.' } },
    ]);
    script('assessor', [{ assess: [{ score: 2 }] }, { tool: 'finish', input: { summary: 'Same.' } }]);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.reason).toBe('No target metric improved: simplicity 50 → 50.');
    expect(refactor.verdict?.review).toBeUndefined();
  });

  describe('a tests refactor', () => {
    const NEW_TEST = `
test('an empty cart totals zero', () => {
  assert.equal(total([]), 0);
});
`;
    const characterize = (mutation?: object) => [
      { edit: { file: 'test/price.test.js', from: "test('receipt lists", to: `${NEW_TEST}\ntest('receipt lists` } },
      ...(mutation ? [{ tool: 'set_mutation', input: mutation }] : []),
      { tool: 'finish', input: { summary: 'Pinned the empty cart.' } },
    ];
    const pin = () =>
      opportunity({ kind: 'characterize', side: 'tests', files: ['test/price.test.js'], metrics: ['tests'] });
    const moreTestsAreBetter = [
      { assess: [{ contains: 'empty cart', score: 3 }, { score: 2 }] },
      { tool: 'finish', input: { summary: 'Scored.' } },
    ];

    it('is kept when its tests catch a planted bug that the old tests miss', async () => {
      const { loaded, deps } = await setUp(false);
      await deps.store.saveOpportunity(pin());
      const emptyOnly = {
        file: 'src/price.js',
        find: 'return Math.round(sum * 100) / 100;',
        replace: 'return Math.round(sum * 100) / 100 || -1;',
        why: 'Only an empty cart totals 0, so only the empty cart test sees -1.',
      };
      script('refactorer', characterize(emptyOnly));
      script('assessor', moreTestsAreBetter);
      script('reviewer', approve);

      const refactor = await refactorNow(loaded, deps);

      expect(refactor.status, refactor.reason).toBe('verified');
      expect(refactor.proof?.behaviour.mutation).toMatchObject({
        caught: true,
        caughtBefore: false,
        file: 'src/price.js',
      });
      const mutations = (await deps.store.listCheckRuns()).filter((r) => r.purpose === 'mutation');
      expect(mutations.map((r) => [r.branch === 'main' ? 'main' : 'change', r.status])).toEqual([
        ['change', 'failed'],
        ['main', 'passed'],
      ]);
      expect(gitIn(refactor.worktree, 'status', '--porcelain')).toBe('');
      expect(gitIn(join(deps.store.root, 'checkouts', refactor.baseSha.slice(0, 12)), 'status', '--porcelain')).toBe(
        '',
      );

      // A source refactor of the covered file waits until the new tests land on main.
      await deps.store.saveOpportunity(opportunity());
      await expect(refactorNow(loaded, deps)).rejects.toThrow('No open opportunity');
    });

    it('is rejected when the old tests already catch its planted bug', async () => {
      const { loaded, deps } = await setUp(false);
      await deps.store.saveOpportunity(pin());
      script(
        'refactorer',
        characterize({
          file: 'src/price.js',
          find: 'let sum = 0;',
          replace: 'let sum = 1;',
          why: 'Every total is off by one.',
        }),
      );
      script('assessor', moreTestsAreBetter);

      const refactor = await refactorNow(loaded, deps);

      expect(refactor.reason).toBe(
        'The old tests already catch the planted bug: the new tests add no proven coverage.',
      );
    });

    it('is rejected when the planted bug survives, or when it plants none', async () => {
      const { loaded, deps } = await setUp(false);
      await deps.store.saveOpportunity(pin());
      script(
        'refactorer',
        characterize({ file: 'src/price.js', find: 'items.map(', replace: '[...items].map(', why: 'A copy.' }),
      );
      script('assessor', moreTestsAreBetter);
      const missed = await refactorNow(loaded, deps);
      expect(missed.reason).toBe('The tests did not catch the planted bug: they cannot fail where it matters.');

      script('refactorer', characterize());
      const none = await refactorNow(loaded, deps);
      expect(none.reason).toBe('No mutation: nothing shows the new tests can fail.');
    });
  });

  it('scores more of the repo each run, and weighs the scores by lines', async () => {
    const { loaded, deps } = await setUp(false);
    script('assessor', [
      { assess: [{ contains: 'export function total', score: 1 }, { score: 4 }] },
      { tool: 'finish', input: { summary: 'Scored.' } },
    ]);

    const first = await scoreNow(loaded, deps, 1);
    const second = await scoreNow(loaded, deps, 1);

    expect(first.coverage).toMatchObject({ files: 1, totalFiles: 2 });
    expect(second.coverage).toMatchObject({ files: 2, totalFiles: 2 });
    expect(second.coverage.lines).toBe(second.coverage.totalLines);
    // src/price.js (13 lines) scores 1 and test/price.test.js (14 lines) scores 4: (13 + 56) / 27.
    expect(second.means.clarity).toBe(2.56);
  });

  it('runs the configured cleanup before the gate, so residue an edit leaves does not fail a check', async () => {
    const { repo, deps } = await setUp();
    writeFileSync(
      join(repo, 'lint.js'),
      "import { readFileSync } from 'node:fs';\nconst text = readFileSync('src/price.js', 'utf8');\nif (text.includes('LEFTOVER')) {\n  console.error('LEFTOVER import left behind.');\n  process.exit(1);\n}\n",
    );
    writeFileSync(
      join(repo, 'tidy.js'),
      "import { readFileSync, writeFileSync } from 'node:fs';\nconst text = readFileSync('src/price.js', 'utf8');\nwriteFileSync('src/price.js', text.replace(/^.*LEFTOVER.*\\n/gm, ''));\n",
    );
    const config = `project: { name: shop }
checks:
  - name: lint
    run: node lint.js
  - name: test
    run: node --test
    tests: true
cleanup:
  - node tidy.js
agents:
  surveyor: { use: ${agentCommand('surveyor')}, timeoutMinutes: 2 }
  refactorer: { use: ${agentCommand('refactorer')}, timeoutMinutes: 2 }
  assessor: { use: ${agentCommand('assessor')}, timeoutMinutes: 2 }
  reviewer: { use: ${agentCommand('reviewer')}, timeoutMinutes: 2 }
github: { enabled: true }
patrol: { pull: main }
`;
    writeFileSync(join(repo, '.sloppatrol/sloppatrol.yml'), config);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'lint and tidy');
    const loaded = await loadConfig(repo);
    await deps.store.saveOpportunity(opportunity());
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: `${REDUCE}  // LEFTOVER\n` } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('verified');
    expect(refactor.verdict?.checks.map((c) => [c.name, c.ok])).toEqual([
      ['lint', true],
      ['test', true],
    ]);
    expect(gitIn(refactor.worktree ?? loaded.source, 'log', '--oneline', '-1')).toContain('reduce');
  });

  it('finishes a change whose session ran out of time in a completion pass, then gates it', async () => {
    const { repo, deps } = await setUp();
    writeFileSync(
      join(repo, 'lint.js'),
      "import { readFileSync } from 'node:fs';\nconst text = readFileSync('src/price.js', 'utf8');\nif (text.includes('unused')) {\n  console.error('unused binding left behind.');\n  process.exit(1);\n}\n",
    );
    const config = `project: { name: shop }
checks:
  - name: lint
    run: node lint.js
  - name: test
    run: node --test
    tests: true
agents:
  surveyor: { use: ${agentCommand('surveyor')}, timeoutMinutes: 2 }
  refactorer: { use: ${agentCommand('refactorer')}, timeoutMinutes: 0.05, cleanupTimeoutMinutes: 2, cleanupMaxSteps: 10 }
  assessor: { use: ${agentCommand('assessor')}, timeoutMinutes: 2 }
  reviewer: { use: ${agentCommand('reviewer')}, timeoutMinutes: 2 }
github: { enabled: true }
patrol: { pull: main }
`;
    writeFileSync(join(repo, '.sloppatrol/sloppatrol.yml'), config);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'lint');
    const loaded = await loadConfig(repo);
    await deps.store.saveOpportunity(opportunity());
    // Session one makes a half-finished change and hangs until its timeout.
    // Session two, the completion pass, reads the steps that are left.
    scriptQueue('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: `${REDUCE}  const unused = 0;\n` } },
      { hang: 30_000 },
      { edit: { file: 'src/price.js', from: '  const unused = 0;\n', to: '' } },
      { tool: 'run_checks' },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.timedOut).toBe(true);
    expect(refactor.status).toBe('verified');
    expect(read(refactor.worktree!, 'src/price.js')).toContain('items.reduce(');
  });

  it('gives an assessor session no more files than its step budget can score', async () => {
    const { repo, loaded, deps } = await setUp(false);
    for (const name of ['tax', 'fee', 'tip'])
      writeFileSync(join(repo, `src/${name}.js`), `export const ${name} = 1;\n`);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'add small files');
    // Five small files fit one batch of lines, but not one session of 7 tool calls.
    writeFileSync(
      join(loaded.dir, 'sloppatrol.yml'),
      read(repo, '.sloppatrol/sloppatrol.yml').replace(
        /(assessor: \{.*), timeoutMinutes: 2 \}/,
        '$1, timeoutMinutes: 2, maxSteps: 7 }',
      ),
    );
    script('assessor', [{ assess: [{ score: 3 }] }, { tool: 'finish', input: { summary: 'Scored.' } }]);

    const scorecard = await scoreNow(await loadConfig(repo), deps);

    expect(scorecard.coverage).toMatchObject({ files: 5, totalFiles: 5 });
  });

  it('scores every file by default, also while the checks fail on main', async () => {
    const { repo, loaded, deps } = await setUp(false);
    writeFileSync(join(repo, 'src/tax.js'), 'export const tax = (amount) => amount * 0.2;\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'add a file');
    writeFileSync(
      join(loaded.dir, 'sloppatrol.yml'),
      read(repo, '.sloppatrol/sloppatrol.yml').replace('node --test', 'exit 1'),
    );
    script('assessor', [{ assess: [{ score: 3 }] }, { tool: 'finish', input: { summary: 'Scored.' } }]);

    const scorecard = await scoreNow(await loadConfig(repo), deps);

    expect(scorecard.coverage).toMatchObject({ files: 3, totalFiles: 3 });
    expect(await deps.store.listCheckRuns()).toEqual([]);
  });

  it('lets a split refactor delete the old tracked file so the size guard counts moved lines', async () => {
    const { repo, deps } = await setUp(false);
    const partA = [
      ...Array.from({ length: 28 }, (_, i) => `const formatPad${i} = ${i};`),
      'export function formatItemLine(item) {',
      "  return `${item.name} x${item.qty}` + (formatPad0 === 0 ? '' : '');",
      '}',
      '',
    ].join('\n');
    const partB = [
      ...Array.from({ length: 28 }, (_, i) => `const lineWeight${i} = ${i};`),
      'export function lineSubtotal(item) {',
      '  return item.price * item.qty + lineWeight0;',
      '}',
      '',
    ].join('\n');
    writeFileSync(join(repo, 'src/catalog.js'), `${partA}\n${partB}`);
    writeFileSync(
      join(repo, 'src/price.js'),
      `import { formatItemLine, lineSubtotal } from './catalog.js';

export function total(items) {
  let sum = 0;
  for (const item of items) {
    sum = sum + lineSubtotal(item);
  }
  return Math.round(sum * 100) / 100;
}

export function receipt(items) {
  const lines = items.map((item) => formatItemLine(item));
  return lines.join('\\n') + '\\nTotal: ' + total(items);
}
`,
    );
    const cfgPath = join(repo, '.sloppatrol/sloppatrol.yml');
    writeFileSync(cfgPath, `${readFileSync(cfgPath, 'utf8')}guards: { maxLines: 20 }\n`);
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'add catalog module');

    const loaded = await loadConfig(repo);
    await deps.store.saveOpportunity(
      opportunity({
        kind: 'split-module',
        title: 'Split catalog into formatting and pricing modules',
        files: ['src/catalog.js'],
        metrics: ['modularity'],
      }),
    );
    script('refactorer', [
      { tool: 'write_file', input: { path: 'src/catalog-format.js', content: partA } },
      { tool: 'write_file', input: { path: 'src/catalog-discount.js', content: partB } },
      {
        edit: {
          file: 'src/price.js',
          from: "import { formatItemLine, lineSubtotal } from './catalog.js';",
          to: "import { formatItemLine } from './catalog-format.js';\nimport { lineSubtotal } from './catalog-discount.js';",
        },
      },
      { tool: 'check_guards' },
      { tool: 'delete_file', input: { path: 'src/catalog.js' } },
      { tool: 'check_guards' },
      { tool: 'run_checks' },
      { tool: 'finish', input: { summary: 'Split catalog.js into catalog-format.js and catalog-discount.js.' } },
    ]);
    script('assessor', [
      { assess: [{ contains: './catalog-format.js', score: 3 }, { score: 2 }] },
      { tool: 'finish', input: { summary: 'Scored.' } },
    ]);
    script('reviewer', approve);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status, refactor.reason).toBe('verified');
    expect(refactor.verdict?.guards).toEqual([]);
    expect((refactor.diffStat?.added ?? 0) + (refactor.diffStat?.removed ?? 0)).toBeGreaterThan(20);
    expect(existsSync(join(refactor.worktree!, 'src/catalog.js'))).toBe(false);
    expect(gitIn(refactor.worktree!, 'ls-files', 'src/catalog.js')).toBe('');
    expect(gitIn(refactor.worktree!, 'show', 'HEAD:src/catalog-format.js')).toBe(partA.trim());
    expect(gitIn(refactor.worktree!, 'show', 'HEAD:src/catalog-discount.js')).toBe(partB.trim());

    const allEvents = (await Promise.all((await deps.store.sessions()).map((id) => deps.store.events(id)))).flat();
    const guardOutputs = allEvents
      .filter((e) => e.role === 'refactorer' && e.kind === 'tool-result' && e.tool === 'check_guards')
      .map((e) => e.output ?? '');
    expect(guardOutputs[0]).toContain('the limit is 20.');
    expect(guardOutputs[1]).toContain('No finding.');
  });

  it('gives the refactorer guard budgets and prior attempt rejections on retry', async () => {
    const { repo, loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity());
    // Attempt 1 breaks a test (caught by run_checks) AND adds a lint suppression and comment (caught by guards).
    script('refactorer', [
      {
        edit: {
          file: 'src/price.js',
          from: LOOP,
          to: '  // eslint-disable-next-line\n  // extra narration\n  const sum = 0;\n',
        },
      },
      { tool: 'run_checks' },
      { tool: 'finish', input: { summary: 'Attempt 1 with suppression, comment, and failing test.' } },
    ]);

    const first = await refactorNow(loaded, deps);
    expect(first.status).toBe('rejected');
    expect(first.verdict?.guards.length).toBeGreaterThanOrEqual(2);

    // Attempt 2 inspects get_opportunity and then makes a clean edit.
    const briefFile = join(repo, '.sloppatrol/runs/retry-brief.txt');
    script('refactorer', [
      { tool: 'get_opportunity', saveTo: briefFile },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'Attempt 2 without suppression or comments.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const second = await refactorNow(loaded, deps);
    expect(second.status).toBe('verified');

    const brief = readFileSync(briefFile, 'utf8');
    expect(brief).toContain('## Guard limits');
    expect(brief).toContain('Zero net added comment lines');
    expect(brief).toContain('## Previous attempts failed');
    expect(brief).toContain('Adds a lint suppression.');
    expect(brief).toContain('comment line(s) on balance');
    expect(brief).toContain('Failed checks:');
    expect(brief).toContain('`test`');
  });

  it('falls back to a second distinct opportunity in a cycle when the first attempt is rejected early', async () => {
    const { repo, loaded, deps, github } = await setUp();
    writeFileSync(
      join(repo, 'src/tax.js'),
      'export function tax(amount) {\n  let rate = 0.2;\n  return Math.round(amount * rate * 100) / 100;\n}\n',
    );
    writeFileSync(
      join(repo, 'test/tax.test.js'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { tax } from '../src/tax.js';\ntest('tax is 20%', () => { assert.equal(tax(10), 2); });\n",
    );
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'add tax');

    const taxOpp = opportunity({
      id: '20260101T000001-tax1',
      fingerprint: fingerprintOf('simplify', ['src/tax.js']),
      title: 'Inline tax rate constant',
      files: ['src/tax.js'],
      strength: 'strong',
    });
    const priceOpp = opportunity({
      id: '20260101T000002-prc2',
      fingerprint: fingerprintOf('simplify', ['src/price.js']),
      title: 'Compute the total with reduce',
      files: ['src/price.js'],
      strength: 'strong',
    });
    await deps.store.saveOpportunity(taxOpp);
    await deps.store.saveOpportunity(priceOpp);
    // Prevent surveyor from adding extra opportunities.
    await deps.store.savePatrolState({
      ...(await deps.store.patrolState()),
      surveyedSha: gitIn(repo, 'rev-parse', 'HEAD'),
    });

    // Session 1 (smaller tax.js) adds a suppression and is rejected.
    // Session 2 (fallback to price.js) succeeds cleanly.
    scriptQueue('refactorer', [
      {
        edit: {
          file: 'src/tax.js',
          from: '  let rate = 0.2;\n',
          to: '  // eslint-disable-next-line\n  const rate = 0.2;\n',
        },
      },
      { tool: 'finish', input: { summary: 'Rejected attempt on tax.' } },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const result = await cycle(loaded, deps);

    expect(result.refactors.map((r) => [r.opportunityId, r.status])).toEqual([
      [taxOpp.id, 'rejected'],
      [priceOpp.id, 'verified'],
    ]);
    expect(result.published).toEqual(['https://github.com/fake/repo/pull/1']);
    expect(github.pullRequests).toHaveLength(1);
    expect(github.pullRequests[0]?.title).toBe('refactor: Compute the total with reduce');
  });

  it('does not run a fallback attempt when maxFallbacksPerCycle is 0', async () => {
    const { repo, deps } = await setUp();
    writeFileSync(
      join(repo, 'src/tax.js'),
      'export function tax(amount) {\n  let rate = 0.2;\n  return Math.round(amount * rate * 100) / 100;\n}\n',
    );
    writeFileSync(
      join(repo, 'test/tax.test.js'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { tax } from '../src/tax.js';\ntest('tax is 20%', () => { assert.equal(tax(10), 2); });\n",
    );
    writeFileSync(
      join(repo, '.sloppatrol/sloppatrol.yml'),
      read(repo, '.sloppatrol/sloppatrol.yml').replace(
        /(refactorer: \{.*), timeoutMinutes: 2 \}/,
        '$1, timeoutMinutes: 2, maxFallbacksPerCycle: 0 }',
      ),
    );
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'disable fallback');

    const taxOpp = opportunity({
      id: '20260101T000001-tax1',
      fingerprint: fingerprintOf('simplify', ['src/tax.js']),
      title: 'Inline tax rate constant',
      files: ['src/tax.js'],
      strength: 'strong',
    });
    const priceOpp = opportunity({
      id: '20260101T000002-prc2',
      fingerprint: fingerprintOf('simplify', ['src/price.js']),
      title: 'Compute the total with reduce',
      files: ['src/price.js'],
      strength: 'strong',
    });
    await deps.store.saveOpportunity(taxOpp);
    await deps.store.saveOpportunity(priceOpp);
    await deps.store.savePatrolState({
      ...(await deps.store.patrolState()),
      surveyedSha: gitIn(repo, 'rev-parse', 'HEAD'),
    });

    script('refactorer', [
      {
        edit: {
          file: 'src/tax.js',
          from: '  let rate = 0.2;\n',
          to: '  // eslint-disable-next-line\n  const rate = 0.2;\n',
        },
      },
      { tool: 'finish', input: { summary: 'Rejected attempt on tax.' } },
    ]);

    const result = await cycle(await loadConfig(repo), deps);

    expect(result.refactors.map((r) => [r.opportunityId, r.status])).toEqual([[taxOpp.id, 'rejected']]);
    expect(result.published).toEqual([]);
  });

  it('keeps files reserved by a verified refactor when selecting a fallback in the same cycle', async () => {
    const { repo, loaded, deps, github } = await setUp();
    writeFileSync(
      join(repo, 'src/tax.js'),
      'export function tax(amount) {\n  let rate = 0.2;\n  return Math.round(amount * rate * 100) / 100;\n}\n',
    );
    writeFileSync(
      join(repo, 'test/tax.test.js'),
      "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { tax } from '../src/tax.js';\ntest('tax is 20%', () => { assert.equal(tax(10), 2); });\n",
    );
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'add tax');

    loaded.config.metrics.enabled = false;
    loaded.config.mutation.sourceBugs = 0;
    loaded.config.agents.surveyor.enabled = false;
    loaded.config.agents.reviewer.enabled = false;
    loaded.config.agents.refactorer.maxPerCycle = 2;
    loaded.config.agents.refactorer.maxFallbacksPerCycle = 1;
    loaded.config.agents.refactorer.maxAttempts = 4;

    const firstOpp = opportunity({
      id: '20260101T000001-prc1',
      fingerprint: fingerprintOf('simplify', ['src/price.js']),
      title: 'Compute the total with reduce',
      files: ['src/price.js'],
      attempts: 0,
    });
    const secondOpp = opportunity({
      id: '20260101T000002-tax2',
      fingerprint: fingerprintOf('simplify', ['src/tax.js']),
      title: 'Inline tax rate constant',
      files: ['src/tax.js'],
      attempts: 1,
    });
    const overlappingFallback = opportunity({
      id: '20260101T000003-prc3',
      kind: 'dedupe',
      fingerprint: fingerprintOf('dedupe', ['src/price.js']),
      title: 'Dedupe price helper',
      files: ['src/price.js'],
      attempts: 2,
    });
    await deps.store.saveOpportunity(firstOpp);
    await deps.store.saveOpportunity(secondOpp);
    await deps.store.saveOpportunity(overlappingFallback);

    scriptQueue('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
      {
        edit: {
          file: 'src/tax.js',
          from: '  let rate = 0.2;\n',
          to: '  // eslint-disable-next-line\n  const rate = 0.2;\n',
        },
      },
      { tool: 'finish', input: { summary: 'Rejected tax change.' } },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'Overlapping price change.' } },
    ]);

    const result = await cycle(loaded, deps);

    expect(result.refactors.map((r) => [r.opportunityId, r.status])).toEqual([
      [firstOpp.id, 'verified'],
      [secondOpp.id, 'rejected'],
    ]);
    expect(github.pullRequests).toHaveLength(1);
  });

  it('marks an assessor auth error as failed and keeps opportunity attempts unchanged', async () => {
    const { repo, loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', [{ error: 'Failed to authenticate. API Error: 401 token expired' }]);
    script('reviewer', approve);

    const first = await refactorNow(loaded, deps);

    expect(first.status).toBe('failed');
    expect(first.reason).toContain('Assessor failed:');
    expect(first.reason).toContain('401 token expired');
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'open', attempts: 1 });
    expect(gitIn(loaded.source, 'branch', '--list', 'sloppatrol/*')).toBe('');

    // A later retry does not treat the assessor auth error as a rejected approach.
    const briefFile = join(repo, '.sloppatrol/runs/after-auth-error-brief.txt');
    script('refactorer', [
      { tool: 'get_opportunity', saveTo: briefFile },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const second = await refactorNow(loaded, deps);

    expect(second.status).toBe('verified');
    expect(readFileSync(briefFile, 'utf8')).not.toContain('401 token expired');
  });

  it('marks a reviewer auth error as failed and keeps opportunity attempts unchanged', async () => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', [{ error: 'Failed to authenticate. API Error: 401 token expired' }]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('failed');
    expect(refactor.reason).toContain('Reviewer failed:');
    expect(refactor.reason).toContain('401 token expired');
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'open', attempts: 1 });
    expect(gitIn(loaded.source, 'branch', '--list', 'sloppatrol/*')).toBe('');
  });

  it('still rejects and counts an attempt when the assessor finishes without scoring', async () => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', [{ tool: 'finish', input: { summary: 'Nothing scored.' } }]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.reason).toBe('The assessor did not score 2 unit(s).');
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'exhausted', attempts: 2 });
  });

  it('rejects and counts an attempt when the assessor exits without finish or hits a non-auth API error', async () => {
    const { loaded, deps } = await setUp(false);
    const noFinishOpp = opportunity({ id: '20260101T000001-nofin', attempts: 1 });
    await deps.store.saveOpportunity(noFinishOpp);
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', []);

    const noFinish = await refactorNow(loaded, deps, noFinishOpp.id);

    expect(noFinish.status).toBe('rejected');
    expect(noFinish.reason).toBe('The assessor did not score 2 unit(s).');
    expect((await deps.store.getOpportunity(noFinishOpp.id))!).toMatchObject({ status: 'exhausted', attempts: 2 });

    const promptTooLongOpp = opportunity({
      id: '20260101T000002-long',
      fingerprint: fingerprintOf('dedupe', ['src/price.js']),
      kind: 'dedupe',
      attempts: 1,
    });
    await deps.store.saveOpportunity(promptTooLongOpp);
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', [{ error: 'API Error: 400 prompt is too long: 210401 tokens > 200000 maximum' }]);

    const promptTooLong = await refactorNow(loaded, deps, promptTooLongOpp.id);

    expect(promptTooLong.status).toBe('rejected');
    expect(promptTooLong.reason).toBe('The assessor did not score 2 unit(s).');
    expect((await deps.store.getOpportunity(promptTooLongOpp.id))!).toMatchObject({
      status: 'exhausted',
      attempts: 2,
    });
  });

  it('rejects and counts an attempt when the reviewer hits a non-auth API error', async () => {
    const { loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', [{ error: 'API Error: 400 prompt is too long: 210401 tokens > 200000 maximum' }]);

    const refactor = await refactorNow(loaded, deps);

    expect(refactor.status).toBe('rejected');
    expect(refactor.reason).toContain('400 prompt is too long');
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'exhausted', attempts: 2 });
  });

  it('marks a refactorer auth error as failed and keeps opportunity attempts unchanged', async () => {
    const { repo, loaded, deps } = await setUp(false);
    await deps.store.saveOpportunity(opportunity({ attempts: 1 }));
    script('refactorer', [{ error: 'Failed to authenticate. API Error: 401 this sandbox token is no longer valid' }]);

    const first = await refactorNow(loaded, deps);

    expect(first.status).toBe('failed');
    expect(first.reason).toContain('401 this sandbox token is no longer valid');
    expect((await deps.store.listOpportunities())[0]).toMatchObject({ status: 'open', attempts: 1 });
    expect(gitIn(loaded.source, 'branch', '--list', 'sloppatrol/*')).toBe('');

    const briefFile = join(repo, '.sloppatrol/runs/after-refactorer-auth-error-brief.txt');
    script('refactorer', [
      { tool: 'get_opportunity', saveTo: briefFile },
      { edit: { file: 'src/price.js', from: LOOP, to: REDUCE } },
      { tool: 'finish', input: { summary: 'total() uses reduce.' } },
    ]);
    script('assessor', reduceIsBetter);
    script('reviewer', approve);

    const second = await refactorNow(loaded, deps);

    expect(second.status).toBe('verified');
    expect(readFileSync(briefFile, 'utf8')).not.toContain('401 this sandbox token is no longer valid');
  });

  it('counts an attempt when a refactor fails during the refactorer session or attempt work', async () => {
    const { loaded, deps } = await setUp(false);
    const firstOpp = opportunity({ id: '20260101T000001-err1', attempts: 1 });
    await deps.store.saveOpportunity(firstOpp);
    // Refactorer exits without calling finish, producing status: 'failed'.
    script('refactorer', [{ edit: { file: 'src/price.js', from: LOOP, to: REDUCE } }]);

    const failedSession = await refactorNow(loaded, deps, firstOpp.id);

    expect(failedSession.status).toBe('failed');
    expect((await deps.store.getOpportunity(firstOpp.id))!).toMatchObject({ status: 'exhausted', attempts: 2 });

    // A thrown error inside attempt() (catch path) also produces status: 'failed' and counts the attempt.
    const secondOpp = opportunity({
      id: '20260101T000002-err2',
      fingerprint: fingerprintOf('dedupe', ['src/price.js']),
      kind: 'dedupe',
      attempts: 1,
    });
    await deps.store.saveOpportunity(secondOpp);
    loaded.config.prepare = ['test -z "$(git branch --show-current)"'];

    const failedPrepare = await refactorNow(loaded, deps, secondOpp.id);

    expect(failedPrepare.status).toBe('failed');
    expect(failedPrepare.reason).toContain('prepare failed:');
    expect((await deps.store.getOpportunity(secondOpp.id))!).toMatchObject({ status: 'exhausted', attempts: 2 });
  });
});
