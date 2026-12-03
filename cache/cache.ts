import { env } from "process";
import { getArray, getItem, setArray } from "./redis";
import { isRedisAvailable, redisGet, redisSet } from "./redisClient";
import {
  cloneValue,
  memDelete,
  memGet,
  memInflight,
  memSet,
  memStats,
  upstreamFailureCount,
} from "./memoryCache";

// After a failed background refresh the stale value is served for this long before the next attempt.
const REFRESH_BACKOFF_MS = 30_000;

// Redis is off (prod: USE_REDIS=false): the same stale-while-revalidate contract on a Map in this process.
//   fresh entry    → answer from memory;
//   stale entry    → answer from memory, refresh in the background (one request per key at a time);
//   expired entry  → (/api/revalidate) fetch first, fall back to the old value when the fetch fails;
//   no entry       → fetch; concurrent renders that need the same key share one request.
// An answer is stored only when no upstream request failed while it was being fetched: the fetchers answer
// `null` / partial data instead of throwing, and such an answer must not stay in memory for an hour.
// `null` itself is never stored. For a per-record key (`goneOnNull`) a `null` that arrived while nothing upstream
// failed means the record is gone (exchanger moved to draft, maker or article removed): the cached copy is
// dropped, otherwise an unlisted exchanger kept its page until the next front restart (2026-12-03).
async function memoryCachedFetch<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  accepted: (data: T, prev: T | null) => boolean,
  goneOnNull = false
): Promise<T> {
  const stats = memStats();
  const inflight = memInflight();

  const load = (prev: T | null): Promise<T> => {
    const running = inflight.get(key) as Promise<T> | undefined;
    if (running) {
      stats.joined += 1;
      return running;
    }
    const failuresBefore = upstreamFailureCount();
    const request = Promise.resolve()
      .then(fetcher)
      .then((data) => {
        const clean = upstreamFailureCount() === failuresBefore;
        if (clean && accepted(data, prev)) {
          memSet(key, data);
        } else {
          stats.notStored += 1;
          if (clean && goneOnNull && (data === null || data === undefined)) memDelete(key);
        }
        return data;
      })
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, request);
    return request;
  };

  const entry = memGet(key);
  if (!entry) {
    stats.misses += 1;
    return cloneValue(await load(null));
  }

  const prev = entry.data as T;
  // `memSet` replaces the entry object, so the same object after a load means nothing new was stored.
  const refreshed = () => memGet(key) !== entry;

  if (entry.expired) {
    let fresh: T | null = null;
    try {
      fresh = await load(prev);
    } catch (err) {
      console.error(`refresh on demand failed for key "${key}":`, (err as Error)?.message || err);
    }
    const now = memGet(key);
    if (now && now !== entry) {
      stats.refreshOk += 1;
      return cloneValue(now.data as T);
    }
    if (!now) {
      // The entry was dropped by this refresh: the upstream answered «no such record».
      stats.refreshOk += 1;
      return fresh as T;
    }
    // Upstream is failing: keep the old value, go back to background refreshes.
    stats.refreshFailed += 1;
    entry.expired = false;
    entry.updatedAt = 0;
    entry.retryAt = Date.now() + REFRESH_BACKOFF_MS;
    return cloneValue(prev);
  }

  const isStale = ttlSeconds > 0 && Date.now() - entry.updatedAt > ttlSeconds * 1000;
  if (!isStale) {
    stats.hits += 1;
    return cloneValue(prev);
  }

  stats.staleHits += 1;
  const mayRetry = !entry.retryAt || Date.now() >= entry.retryAt;
  if (mayRetry && !inflight.has(key)) {
    const failed = (err?: unknown) => {
      stats.refreshFailed += 1;
      entry.retryAt = Date.now() + REFRESH_BACKOFF_MS;
      if (err) console.error(`SWR refresh failed for key "${key}":`, (err as Error)?.message || err);
    };
    load(prev)
      .then(() => (refreshed() ? void (stats.refreshOk += 1) : failed()))
      .catch(failed);
  }
  return cloneValue(prev);
}

export type CachedFetchOptions<T> = {
  /** Return false to keep the previous cached value instead of storing `data`
   * (e.g. a list that suddenly shrank while the upstream was reloading). */
  accept?: (data: T, prev: T | null) => boolean;
  /** Per-record keys: a `null` answer with no upstream failure means the record no longer exists, so the
   * cached copy is removed instead of being served until the process restarts. */
  goneOnNull?: boolean;
};

export async function cachedFetch<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T>,
  options: CachedFetchOptions<T> = {}
): Promise<T> {
  const accepted = (data: T, prev: T | null) => {
    if (data === null || data === undefined) return false;
    if (options.accept && !options.accept(data, prev)) {
      console.warn(`cachedFetch: rejected a suspicious answer for key "${key}", keeping the previous value`);
      return false;
    }
    return true;
  };
  if (!isRedisAvailable() && env.NODE_ENV !== "development") {
    return memoryCachedFetch(key, ttlSeconds, fetcher, accepted, options.goneOnNull === true);
  }

  let cached: { data: T; updatedAt: number } | null = null;

  cached = await redisGet<{ data: T; updatedAt: number }>(key);

  if (cached && env.NODE_ENV !== "development") {
    const isStale =
      ttlSeconds > 0 && Date.now() - cached.updatedAt > ttlSeconds * 1000;

    if (isStale) {
      // Refresh in background
      const prev = cached.data;
      fetcher()
        .then((data) => {
          if (accepted(data, prev)) {
            return redisSet(key, { data, updatedAt: Date.now() });
          }
        })
        .catch((err) =>
          console.error(`SWR refresh failed for key "${key}":`, err)
        );
    }

    return cached.data;
  }

  // No cache → fetch synchronously
  const data = await fetcher();

  if (accepted(data, null)) {
    void redisSet(key, { data, updatedAt: Date.now() });
  }

  return data;
}

