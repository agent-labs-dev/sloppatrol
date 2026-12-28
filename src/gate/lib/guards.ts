import type { GuardFinding, Side } from '../../domain/index.js';
import { matchesAny } from '../../globs/index.js';
import type { ChangedFile } from './diff.js';
import { FROZEN } from './frozen.js';
import { count, SUPPRESSIONS, TEST_CASE } from './markers.js';

export type GuardRules = {
  side: Side;
  /** Globs that name test files. */
  tests: readonly string[];
  /** Globs no agent may change, on top of the built-in frozen files. */
  ignore: readonly string[];
  /** Test files no check runs. */
  uncheckedTests: readonly string[];
  maxFiles: number;
  maxLines: number;
  fileLines: number;
  dirFiles: number;
};

const WORD_LINE = /\w/;

type HunkRef = {
  file: number;
  lines: readonly string[];
  used: boolean[];
  line: number;
};

type MoveRun = {
  removedLines: readonly string[];
  removedUsed: boolean[];
  removedStart: number;
  addedUsed: boolean[];
  addedStart: number;
  len: number;
};

function pairKey(a: string, b: string): string {
  return `${a}\0${b}`;
}

function hasWordLines(lines: readonly string[], start: number, len: number): boolean {
  let count = 0;
  for (let i = 0; i < len; i++) {
    const line = lines[start + i];
    if (line !== undefined && WORD_LINE.test(line)) {
      count++;
      if (count >= 2) return true;
    }
  }
  return false;
}

/**
 * Counts lines moved verbatim across files in contiguous runs of at least two
 * substantive lines, assigning longest moves first so shorter overlaps never
 * steal a longer move's destination.
 */
function movedLines(diff: ChangedFile[]): number {
  if (diff.length < 2) return 0;

  const addedIndex = new Map<string, HunkRef[]>();
  for (const [fileIdx, file] of diff.entries()) {
    for (const lines of file.addedHunks) {
      const used = Array.from({ length: lines.length }, () => false);
      for (let line = 0; line + 1 < lines.length; line++) {
        const first = lines[line];
        const second = lines[line + 1];
        if (first === undefined || second === undefined) continue;
        if (!WORD_LINE.test(first) && !WORD_LINE.test(second)) continue;
        const key = pairKey(first, second);
        const refs = addedIndex.get(key);
        const ref: HunkRef = { file: fileIdx, lines, used, line };
        if (refs) refs.push(ref);
        else addedIndex.set(key, [ref]);
      }
    }
  }

  let candidates: MoveRun[] = [];
  for (const [fileIdx, file] of diff.entries()) {
    for (const removed of file.removedHunks) {
      const removedUsed = Array.from({ length: removed.length }, () => false);
      for (let pos = 0; pos + 1 < removed.length; pos++) {
        const first = removed[pos];
        const second = removed[pos + 1];
        if (first === undefined || second === undefined) continue;
        const refs = addedIndex.get(pairKey(first, second));
        if (!refs) continue;
        for (const ref of refs) {
          if (ref.file === fileIdx) continue;
          if (pos > 0 && ref.line > 0 && removed[pos - 1] === ref.lines[ref.line - 1]) {
            const prev = removed[pos - 1];
            if ((prev !== undefined && WORD_LINE.test(prev)) || WORD_LINE.test(first)) continue;
          }
          let removedStart = pos;
          let addedStart = ref.line;
          while (removedStart > 0 && addedStart > 0 && removed[removedStart - 1] === ref.lines[addedStart - 1]) {
            removedStart--;
            addedStart--;
          }
          let len = 0;
          while (
            removedStart + len < removed.length &&
            addedStart + len < ref.lines.length &&
            removed[removedStart + len] === ref.lines[addedStart + len]
          ) {
            len++;
          }
          if (len >= 2 && hasWordLines(removed, removedStart, len)) {
            candidates.push({
              removedLines: removed,
              removedUsed,
              removedStart,
              addedUsed: ref.used,
              addedStart,
              len,
            });
          }
        }
      }
    }
  }

  let matched = 0;
  while (candidates.length > 0) {
    candidates.sort((a, b) => b.len - a.len);
    const residual: MoveRun[] = [];
    for (const run of candidates) {
      let allFree = true;
      for (let k = 0; k < run.len; k++) {
        if (run.removedUsed[run.removedStart + k] || run.addedUsed[run.addedStart + k]) {
          allFree = false;
          break;
        }
      }
      if (allFree) {
        for (let k = 0; k < run.len; k++) {
          run.removedUsed[run.removedStart + k] = true;
          run.addedUsed[run.addedStart + k] = true;
        }
        matched += run.len;
        continue;
      }
      let offset = 0;
      while (offset < run.len) {
        if (run.removedUsed[run.removedStart + offset] || run.addedUsed[run.addedStart + offset]) {
          offset++;
          continue;
        }
        let subLen = 0;
        while (
          offset + subLen < run.len &&
          !run.removedUsed[run.removedStart + offset + subLen] &&
          !run.addedUsed[run.addedStart + offset + subLen]
        ) {
          subLen++;
        }
        if (subLen >= 2 && hasWordLines(run.removedLines, run.removedStart + offset, subLen)) {
          residual.push({
            removedLines: run.removedLines,
            removedUsed: run.removedUsed,
            removedStart: run.removedStart + offset,
            addedUsed: run.addedUsed,
            addedStart: run.addedStart + offset,
            len: subLen,
          });
        }
        offset += subLen;
      }
    }
    candidates = residual;
  }
  return matched;
}

