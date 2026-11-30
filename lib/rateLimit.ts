// Best-effort login throttle. Serverless instances do not share memory, so this
// slows down guessing against one warm instance; it is not a global limit.
const MAX_FAILS = 8;
const WINDOW_MS = 15 * 60 * 1000;
const hits = new Map<string, { n: number; first: number }>();

function prune(now: number) {
  if (hits.size < 500) return;
  for (const [k, v] of hits) if (now - v.first > WINDOW_MS) hits.delete(k);
}

/** Seconds the caller must wait, or 0 if allowed. */
export function loginBlocked(key: string, now = Date.now()): number {
  const h = hits.get(key);
  if (!h) return 0;
  if (now - h.first > WINDOW_MS) { hits.delete(key); return 0; }
  return h.n >= MAX_FAILS ? Math.ceil((h.first + WINDOW_MS - now) / 1000) : 0;
}

export function loginFailed(key: string, now = Date.now()) {
  prune(now);
  const h = hits.get(key);
  if (!h || now - h.first > WINDOW_MS) hits.set(key, { n: 1, first: now });
  else h.n++;
}

export function loginOk(key: string) { hits.delete(key); }

export function resetRateLimit() { hits.clear(); }
