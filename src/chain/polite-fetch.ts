// WhatsOnChain answers HTTP 429 above a few requests per second. This fetch spaces requests out and
// retries reads after 429, 5xx or a network error. Only GETs are repeated; a POST is sent once.
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function politeFetch(o: { fetch?: FetchLike; gapMs?: number; attempts?: number; backoffMs?: number } = {}): FetchLike {
  const inner: FetchLike = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  const { gapMs = 500, attempts = 6, backoffMs = 2_000 } = o;
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  let queue: Promise<unknown> = Promise.resolve();
  const turn = (): Promise<unknown> => (queue = queue.then(() => sleep(gapMs)));
  return async (url, init) => {
    const reads = (init?.method ?? 'GET').toUpperCase() === 'GET';
    for (let n = 1; ; n++) {
      await turn();
      const last = !reads || n >= attempts;
      try {
        const res = await inner(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(30_000) });
        if (last || (res.status !== 429 && res.status < 500)) return res;
      } catch (e) {
        if (last) throw e;
      }
      await sleep(backoffMs * n);
    }
  };
}
