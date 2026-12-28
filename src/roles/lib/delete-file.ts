import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkPathGuards, type PathGuardRules } from '../../gate/index.js';
import { git, tryGit } from '../../git/index.js';

type DeleteResult = { text: string; isError?: boolean; summary?: string };

function relativeWithin(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel;
}

function toGitPath(rel: string): string {
  return rel.split(sep).join('/');
}

/**
 * Deletes one tracked file inside `worktree` under the refactor's side and
 * frozen-file guards. Refuses untracked files, directories, symlinks escaping
 * the worktree or pointing at forbidden paths, and paths outside `worktree`.
 */
export async function deleteWorktreeFile(
  worktree: string,
  rawPath: string,
  rules: PathGuardRules,
): Promise<DeleteResult> {
  if (!rawPath || rawPath.trim() === '') return { text: 'path must not be empty.', isError: true };
  if (rawPath.includes('\0')) return { text: 'path must not contain null bytes.', isError: true };
  if (isAbsolute(rawPath)) return { text: `${rawPath} must be relative to the repository root.`, isError: true };
  if (rawPath.endsWith('/') || rawPath.endsWith(sep)) {
    return { text: `${rawPath} is a directory path; delete_file only deletes files.`, isError: true };
  }

  const rootReal = await realpath(worktree);
  const lexical = resolve(rootReal, rawPath);
  const lexicalRel = relativeWithin(rootReal, lexical);
  if (!lexicalRel) return { text: `${rawPath} is outside the worktree.`, isError: true };
  const gitPath = toGitPath(lexicalRel);
  if (gitPath === '.git' || gitPath.startsWith('.git/')) {
    return { text: `${rawPath} is inside .git and may not be deleted.`, isError: true };
  }

  let parentReal: string;
  try {
    parentReal = await realpath(dirname(lexical));
  } catch {
    return { text: `${rawPath} does not exist in the worktree.`, isError: true };
  }
  const parentRel = relativeWithin(rootReal, parentReal);
  if (parentRel === undefined) {
    return { text: `${rawPath} resolves outside the worktree.`, isError: true };
  }
  const realEntryRel = parentRel ? `${toGitPath(parentRel)}/${basename(lexical)}` : basename(lexical);
  if (realEntryRel !== gitPath) {
    return { text: `${rawPath} traverses a symlink and may not be deleted.`, isError: true };
  }

  const entryPath = join(parentReal, basename(lexical));
  let stat: Stats;
  try {
    stat = await lstat(entryPath);
  } catch {
    return { text: `${rawPath} does not exist in the worktree.`, isError: true };
  }
  if (stat.isDirectory()) {
    return { text: `${rawPath} is a directory; delete_file only deletes files.`, isError: true };
  }

  let targetRel = realEntryRel;
  if (stat.isSymbolicLink()) {
    let targetReal: string;
    try {
      targetReal = await realpath(entryPath);
    } catch {
      return { text: `${rawPath} is a broken symlink and may not be deleted.`, isError: true };
    }
    const resolvedRel = relativeWithin(rootReal, targetReal);
    if (!resolvedRel) {
      return { text: `${rawPath} points outside the worktree.`, isError: true };
    }
    targetRel = toGitPath(resolvedRel);
  } else if (!stat.isFile()) {
    return { text: `${rawPath} is not a regular file.`, isError: true };
  }

  for (const candidate of new Set([gitPath, targetRel])) {
    const findings = checkPathGuards(candidate, rules);
    if (findings.length > 0) {
      return { text: findings.map((f) => f.detail).join(' '), isError: true };
    }
  }

  const tracked = await tryGit(worktree, ['ls-files', '-z', '--', `:(literal)${gitPath}`], false);
  if (tracked !== `${gitPath}\0`) {
    return { text: `${gitPath} is not a tracked file.`, isError: true };
  }

  await git(worktree, ['rm', '-f', '--', `:(literal)${gitPath}`]);
  return { text: `Deleted ${gitPath}.`, summary: `Deleted ${gitPath}.` };
}
