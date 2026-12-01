
const WINDOW_MS = 60_000;

const LIMITS: [prefix: string, max: number][] = [
  ["/api/hls", 600],
  ["/api/resolve", 20],
  // Each call resolves every provider for one title, so it is the costliest route.
  ["/api/sources", 20],
  ["/api/search", 30],
  ["/api/mobile", 60],
  // Audio sync decodes minutes of audio; match it before the broader /api/subtitles rule.
  ["/api/subtitles/sync", 3],
  // Each uncached title asks several providers for their subtitle lists.
  ["/api/subtitles", 20],
];
const DEFAULT_LIMIT = 60;

const MAX_BUCKETS = 10_000;
// A full map sweep per new client would hand an IP flood an O(n) scan on the
// event loop for every request; throttle it to one sweep per second.
const SWEEP_INTERVAL_MS = 1_000;

const hits = new Map<string, { count: number; resetAt: number }>();
let sweptAt = 0;

export function bucketFor(pathname: string): [string, number] {
  return LIMITS.find(([prefix]) => pathname.startsWith(prefix)) ?? ["/api", DEFAULT_LIMIT];
}

/** Seconds until the caller's window resets, for `Retry-After` responses. */
export function retryAfterSeconds(ip: string, pathname: string): number {
  const entry = hits.get(`${ip}:${bucketFor(pathname)[0]}`);
  if (!entry) return 0;
  return Math.max(0, Math.ceil((entry.resetAt - Date.now()) / 1000));
}

// Trust only the rightmost x-forwarded-for entry appended by our reverse proxy.
// Earlier entries and other client-supplied IP headers are spoofable.
export function clientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",") ?? [];
  return forwarded[forwarded.length - 1]?.trim() || "unknown";
}

export function isRateLimited(ip: string, pathname: string): boolean {
  const now = Date.now();
  const [bucket, max] = bucketFor(pathname);
  const key = `${ip}:${bucket}`;
  const entry = hits.get(key);

  if (!entry || now > entry.resetAt) {
    // Sweep expired windows and cap the map so a flood of IPs cannot grow memory.
    // Per-instance: multiple servers each enforce their own window.
    if (now - sweptAt > SWEEP_INTERVAL_MS) {
      sweptAt = now;
      for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
    }
    while (hits.size >= MAX_BUCKETS) {
      const oldest = hits.keys().next();
      if (oldest.done) break;
      hits.delete(oldest.value);
    }
    hits.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }

  entry.count++;
  return entry.count > max;
}
