import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { addWorktree, checkout, git, removeWorktree, resolveRef } from '../index.js';

it('recreates a cached checkout when its source repository is replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sloppatrol-git-'));
  const source = join(root, 'source');
  const cached = join(root, 'cached');
  const initialize = async () => {
    await git(root, ['init', '-b', 'main', source]);
    await git(source, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  try {
    const first = await initialize();
    expect(await checkout(source, cached, first)).toBe(true);
    expect(await checkout(source, cached, first)).toBe(false);
    await rm(source, { recursive: true, force: true });
    const replacement = await initialize();
    expect(await checkout(source, cached, replacement)).toBe(true);
    expect(await git(cached, ['rev-parse', 'HEAD'])).toBe(replacement);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('fails, with the stderr of git, when the remote of a ref cannot be fetched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sloppatrol-git-'));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  try {
    await git(root, ['init', '--bare', '-b', 'main', remote]);
    await git(root, ['clone', '--quiet', remote, source]);
    await git(source, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    await git(source, ['push', '--quiet', 'origin', 'main']);
    expect(await resolveRef(source, 'origin/main')).toBe(await git(source, ['rev-parse', 'HEAD']));
    await rm(remote, { recursive: true, force: true });
    await expect(resolveRef(source, 'origin/main')).rejects.toThrow(/^Cannot fetch origin .*remote\.git/);
    // A slash in a local branch names no remote: nothing is fetched.
    await git(source, ['branch', 'feature/local']);
    expect(await resolveRef(source, 'feature/local')).toBe(await git(source, ['rev-parse', 'HEAD']));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('prunes stale worktree metadata when git worktree remove cannot remove a broken checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sloppatrol-git-'));
  const source = join(root, 'source');
  const active = join(root, 'active');
  const broken = join(root, 'broken');
  try {
    await git(root, ['init', '-b', 'main', source]);
    await git(source, [
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '-m',
      'initial',
    ]);
    const head = await git(source, ['rev-parse', 'HEAD']);
    await addWorktree(source, active, 'sloppatrol/active', head);
    await addWorktree(source, broken, 'sloppatrol/broken', head);
    await rm(join(broken, '.git'), { force: true });

    await removeWorktree(source, broken, 'sloppatrol/broken');

    const list = await git(source, ['worktree', 'list', '--porcelain']);
    expect(existsSync(broken)).toBe(false);
    expect(list).not.toContain('prunable');
    expect(list).not.toContain(broken);
    expect(list).toContain(active);
    expect(existsSync(active)).toBe(true);
    expect(await git(source, ['branch', '--list', 'sloppatrol/broken'])).toBe('');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