function paths(file: ChangedFile): string[] {
  return file.oldPath && file.oldPath !== file.path ? [file.oldPath, file.path] : [file.path];
}

export type PathGuardRules = Pick<GuardRules, 'side' | 'tests' | 'ignore' | 'uncheckedTests'>;

/**
 * Checks whether one repository-relative path may be changed (edited, added,
 * or deleted) under the refactor's side and frozen-file rules.
 */
export function checkPathGuards(path: string, rules: PathGuardRules): GuardFinding[] {
  const findings: GuardFinding[] = [];
  const other = rules.side === 'source' ? 'test' : 'source';
  const isTest = matchesAny(path, rules.tests);
  if ((rules.side === 'source') === isTest)
    findings.push({
      guard: 'one-side',
      file: path,
      detail: `A ${rules.side} refactor may not change a ${other} file.`,
    });
  if (isTest && matchesAny(path, rules.uncheckedTests))
    findings.push({
      guard: 'unchecked',
      file: path,
      detail: 'No check runs this test file, so nothing proves the change.',
    });
  if (matchesAny(path, FROZEN) || matchesAny(path, rules.ignore))
    findings.push({ guard: 'frozen', file: path, detail: 'This file is frozen: no refactor may change it.' });
  return findings;
}

/**
 * The rules on the diff itself (ADR 0002). Each finding rejects the
 * refactor; no agent can overrule one.
 */
export function checkGuards(diff: ChangedFile[], rules: GuardRules): GuardFinding[] {
  if (diff.length === 0) return [{ guard: 'empty', detail: 'The refactor changed nothing.' }];
  const findings: GuardFinding[] = [];
  for (const file of diff) {
    for (const path of paths(file)) {
      findings.push(...checkPathGuards(path, rules));
    }
  }
  // Counted over the whole diff: a suppression that moves with its code to a
  // new file is not a new one.
  for (const { name, pattern } of SUPPRESSIONS) {
    const removed = diff.reduce((sum, f) => sum + count(f.removed, pattern), 0);
    const added = diff.reduce((sum, f) => sum + count(f.added, pattern), 0);
    const where = diff.find((f) => count(f.added, pattern) > count(f.removed, pattern));
    if (added > removed) findings.push({ guard: 'suppression', file: where?.path, detail: `Adds a ${name}.` });
  }
  const added = diff.reduce((sum, f) => sum + f.added.length, 0);
  const removed = diff.reduce((sum, f) => sum + f.removed.length, 0);
  const changedLines = added + removed - 2 * movedLines(diff);
  if (diff.length > rules.maxFiles)
    findings.push({ guard: 'size', detail: `Changes ${diff.length} files; the limit is ${rules.maxFiles}.` });
  if (changedLines > rules.maxLines)
    findings.push({ guard: 'size', detail: `Changes ${changedLines} lines; the limit is ${rules.maxLines}.` });
  const testsBefore = diff.reduce((sum, f) => sum + count(f.removed, TEST_CASE), 0);
  const testsAfter = diff.reduce((sum, f) => sum + count(f.added, TEST_CASE), 0);
  if (testsAfter < testsBefore)
    findings.push({
      guard: 'tests-kept',
      detail: `Removes ${testsBefore - testsAfter} test case(s). Tests may move, never go.`,
    });
  return findings;
}

export function diffStat(diff: ChangedFile[]): { files: number; added: number; removed: number } {
  return {
    files: diff.length,
    added: diff.reduce((sum, f) => sum + f.added.length, 0),
    removed: diff.reduce((sum, f) => sum + f.removed.length, 0),
  };
}
