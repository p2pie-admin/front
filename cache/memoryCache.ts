// In-process cache behind `cachedFetch` for the case when Redis is off (prod runs with USE_REDIS=false).
// Without it every page render called Strapi 4–5 times for data that is the same for all pages (selector,
// article codes, mass texts, cities) and a crawler asking for 1–2 uncached pages a second made Strapi time out
// (2026-11-26, 11-27, 11-29).
//
// The state lives on `globalThis`: pages and API routes are separate webpack runtimes in one Node process, so a
// module-level Map would exist twice and /api/revalidate could not reach the entries the pages read.

export type MemEntry = {
  data: unknown;
  updatedAt: number;
  usedAt: number;
  /** Set by `memExpire`: the next read refreshes before answering (falls back to `data` on failure). */
  expired?: boolean;
  /** No background refresh before this time (set after a failed one). */
  retryAt?: number;
};

type MemStats = {
  hits: number;
  staleHits: number;
  misses: number;
  joined: number;
  refreshOk: number;
  refreshFailed: number;
  notStored: number;
  evicted: number;
  /** Entries removed because the upstream cleanly answered «no such record» (see `goneOnNull`). */
  gone: number;
  since: number;
};

type MemState = {
  store: Map<string, MemEntry>;
  inflight: Map<string, Promise<unknown>>;
  upstreamFailures: number;
  stats: MemStats;
};

const MAX_ENTRIES = 5000;
const GLOBAL_KEY = "__p2pieMemCache_v1";

const state = (): MemState => {
  const g = globalThis as any;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      store: new Map(),
      inflight: new Map(),
      upstreamFailures: 0,
      stats: {
        hits: 0,
        staleHits: 0,
        misses: 0,
        joined: 0,
        refreshOk: 0,
        refreshFailed: 0,
        notStored: 0,
        evicted: 0,
        gone: 0,
        since: Date.now(),
      },
    } as MemState;
  }
  return g[GLOBAL_KEY] as MemState;
};

/** The fetchers call this when an upstream request failed and they answer `null` (or partial data) instead of
 * throwing. `cachedFetch` compares the counter before and after a fetch and does not store an answer produced
 * while anything upstream was failing: the loaders cannot tell «no data» from «Strapi timed out». */
export const noteUpstreamFailure = () => {
  state().upstreamFailures += 1;
};
export const upstreamFailureCount = () => state().upstreamFailures;

export const memStats = () => state().stats;
export const memInflight = () => state().inflight;

export const memGet = (key: string): MemEntry | null => {
  const entry = state().store.get(key);
  if (!entry) return null;
  entry.usedAt = Date.now();
  return entry;
};

export const memSet = (key: string, data: unknown) => {
  const { store, stats } = state();
  const now = Date.now();
  store.set(key, { data, updatedAt: now, usedAt: now });
  if (store.size > MAX_ENTRIES) {
    // Per-slug keys of junk URLs must not grow without a limit: drop the least recently used tenth.
    const victims = Array.from(store.entries())
      .sort((a, b) => a[1].usedAt - b[1].usedAt)
      .slice(0, Math.ceil(MAX_ENTRIES / 10));
    for (const [k] of victims) store.delete(k);
    stats.evicted += victims.length;
  }
};

/** The record is gone upstream (unlisted, deleted): forget the copy, the next read is a miss. */
export const memDelete = (key: string): boolean => {
  const { store, stats } = state();
  const had = store.delete(key);
  if (had) stats.gone = (stats.gone || 0) + 1;
  return had;
};

/** On-demand invalidation: keeps the value as a fallback, the next read fetches before it answers. */
export const memExpire = (...keys: string[]): number => {
  const { store } = state();
  let n = 0;
  for (const key of keys) {
    const entry = store.get(key);
    if (entry) {
      entry.expired = true;
      entry.retryAt = undefined;
      n += 1;
    }
  }
  return n;
};

/** Callers get their own copy: a render that sorts or patches the list must not change what the next one reads
 * (with Redis every read was a fresh JSON parse). */
export const cloneValue = <T>(value: T): T => {
  if (value === null || typeof value !== "object") return value;
  try {
    return typeof structuredClone === "function"
      ? structuredClone(value)
      : (JSON.parse(JSON.stringify(value)) as T);
  } catch {
    return value;
  }
};

export const memSnapshot = () => {
  const { store, inflight, stats, upstreamFailures } = state();
  const now = Date.now();
  const groups: Record<string, { keys: number; oldestSec: number }> = {};
  for (const [key, entry] of store.entries()) {
    // Group per-slug keys by their prefix so the answer stays small.
    const group = key.replace(/[_-][^_]*$/, "") || key;
    const g = (groups[group] ??= { keys: 0, oldestSec: 0 });
    g.keys += 1;
    g.oldestSec = Math.max(g.oldestSec, Math.round((now - entry.updatedAt) / 1000));
  }
  return {
    entries: store.size,
    inflight: inflight.size,
    upstreamFailures,
    uptimeSec: Math.round((now - stats.since) / 1000),
    stats,
    groups,
  };
};
