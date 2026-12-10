import { createSharedLoad } from './shared-load.js';

const loaders = new WeakMap();
const DEFAULT_POLL_INTERVAL_MS = 5000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const HTTP_DATE = /^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[a-z]+, \d{2}-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i;

function retryAfterMs(header) {
  const value = header?.trim();
  if (!value) return;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
  if (!HTTP_DATE.test(value)) return;
  const date = Date.parse(/ GMT$/i.test(value) ? value : value + ' GMT');
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_AFTER_MS);
}

function discardResponseBody(response) {
  // Body cancellation can hang independently of the HTTP response.
  try { void Promise.resolve(response.body?.cancel()).catch(() => {}); }
  catch { /* The body may already be closed. */ }
}

function waitForPoll(delay, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export class ParallaxDataError extends Error {
  constructor({ status, retryAfter, cause } = {}) {
    super(status === undefined ? 'Parallax data request failed' : `Parallax data HTTP ${status}`, { cause });
    this.name = 'ParallaxDataError';
    this.status = status;
    this.retryAfterMs = retryAfterMs(retryAfter);
    // The endpoints return 501 when the server model has not been configured.
    this.retryable = status === undefined || status === 404 || status === 408 || status === 429
      || (status >= 500 && status < 600 && status !== 501);
  }
}

export function loadParallaxData(url, signal, fetchImpl = globalThis.fetch, priority) {
  let load = loaders.get(fetchImpl);
  if (!load) {
    load = createSharedLoad(async (url, signal, priority) => {
      try {
        for (;;) {
          signal.throwIfAborted();
          const response = await fetchImpl(url, { credentials: 'same-origin', signal, priority });
          if (response.status === 202) {
            const delay = retryAfterMs(response.headers?.get('Retry-After')) || DEFAULT_POLL_INTERVAL_MS;
            discardResponseBody(response);
            await waitForPoll(delay, signal);
            continue;
          }
          if (!response.ok) {
            const error = new ParallaxDataError({ status: response.status, retryAfter: response.headers?.get('Retry-After') });
            discardResponseBody(response);
            throw error;
          }
          const bytes = await response.arrayBuffer();
          return { bytes, headers: response.headers };
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ParallaxDataError) throw error;
        throw new ParallaxDataError({ cause: error });
      }
    }, { waitForAbort: true });
    loaders.set(fetchImpl, load);
  }
  return load(url, signal, priority);
}
