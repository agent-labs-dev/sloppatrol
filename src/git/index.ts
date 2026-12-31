import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath, rm } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function git(cwd: string, args: string[], trim = true): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return trim ? stdout.trim() : stdout;
}

export async function tryGit(cwd: string, args: string[], trim = true): Promise<string | undefined> {
  try {
    return await git(cwd, args, trim);
  } catch {
    return undefined;
  }
}

/**
 * Resolves a ref to a commit, after a fetch when the ref names a remote.
 * A failed fetch throws: the remote-tracking ref would be stale.
 */
export async function resolveRef(source: string, ref: string): Promise<string | undefined> {
  const remote = ref.includes('/') ? ref.split('/')[0]! : undefined;
  const remotes = (await tryGit(source, ['remote']))?.split('\n') ?? [];
  if (remote && remotes.includes(remote))
    await git(source, ['fetch', '--quiet', remote]).catch((error: { stderr?: string }) => {
      const stderr = error.stderr?.trim().replace(/\s+/g, ' ') || String(error);
      throw new Error(`Cannot fetch ${remote} in ${source}, so ${ref} would be stale: ${stderr}`);
    });
  return tryGit(source, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

/** A detached checkout, reused only when it still belongs to this repository and commit. */
export async function checkout(source: string, dir: string, sha: string): Promise<boolean> {
  if (existsSync(dir)) {
    const common = async (path: string) => {
      const value = await tryGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      return value ? realpath(value).catch(() => undefined) : undefined;
    };
    const sourceCommon = await common(source);
    if (sourceCommon && sourceCommon === (await common(dir)) && (await tryGit(dir, ['rev-parse', 'HEAD'])) === sha)
      return false;
    await tryGit(source, ['worktree', 'remove', '--force', dir]);
    await rm(dir, { recursive: true, force: true });
    await git(source, ['worktree', 'prune']);
  }
  await git(source, ['worktree', 'add', '--detach', dir, sha]);
  return true;
}

/** A worktree on a new branch, for an agent to edit. */
export async function addWorktree(source: string, dir: string, branch: string, sha: string): Promise<void> {
  await git(source, ['worktree', 'add', '-b', branch, dir, sha]);
}

export async function removeWorktree(source: string, dir: string, branch?: string): Promise<void> {
  if (dir) {
    const removed = await tryGit(source, ['worktree', 'remove', '--force', dir]);
    await rm(dir, { recursive: true, force: true });
    if (removed === undefined) await tryGit(source, ['worktree', 'prune']);
  }
  if (branch) await tryGit(source, ['branch', '-D', branch]);
}

export async function listFiles(dir: string): Promise<string[]> {
  return ((await tryGit(dir, ['ls-files'])) ?? '').split('\n').filter(Boolean);
}

/**
 * Squashes everything in the worktree since `baseSha` (the agent's own
 * commits and its uncommitted edits) into one commit. Returns false when
 * nothing changed.
 */
export async function squashCommit(dir: string, baseSha: string, message: string[]): Promise<boolean> {
  await git(dir, ['add', '-A']);
  await git(dir, ['reset', '--soft', baseSha]);
  if (!(await tryGit(dir, ['diff', '--cached', '--name-only']))) return false;
  // The repo's own identity when it has one; a fresh CI runner or VM has none.
  const identity = (await tryGit(dir, ['config', 'user.email']))
    ? []
    : ['-c', 'user.name=Sloppatrol', '-c', 'user.email=sloppatrol@users.noreply.github.com'];
  const commit = ['commit', '-q', '--no-verify', ...message.flatMap((m) => ['-m', m])];
  // The repo's own signing setup first, so a repo that requires signed
  // commits gets one; a machine that cannot sign (no key, no agent) still commits.
  if ((await tryGit(dir, [...identity, ...commit])) === undefined)
    await git(dir, [...identity, '-c', 'commit.gpgsign=false', ...commit]);
  return true;
}
