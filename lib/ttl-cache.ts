// Concurrent callers for a key share one upstream request.
// Cache state is per instance and lost on restart.
// A failed load is served for failureTtlMs so a dead provider is not
// re-attacked by every request while it is down.
type Entry<T> = { value: Promise<T>; expiresAt: number };

type TtlCache<T> = {
  get(key: string, load: () => Promise<T>): Promise<T>;
  clear(): void;
  delete(key: string): void;
};

export function createTtlCache<T>(ttlMs: number, maxEntries = 500, failureTtlMs = 0): TtlCache<T> {
  const entries = new Map<string, Entry<T>>();

  function prune(now: number) {
    for (const [key, entry] of entries) if (now > entry.expiresAt) entries.delete(key);
    // Map iterates in insertion order, so the leftovers drop oldest first.
    for (const key of entries.keys()) {
      if (entries.size < maxEntries) break;
      entries.delete(key);
    }
  }

  return {
    get(key, load) {
      const now = Date.now();
      const hit = entries.get(key);
      if (hit && now < hit.expiresAt) return hit.value;

      const value = load();
      // A failed lookup fails fast for the failure window instead of retrying
      // the whole upstream chain on every request.
      value.catch(() => {
        const entry = entries.get(key);
        if (entry?.value === value) entry.expiresAt = Math.min(entry.expiresAt, Date.now() + failureTtlMs);
      });
      if (entries.size >= maxEntries) prune(now);
      entries.set(key, { value, expiresAt: now + ttlMs });
      return value;
    },
    clear() {
      entries.clear();
    },
    delete(key: string) {
      entries.delete(key);
    },
  };
}
