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

function pairKey(a: string, b: string): string {
  return `${a}\0${b}`;
}

/**
 * Counts lines moved verbatim across files in contiguous runs of at least two
 * substantive lines, so splitting a file costs only the lines that changed.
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

  let matched = 0;
  for (const [fileIdx, file] of diff.entries()) {
    for (const removed of file.removedHunks) {
      let pos = 0;
      while (pos + 1 < removed.length) {
        const first = removed[pos];
        const second = removed[pos + 1];
        const refs = first !== undefined && second !== undefined ? addedIndex.get(pairKey(first, second)) : undefined;
        if (!refs) {
          pos++;
          continue;
        }
        let bestRef: HunkRef | undefined;
        let bestLen = 0;
        for (const ref of refs) {
          if (ref.file === fileIdx || ref.used[ref.line] || ref.used[ref.line + 1]) continue;
          let len = 0;
          let wordLines = 0;
          while (pos + len < removed.length && ref.line + len < ref.lines.length && !ref.used[ref.line + len]) {
            const removedLine = removed[pos + len];
            if (removedLine === undefined || removedLine !== ref.lines[ref.line + len]) break;
            if (WORD_LINE.test(removedLine)) wordLines++;
            len++;
          }
          if (len >= 2 && wordLines >= 2 && len > bestLen) {
            bestLen = len;
            bestRef = ref;
          }
        }
        if (bestRef) {
          for (let k = 0; k < bestLen; k++) bestRef.used[bestRef.line + k] = true;
          matched += bestLen;
          pos += bestLen;
        } else {
          pos++;
        }
      }
    }
  }
  return matched;
}

function paths(file: ChangedFile): string[] {
  return file.oldPath && file.oldPath !== file.path ? [file.oldPath, file.path] : [file.path];
}

/**
 * The rules on the diff itself (ADR 0002). Each finding rejects the
 * refactor; no agent can overrule one.
 */
export function checkGuards(diff: ChangedFile[], rules: GuardRules): GuardFinding[] {
  if (diff.length === 0) return [{ guard: 'empty', detail: 'The refactor changed nothing.' }];
  const findings: GuardFinding[] = [];
  const other = rules.side === 'source' ? 'test' : 'source';
  for (const file of diff) {
    for (const path of paths(file)) {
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
