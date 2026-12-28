import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../config/index.js';
import { fingerprintOf, type Opportunity, type Side } from '../../domain/index.js';
import { Store } from '../../store/index.js';
import { type RoleContext, refactor } from '../index.js';

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

function opportunity(side: Side): Opportunity {
  const now = new Date().toISOString();
  const kind = side === 'source' ? 'split-module' : 'characterize';
  const files = side === 'source' ? ['src/old.js'] : ['test/old.test.js'];
  return {
    id: '20260101T000000-del1',
    fingerprint: fingerprintOf(kind, files),
    kind,
    side,
    title: 'Split old module',
    files,
    problem: 'p',
    change: 'c',
    benefits: 'b',
    metrics: ['modularity'],
    strength: 'strong',
    status: 'open',
    attempts: 0,
    foundAt: 'x',
    createdAt: now,
    updatedAt: now,
  };
}

describe('refactorer delete_file tool', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function setUp(files: Record<string, string>, extraConfig = '') {
    const repo = mkdtempSync(join(tmpdir(), 'sloppatrol-delete-'));
    const outside = mkdtempSync(join(tmpdir(), 'sloppatrol-outside-'));
    dirs.push(repo, outside);
    const write = (root: string, path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    write(repo, '.gitignore', '.sloppatrol/runs/\n');
    write(repo, 'package.json', '{ "name": "shop", "type": "module" }\n');
    write(repo, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    write(repo, 'tsconfig.json', '{}\n');
    write(repo, '.github/workflows/ci.yml', 'name: ci\n');
    write(
      repo,
      '.sloppatrol/sloppatrol.yml',
      `project: { name: shop }
agent: { runtime: cli, command: "true" }
checks:
  - name: test
    run: "true"
    tests: true
${extraConfig}`,
    );
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    write(outside, 'secret.txt', 'do not delete\n');
    gitIn(repo, 'init', '-q', '-b', 'main');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-q', '-m', 'base');
    const baseSha = gitIn(repo, 'rev-parse', 'HEAD');
    const loaded = await loadConfig(repo);
    const store = new Store(loaded.dir);
    return { repo, outside, baseSha, loaded, store };
  }

  async function runWithCalls(
    setup: Awaited<ReturnType<typeof setUp>>,
    side: Side,
    paths: string[],
  ): Promise<{ system: string; results: { path: string; text: string; isError?: boolean }[] }> {
    let capturedSystem = '';
    const results: { path: string; text: string; isError?: boolean }[] = [];
    const ctx: RoleContext = {
      loaded: setup.loaded,
      store: setup.store,
      runtimeFor: () => ({
        label: 'fake',
        async run(task) {
          capturedSystem = task.system;
          const del = task.tools.find((t) => t.name === 'delete_file');
          if (!del) throw new Error('delete_file tool missing');
          for (const path of paths) {
            const res = await del.run({ path });
            results.push({ path, text: res.text, isError: res.isError });
          }
          return { stop: 'done', steps: paths.length, costUsd: 0, summary: 'done', finished: true };
        },
      }),
      playbook: '',
      rules: async () => ({ sources: [], text: '' }),
      log: () => {},
    };
    await refactor(ctx, {
      opportunity: opportunity(side),
      worktree: setup.repo,
      baseSha: setup.baseSha,
      refactorId: 'ref-1',
      branch: 'sloppatrol/test',
    });
    return { system: capturedSystem, results };
  }

  it('deletes a tracked source file and instructs the refactorer to use delete_file', async () => {
    const setup = await setUp({ 'src/old.js': 'export const old = 1;\n', 'test/old.test.js': 'export {};\n' });
    const { system, results } = await runWithCalls(setup, 'source', ['src/old.js']);

    expect(system).toContain('delete_file');
    expect(results).toEqual([{ path: 'src/old.js', text: 'Deleted src/old.js.', isError: undefined }]);
    expect(existsSync(join(setup.repo, 'src/old.js'))).toBe(false);
    expect(gitIn(setup.repo, 'ls-files', 'src/old.js')).toBe('');
  });

  it('restores a deleted file to an empty diff with the completion prompt command', async () => {
    const setup = await setUp({ 'src/old.js': 'export const old = 1;\n', 'test/old.test.js': 'export {};\n' });
    let completionPrompt = '';
    let diffAfterRestore = '';
    let pass = 0;
    const ctx: RoleContext = {
      loaded: setup.loaded,
      store: setup.store,
      runtimeFor: () => ({
        label: 'fake',
        async run(task) {
          pass++;
          const del = task.tools.find((t) => t.name === 'delete_file');
          const diff = task.tools.find((t) => t.name === 'git_diff');
          if (!del || !diff) throw new Error('refactorer tools missing');
          if (pass === 1) {
            const res = await del.run({ path: 'src/old.js' });
            expect(res.isError).toBeUndefined();
            await diff.run({});
            return { stop: 'timeout', steps: 2, costUsd: 0, summary: 'timed out', finished: false };
          }
          completionPrompt = task.prompt;
          const command = /`(git restore [^`]+)`/.exec(completionPrompt)?.[1];
          if (!command) throw new Error('restore command missing from completion prompt');
          const [, ...args] = command.split(' ');
          gitIn(setup.repo, ...args);
          diffAfterRestore = (await diff.run({})).text;
          return { stop: 'done', steps: 1, costUsd: 0, summary: 'reverted', finished: true };
        },
      }),
      playbook: '',
      rules: async () => ({ sources: [], text: '' }),
      log: () => {},
    };

    await refactor(ctx, {
      opportunity: opportunity('source'),
      worktree: setup.repo,
      baseSha: setup.baseSha,
      refactorId: 'ref-restore',
      branch: 'sloppatrol/test-restore',
    });

    expect(completionPrompt).toContain('`git restore --source=HEAD --staged --worktree .`');
    expect(completionPrompt).toContain('remove any new files you added');
    expect(existsSync(join(setup.repo, 'src/old.js'))).toBe(true);
    expect(readFileSync(join(setup.repo, 'src/old.js'), 'utf8')).toBe('export const old = 1;\n');
    expect(diffAfterRestore).toBe('No change yet.');
    expect(gitIn(setup.repo, 'status', '--porcelain')).toBe('');
  });

  it('obeys the one-side and uncheckedTests rules for both source and tests refactors', async () => {
    const setup = await setUp(
      {
        'src/old.js': 'export const old = 1;\n',
        'test/old.test.js': 'export {};\n',
        'test/unchecked.test.js': 'export {};\n',
      },
      'uncheckedTests: [test/unchecked.test.js]\n',
    );

    const sourceRun = await runWithCalls(setup, 'source', ['test/old.test.js']);
    expect(sourceRun.results[0]).toMatchObject({
      isError: true,
      text: expect.stringContaining('source refactor may not change a test file'),
    });
    expect(existsSync(join(setup.repo, 'test/old.test.js'))).toBe(true);

    const testsRun = await runWithCalls(setup, 'tests', ['src/old.js', 'test/unchecked.test.js', 'test/old.test.js']);
    expect(testsRun.results[0]).toMatchObject({
      isError: true,
      text: expect.stringContaining('tests refactor may not change a source file'),
    });
    expect(testsRun.results[1]).toMatchObject({
      isError: true,
      text: expect.stringContaining('No check runs this test file'),
    });
    expect(testsRun.results[2]).toEqual({
      path: 'test/old.test.js',
      text: 'Deleted test/old.test.js.',
      isError: undefined,
    });
    expect(existsSync(join(setup.repo, 'src/old.js'))).toBe(true);
    expect(existsSync(join(setup.repo, 'test/unchecked.test.js'))).toBe(true);
    expect(existsSync(join(setup.repo, 'test/old.test.js'))).toBe(false);
  });

  it('refuses manifests, lockfiles, tool configs, CI files, ignored paths, untracked files and directories', async () => {
    const setup = await setUp(
      { 'src/old.js': 'export const old = 1;\n', 'generated/api.js': 'export const g = 1;\n' },
      'ignore: [generated/**]\n',
    );
    writeFileSync(join(setup.repo, 'src/untracked.js'), 'export const u = 1;\n');

    const refused = [
      'package.json',
      'pnpm-lock.yaml',
      'tsconfig.json',
      '.github/workflows/ci.yml',
      'generated/api.js',
      'src/untracked.js',
      'src/missing.js',
      'src',
      'src/',
      '.git/HEAD',
    ];
    const { results } = await runWithCalls(setup, 'source', refused);

    for (const result of results) {
      expect(result.isError, `${result.path}: ${result.text}`).toBe(true);
    }
    expect(existsSync(join(setup.repo, 'package.json'))).toBe(true);
    expect(existsSync(join(setup.repo, 'pnpm-lock.yaml'))).toBe(true);
    expect(existsSync(join(setup.repo, 'tsconfig.json'))).toBe(true);
    expect(existsSync(join(setup.repo, '.github/workflows/ci.yml'))).toBe(true);
    expect(existsSync(join(setup.repo, 'generated/api.js'))).toBe(true);
    expect(existsSync(join(setup.repo, 'src/untracked.js'))).toBe(true);
  });

  it('refuses paths outside the worktree directly and through symlinks', async () => {
    const setup = await setUp({ 'src/old.js': 'export const old = 1;\n', 'test/old.test.js': 'export {};\n' });
    const outsideFile = join(setup.outside, 'secret.txt');
    // Symlinked directory pointing outside the worktree.
    symlinkSync(setup.outside, join(setup.repo, 'src/escape-dir'));
    // Tracked symlinks pointing outside the worktree, to a frozen file, to a test file, and dangling.
    symlinkSync(outsideFile, join(setup.repo, 'src/outside-link.js'));
    symlinkSync('../package.json', join(setup.repo, 'src/pkg-link.js'));
    symlinkSync('../test/old.test.js', join(setup.repo, 'src/test-link.js'));
    symlinkSync(join(setup.outside, 'does-not-exist.txt'), join(setup.repo, 'src/broken-link.js'));
    gitIn(setup.repo, 'add', 'src/outside-link.js', 'src/pkg-link.js', 'src/test-link.js', 'src/broken-link.js');
    gitIn(setup.repo, 'commit', '-q', '-m', 'add symlinks');
    setup.baseSha = gitIn(setup.repo, 'rev-parse', 'HEAD');

    const { results } = await runWithCalls(setup, 'source', [
      '../outside.txt',
      outsideFile,
      'src/escape-dir/secret.txt',
      'src/outside-link.js',
      'src/pkg-link.js',
      'src/test-link.js',
      'src/broken-link.js',
    ]);

    for (const result of results) {
      expect(result.isError, `${result.path}: ${result.text}`).toBe(true);
    }
    expect(existsSync(outsideFile)).toBe(true);
    expect(existsSync(join(setup.repo, 'package.json'))).toBe(true);
    expect(existsSync(join(setup.repo, 'test/old.test.js'))).toBe(true);
  });
});
