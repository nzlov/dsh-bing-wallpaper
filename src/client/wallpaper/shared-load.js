export function createSharedLoad(load, { waitForAbort = false, abortWaitMs = 250 } = {}) {
  const pending = new Map();

  function release(key, entry) {
    if (pending.get(key) === entry) pending.delete(key);
    for (const resume of entry.waiters ?? []) resume();
  }

  return function consume(key, signal, options) {
    if (signal.aborted) return Promise.reject(signal.reason);
    let entry = pending.get(key);
    if (entry?.controller.signal.aborted) {
      // Give the transport time to finish aborting before releasing all waiters together.
      const waiters = entry.waiters ??= new Set();
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          waiters.delete(resume);
        };
        const abort = () => {
          cleanup();
          reject(signal.reason);
        };
        const resume = () => {
          cleanup();
          resolve(consume(key, signal, options));
        };
        const timer = setTimeout(() => release(key, entry), abortWaitMs);
        waiters.add(resume);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    let start;
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, consumers: 0 };
      // Publish the task and register the first consumer before calling the loader.
      entry.task = new Promise((resolve, reject) => {
        start = () => {
          try {
            resolve(load(key, controller.signal, options));
          } catch (error) {
            reject(error);
          }
        };
      }).finally(() => release(key, entry));
      pending.set(key, entry);
    }

    entry.consumers++;
    const waiting = new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        signal.removeEventListener('abort', abort);
        entry.consumers--;
        settle(value);
      };
      const abort = () => {
        finish(reject, signal.reason);
        if (entry.consumers !== 0) return;
        // A consumer mounted in the same turn can take over this request.
        queueMicrotask(() => {
          if (entry.consumers === 0 && pending.get(key) === entry) {
            if (!waitForAbort) pending.delete(key);
            entry.controller.abort();
          }
        });
      };
      signal.addEventListener('abort', abort, { once: true });
      entry.task.then(
        value => { if (!signal.aborted) finish(resolve, value); },
        error => { if (!signal.aborted) finish(reject, error); },
      );
    });
    start?.();
    return waiting;
  };
}
