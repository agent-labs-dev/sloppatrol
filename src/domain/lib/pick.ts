import type { Opportunity, Strength } from './opportunity.js';
import type { Refactor } from './refactor.js';

const RANK: Record<Strength, number> = { strong: 0, 'worth-exploring': 1, speculative: 2 };

type PickSize = {
  fileLines: ReadonlyMap<string, number>;
  maxLines: number;
};

function scopeLines(opportunity: Opportunity, size?: PickSize): number | undefined {
  if (!size) return undefined;
  let total = 0;
  for (const file of opportunity.files) {
    const lines = size.fileLines.get(file);
    if (lines === undefined) return undefined;
    total += lines;
  }
  return total;
}

function compareScopeLines(a: Opportunity, b: Opportunity, size?: PickSize): number {
  if (!size) return 0;
  const aLines = scopeLines(a, size);
  const bLines = scopeLines(b, size);
  if (aLines === bLines) return 0;
  if (aLines === undefined) return 1;
  if (bLines === undefined) return -1;
  return aLines - bLines;
}

/**
 * Smaller in-budget opportunities go ahead of oversized whole-file splits so
 * one large split never starves focused refactors; speculative work stays last.
 * An unmeasured file is treated as large so skipped files never jump ahead.
 */
function tierOf(opportunity: Opportunity, size?: PickSize): number {
  if (opportunity.strength === 'speculative') return 4;
  if (!size || opportunity.kind !== 'split-module') return RANK[opportunity.strength];
  const lines = scopeLines(opportunity, size);
  const largeSplit = lines === undefined || lines > size.maxLines;
  return RANK[opportunity.strength] + (largeSplit ? 2 : 0);
}

/**
 * The next opportunities to attempt: strongest in-budget work first, oversized
 * splits after smaller strong/worth-exploring work, then least tried, smallest
 * touched files, fewest files, and id.
 * None while `maxOpen` pull requests wait for a person, and none that touch
 * a file an open pull request changes, so two pull requests never conflict.
 * A source file that waiting characterization tests cover waits too.
 */
export function pickOpportunities(
  opportunities: Opportunity[],
  refactors: Refactor[],
  limits: { count: number; maxOpen: number; size?: PickSize; exclude?: ReadonlySet<string> },
): Opportunity[] {
  const waiting = refactors.filter((r) => r.status === 'verified' || r.status === 'published');
  const room = Math.min(limits.count, limits.maxOpen - waiting.length);
  if (room <= 0) return [];
  // A waiting refactor's files are busy, and so is the source file its new
  // tests cover: a source refactor there waits for those tests to land.
  const busy = new Set(
    waiting.flatMap((r) => [
      ...(opportunities.find((o) => o.id === r.opportunityId)?.files ?? []),
      ...(r.proof?.behaviour.mutation ? [r.proof.behaviour.mutation.file] : []),
    ]),
  );

  return opportunities
    .filter((o) => o.status === 'open' && !limits.exclude?.has(o.id) && !o.files.some((file) => busy.has(file)))
    .sort(
      (a, b) =>
        tierOf(a, limits.size) - tierOf(b, limits.size) ||
        a.attempts - b.attempts ||
        compareScopeLines(a, b, limits.size) ||
        a.files.length - b.files.length ||
        a.id.localeCompare(b.id),
    )
    .slice(0, room);
}
