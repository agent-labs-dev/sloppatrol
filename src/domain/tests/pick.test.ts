import { describe, expect, it } from 'vitest';
import { fingerprintOf, type Opportunity, pickOpportunities, type Refactor } from '../../domain/index.js';

function opportunity(overrides: Partial<Opportunity> = {}): Opportunity {
  const kind = overrides.kind ?? 'simplify';
  const files = overrides.files ?? ['src/a.ts'];
  const now = '2026-12-28T00:00:00.000Z';
  return {
    id: '20261228T000000-0001',
    fingerprint: fingerprintOf(kind, files),
    kind,
    side: 'source',
    title: 'Simplify a',
    files,
    problem: 'p',
    change: 'c',
    benefits: 'b',
    metrics: ['simplicity'],
    strength: 'strong',
    status: 'open',
    attempts: 0,
    foundAt: 'abc',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('pickOpportunities', () => {
  it('prefers smaller in-budget opportunities ahead of oversized split-module refactors, while keeping speculative last', () => {
    const oversizedSplit = opportunity({
      id: '20261228T000001-aaaa',
      kind: 'split-module',
      title: 'Split giant module',
      files: ['src/giant.ts'],
      strength: 'strong',
    });
    const smallWorthExploring = opportunity({
      id: '20261228T000002-bbbb',
      kind: 'simplify',
      title: 'Simplify small helper',
      files: ['src/small.ts'],
      strength: 'worth-exploring',
    });
    const smallStrong = opportunity({
      id: '20261228T000003-cccc',
      kind: 'dedupe',
      title: 'Dedupe medium module',
      files: ['src/medium.ts'],
      strength: 'strong',
    });
    const speculative = opportunity({
      id: '20261228T000004-dddd',
      kind: 'rename',
      title: 'Rename tiny helper',
      files: ['src/tiny.ts'],
      strength: 'speculative',
    });
    const fileLines = new Map([
      ['src/giant.ts', 1200],
      ['src/medium.ts', 400],
      ['src/small.ts', 200],
      ['src/tiny.ts', 40],
    ]);

    const picked = pickOpportunities([oversizedSplit, smallWorthExploring, smallStrong, speculative], [], {
      count: 4,
      maxOpen: 10,
      size: { fileLines, maxLines: 600 },
    });

    expect(picked.map((o) => o.title)).toEqual([
      'Dedupe medium module',
      'Simplify small helper',
      'Split giant module',
      'Rename tiny helper',
    ]);
  });

  it('keeps non-split strong refactors on large files ahead of worth-exploring work, and breaks ties by file size', () => {
    const bigFileSimplify = opportunity({
      id: '20261228T000001-aaaa',
      kind: 'simplify',
      title: 'Simplify one branch in large file',
      files: ['src/large.ts'],
      strength: 'strong',
    });
    const smallFileSimplify = opportunity({
      id: '20261228T000002-bbbb',
      kind: 'simplify',
      title: 'Simplify small file',
      files: ['src/small.ts'],
      strength: 'strong',
    });
    const smallSplit = opportunity({
      id: '20261228T000003-cccc',
      kind: 'split-module',
      title: 'Split 450-line file',
      files: ['src/mid.ts'],
      strength: 'strong',
    });
    const worthExploring = opportunity({
      id: '20261228T000004-dddd',
      kind: 'simplify',
      title: 'Worth exploring',
      files: ['src/tiny.ts'],
      strength: 'worth-exploring',
    });
    const fileLines = new Map([
      ['src/large.ts', 2000],
      ['src/mid.ts', 450],
      ['src/small.ts', 120],
      ['src/tiny.ts', 50],
    ]);

    const picked = pickOpportunities([bigFileSimplify, smallFileSimplify, smallSplit, worthExploring], [], {
      count: 4,
      maxOpen: 10,
      size: { fileLines, maxLines: 600 },
    });

    expect(picked.map((o) => o.title)).toEqual([
      'Simplify small file',
      'Split 450-line file',
      'Simplify one branch in large file',
      'Worth exploring',
    ]);
  });

  it('treats opportunities with unmeasured files as large', () => {
    const unmeasuredSplit = opportunity({
      id: '20261228T000001-aaaa',
      kind: 'split-module',
      title: 'Split unmeasured file',
      files: ['src/unmeasured.ts'],
      strength: 'strong',
    });
    const unmeasuredSimplify = opportunity({
      id: '20261228T000002-bbbb',
      kind: 'simplify',
      title: 'Simplify unmeasured file',
      files: ['src/unmeasured.ts'],
      strength: 'strong',
    });
    const measuredSimplify = opportunity({
      id: '20261228T000003-cccc',
      kind: 'simplify',
      title: 'Simplify measured file',
      files: ['src/measured.ts'],
      strength: 'strong',
    });
    const measuredWorthExploring = opportunity({
      id: '20261228T000004-dddd',
      kind: 'simplify',
      title: 'Worth exploring measured file',
      files: ['src/small.ts'],
      strength: 'worth-exploring',
    });
    const fileLines = new Map([
      ['src/measured.ts', 500],
      ['src/small.ts', 100],
    ]);

    const picked = pickOpportunities(
      [unmeasuredSplit, unmeasuredSimplify, measuredSimplify, measuredWorthExploring],
      [],
      {
        count: 4,
        maxOpen: 10,
        size: { fileLines, maxLines: 600 },
      },
    );

    expect(picked.map((o) => o.title)).toEqual([
      'Simplify measured file',
      'Simplify unmeasured file',
      'Worth exploring measured file',
      'Split unmeasured file',
    ]);
  });

  it('keeps files of excluded waiting refactors busy while excluding attempted ids', () => {
    const verified = opportunity({
      id: '20261228T000001-aaaa',
      title: 'Verified price refactor',
      files: ['src/price.ts'],
      status: 'proposed',
    });
    const rejected = opportunity({
      id: '20261228T000002-bbbb',
      title: 'Rejected tax refactor',
      files: ['src/tax.ts'],
      status: 'open',
    });
    const overlapping = opportunity({
      id: '20261228T000003-cccc',
      kind: 'dedupe',
      title: 'Overlapping price refactor',
      files: ['src/price.ts'],
      status: 'open',
    });
    const disjoint = opportunity({
      id: '20261228T000004-dddd',
      title: 'Disjoint shipping refactor',
      files: ['src/shipping.ts'],
      status: 'open',
    });
    const waitingRefactor: Refactor = {
      id: '20261228T000005-ref1',
      opportunityId: verified.id,
      status: 'verified',
      branch: 'sloppatrol/verified-price',
      worktree: '/tmp/wt',
      baseSha: 'abc',
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
    };

    const picked = pickOpportunities([verified, rejected, overlapping, disjoint], [waitingRefactor], {
      count: 2,
      maxOpen: 10,
      exclude: new Set([verified.id, rejected.id]),
    });

    expect(picked.map((o) => o.id)).toEqual([disjoint.id]);
  });
});