/**
 * Add one or more paths to the sitemap:paths key in Redis
 */
type StaticPath = {
  params: { [key: string]: string };
  locale?: string;
};

type AddPathsOptions = {
  basePath?: string;
  includeLocale?: boolean;
};

function buildPath(p: StaticPath, options?: AddPathsOptions) {
  const basePath = options?.basePath
    ? `/${options.basePath}`.replace(/\/+/g, "/").replace(/\/$/, "")
    : "";
  const locale =
    options?.includeLocale && p.locale
      ? `/${encodeURIComponent(p.locale)}`
      : "";
  const segments = Object.values(p.params)
    .map((segment) => encodeURIComponent(segment))
    .join("/");

  const path = `${locale}${basePath}/${segments}`.replace(/\/+/g, "/");
  return path.endsWith("/") && path !== "/" ? path.slice(0, -1) : path;
}

export async function addPathsToSitemap(
  paths: StaticPath | StaticPath[],
  options?: AddPathsOptions
) {
  const key = "sitemap:paths";
  const normalized = Array.isArray(paths) ? paths : [paths];

  // Convert objects to URL paths
  const stringPaths = normalized.map((p) => buildPath(p, options));
  // Remove legacy entries that were stored without a basePath
  const legacyPaths =
    options?.basePath && options.basePath.length
      ? normalized.map((p) => buildPath(p))
      : [];

  try {
    const cached = await redisGet<{ data: string[]; updatedAt: number }>(key);
    const existing =
      (cached?.data || []).filter((p) => !legacyPaths.includes(p));

    // Merge and deduplicate
    const merged = Array.from(new Set([...existing, ...stringPaths]));

    await redisSet(key, { data: merged, updatedAt: Date.now() });
    console.log(
      `Added ${stringPaths.length} path(s) to sitemap. Total now: ${merged.length}`
    );
  } catch (err) {
    console.error(`Failed to add paths to sitemap:`, err);
  }
}
export async function addHeadersToSearchIndex(
  entries:
    | { slug: string; header?: string; wordsToSearchFrom?: string }
    | { slug: string; header?: string; wordsToSearchFrom?: string }[]
) {
  const key = "search:index";
  const locale = "ru";
  const normalizedEntries = Array.isArray(entries) ? entries : [entries];

  try {
    const cached = await redisGet<{ data: any[]; updatedAt: number }>(key);
    const existing = cached?.data || [];

    // Map existing entries by locale/slug for fast deduplication
    const mergedMap = new Map(
      existing.map((e) => [`${e.locale || ""}/${e.slug}`, e])
    );

    for (const entry of normalizedEntries) {
      const newKey = `${locale}/${entry.slug}`;
      const cleanedWords = cleanWords(
        entry.wordsToSearchFrom || entry.header || ""
      );

      const newValue = {
        ...entry,
        locale,
        wordsToSearchFrom: cleanedWords,
      };

      // Skip duplicates (same normalized cleaned words)
      const alreadyExists = Array.from(mergedMap.values()).some(
        (e) =>
          normalizeText(e.wordsToSearchFrom) === normalizeText(cleanedWords)
      );

      if (!alreadyExists) {
        mergedMap.set(newKey, newValue);
      }
    }

    const merged = Array.from(mergedMap.values());

    await redisSet(key, { data: merged, updatedAt: Date.now() });
  } catch (err) {
    console.error(`❌ Failed to add headers to search index:`, err);
  }
}

function normalizeText(str: string): string {
  return str
    ?.toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function cleanWords(str: string): string {
  if (!str) return "";

  // remove "undefined" or "null" and extra spaces
  const cleaned = str
    .replace(/\b(undefined|null)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  // split into words, remove duplicates (case-insensitive)
  const uniqueWords = Array.from(
    new Set(cleaned.split(/\s+/).map((w) => w.toLowerCase()))
  );

  return uniqueWords.join(" ");
}

//...
export async function cachedArrayFetch<T>(
  key: string,
  ttlSeconds: number,
  fetcher: () => Promise<T[]>,
  toKey: (item: T) => string
): Promise<T[]> {
  let cachedSlugs: string[] = [];

  try {
    cachedSlugs = ((await getArray(key)) || []) as any;
  } catch (err) {
    console.error(`Redis GET (array) failed for "${key}":`, err);
  }

  if (cachedSlugs.length && process.env.NODE_ENV !== "development") {
    const metaRaw = (await redisGet<string>(`${key}:__meta`)) ?? null;
    let updatedAt = 0;

    if (metaRaw) {
      try {
        updatedAt = JSON.parse(metaRaw).updatedAt ?? 0;
      } catch {
        updatedAt = 0;
      }
    }

    const isStale =
      ttlSeconds > 0 && Date.now() - updatedAt > ttlSeconds * 1000;

    if (isStale) {
      fetcher()
        .then(async (data) => {
          await setArray(key, data, toKey, ttlSeconds);
          await redisSet(
            `${key}:__meta`,
            JSON.stringify({ updatedAt: Date.now() })
          );
        })
        .catch((err) =>
          console.error(`SWR refresh (array) failed for "${key}":`, err)
        );
    }

    // Return hydrated objects instead of just slugs
    return Promise.all(cachedSlugs.map((slug) => getItem<T>(key, slug))).then(
      (items) => items.filter(Boolean) as T[]
    );
  }

  const data = await fetcher();

  if (data.length > 0) {
    await setArray(key, data, toKey, ttlSeconds);
    await redisSet(`${key}:__meta`, JSON.stringify({ updatedAt: Date.now() }));
  }

  return data;
}
