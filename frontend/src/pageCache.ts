/**
 * In-memory page caches that make returning to a page instant.
 *
 * Everything here belongs to the signed-in account: `clearPageCaches()` runs on
 * every sign-in change so one account's data is never shown to the next.
 */
const clearers = new Set<() => void>();

/** Register a cache so `clearPageCaches()` empties it too. */
export function registerPageCache(clear: () => void) { clearers.add(clear); }

/** Forget every cached page and response. */
export function clearPageCaches() { for (const clear of clearers) clear(); }

/** Insert as most recent, dropping the oldest entries beyond `max`. */
export function remember<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key); map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as string);
}

/** Loaded batch pages (batch, log events, cursor), the last few only. */
const BATCHES_MAX = 5;
const batches = new Map<string, unknown>();
registerPageCache(() => batches.clear());
export function rememberBatchPage<V>(id: string, value: V) { remember(batches, id, value, BATCHES_MAX); }
export function recallBatchPage<V>(id: string | undefined): V | null { return id ? (batches.get(id) as V | undefined) ?? null : null; }
