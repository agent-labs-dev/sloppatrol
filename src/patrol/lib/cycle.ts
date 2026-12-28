import type { LoadedConfig } from '../../config/index.js';
import { type Cycle, newId, pickOpportunities, type Refactor } from '../../domain/index.js';
import { listFiles } from '../../git/index.js';
import { survey } from '../../roles/index.js';
import { attempt } from './attempt.js';
import { openBase, roleContext } from './base.js';
import type { PatrolDeps } from './deps.js';
import { publish, syncGithub } from './publish.js';
import { retireInvalid } from './retire.js';
import { scorecardFor } from './scorecard.js';

export type CycleResult = {
  sha: string;
  /** Why the cycle did no work, when it did none. */
  blocked?: string;
  surveyed: number;
  refactors: Refactor[];
  published: string[];
};

/**
 * One patrol cycle on the patrolled ref: the checks must pass there first,
 * then the surveyor fills the backlog, the refactorer attempts the best
 * opportunities, and verified refactors become pull requests.
 */
export async function cycle(loaded: LoadedConfig, deps: PatrolDeps): Promise<CycleResult> {
  const startedAt = new Date().toISOString();
  const record = (result: Partial<CycleResult>, error?: string) => {
    const saved: Cycle = {
      id: newId(new Date(startedAt)),
      ...(result.sha ? { sha: result.sha } : {}),
      startedAt,
      finishedAt: new Date().toISOString(),
      ...(result.blocked ? { blocked: result.blocked } : {}),
      ...(error ? { error } : {}),
      surveyed: result.surveyed ?? 0,
      refactors: (result.refactors ?? []).map((r) => ({ id: r.id, status: r.status })),
      published: result.published?.length ?? 0,
    };
    return deps.store.saveCycle(saved);
  };
  const progress: Partial<CycleResult> = {};
  try {
    const result = await work(loaded, deps, progress);
    await record(result);
    return result;
  } catch (error) {
    await record(progress, (error as Error).message.split('\n')[0]!.slice(0, 500));
    throw error;
  }
}

/** The cycle itself. `progress` holds what it did so far, for the record of a cycle that throws. */
async function work(loaded: LoadedConfig, deps: PatrolDeps, progress: Partial<CycleResult>): Promise<CycleResult> {
  const { config } = loaded;
  const { store, log } = deps;
  await syncGithub(loaded, deps);
  const base = await openBase(loaded, deps);
  const result: CycleResult = { sha: base.sha, surveyed: 0, refactors: [], published: [] };
  Object.assign(progress, { sha: base.sha });
  if (base.blocked) {
    log(base.blocked);
    return { ...result, blocked: base.blocked };
  }
  const { ctx, census } = await roleContext(loaded, deps, base);
  const scorecard = config.metrics.enabled
    ? await scorecardFor(ctx, { dir: base.dir, sha: base.sha, census })
    : undefined;
  await retireInvalid(loaded, deps, await listFiles(base.dir));

  const state = await store.patrolState();
  const open = (await store.listOpportunities()).filter((o) => o.status === 'open');
  const surveyor = config.agents.surveyor;
  if (surveyor.enabled && open.length < surveyor.minBacklog && state.surveyedSha !== base.sha) {
    result.surveyed = (await survey(ctx, { dir: base.dir, sha: base.sha, census, scorecard })).recorded.length;
    progress.surveyed = result.surveyed;
    await store.savePatrolState({ ...(await store.patrolState()), surveyedSha: base.sha });
  }

  if (config.agents.refactorer.enabled) {
    const settings = config.agents.refactorer;
    const size = { fileLines: census.fileLines, maxLines: config.guards.maxLines };
    const startedAt = Date.now();
    const attempted = new Set<string>();
    let verified = 0;
    let fallbacks = 0;
    while (verified < settings.maxPerCycle) {
      const candidates = (await store.listOpportunities()).filter((o) => !attempted.has(o.id));
      const opportunity = pickOpportunities(candidates, await store.listRefactors(), {
        count: 1,
        maxOpen: config.github.maxOpen,
        size,
      })[0];
      if (!opportunity) break;
      attempted.add(opportunity.id);
      const refactor = await attempt(ctx, opportunity, base);
      const why = refactor.reason ? ` - ${refactor.reason.split('\n')[0]}` : '';
      log(`refactor ${refactor.id} (${opportunity.title}): ${refactor.status}${why}`);
      result.refactors.push(refactor);
      progress.refactors = result.refactors;
      if (refactor.status === 'verified') {
        verified++;
        continue;
      }
      fallbacks++;
      if (fallbacks > settings.maxFallbacksPerCycle) break;
      if (refactor.timedOut || Date.now() - startedAt >= settings.timeoutMinutes * 60_000) break;
    }
  }

  const published = await publish(loaded, deps);
  result.published = published.urls;
  for (const error of published.errors) log(`publish failed: ${error}`);
  const latest = await store.patrolState();
  await store.savePatrolState({
    ...latest,
    lastSha: base.sha,
    lastCycleAt: new Date().toISOString(),
    cycles: latest.cycles + 1,
  });
  return result;
}
