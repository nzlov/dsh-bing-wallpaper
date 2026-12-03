import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { createSharedLoad } from '../src/client/wallpaper/shared-load.js';

function rejectsPromptly(promise, reason) {
  return assert.rejects(Promise.race([promise, setImmediate('still pending')]), error => error === reason);
}

test('synchronous cancellation of the first consumer aborts transport and frees the key', async () => {
  const consumer = new AbortController();
  const cancelled = new DOMException('Cancelled by loader', 'AbortError');
  const first = Promise.withResolvers();
  let calls = 0, transport;
  const shared = createSharedLoad((_key, signal) => {
    if (++calls === 1) {
      transport = signal;
      consumer.abort(cancelled);
      return first.promise;
    }
    return 'retried';
  });

  try {
    await rejectsPromptly(shared('image', consumer.signal), cancelled);
    assert.equal(getEventListeners(consumer.signal, 'abort').length, 0);
    assert.equal(transport.aborted, true);
    assert.equal(await shared('image', new AbortController().signal), 'retried');
    assert.equal(calls, 2);
  } finally {
    first.resolve();
  }
});

test('a consumer cancelled inside the loader leaves a reentrant consumer attached', async () => {
  const consumer = new AbortController();
  const remaining = new AbortController();
  const cancelled = new DOMException('Cancelled by loader', 'AbortError');
  const response = Promise.withResolvers();
  let calls = 0, transport, other;
  const shared = createSharedLoad((key, signal) => {
    calls++;
    transport = signal;
    other = shared(key, remaining.signal).then(value => value, error => error);
    consumer.abort(cancelled);
    return response.promise;
  });

  await rejectsPromptly(shared('image', consumer.signal), cancelled);
  assert.equal(getEventListeners(consumer.signal, 'abort').length, 0);
  assert.equal(calls, 1);
  assert.equal(transport.aborted, false);
  assert.equal(getEventListeners(remaining.signal, 'abort').length, 1);
  response.resolve('shared result');
  assert.equal(await other, 'shared result');
  assert.equal(getEventListeners(remaining.signal, 'abort').length, 0);
});

for (const [name, settleLate] of [
  ['remaining waiters share a replacement when another waiter aborts', null],
  ['a late old resolution cannot evict its replacement', 'resolve'],
  ['a late old rejection is handled and cannot evict its replacement', 'reject'],
]) {
  test(name, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const old = Promise.withResolvers();
    const replacement = Promise.withResolvers();
    const original = new AbortController();
    const next = new AbortController(), later = new AbortController();
    const signals = [];
    const shared = createSharedLoad((_key, signal) => {
      signals.push(signal);
      return signals.length === 1 ? old.promise : replacement.promise;
    }, { waitForAbort: true, abortWaitMs: 25 });

    const obsolete = shared('image', original.signal);
    original.abort();
    await assert.rejects(obsolete, { name: 'AbortError' });
    assert.equal(signals[0].aborted, true);

    const first = shared('image', next.signal);
    t.mock.timers.tick(24);
    const second = shared('image', later.signal);
    const cancelledWaiter = new AbortController();
    const cancelled = shared('image', cancelledWaiter.signal);
    cancelledWaiter.abort();
    await assert.rejects(cancelled, error => error === cancelledWaiter.signal.reason);
    assert.equal(getEventListeners(cancelledWaiter.signal, 'abort').length, 0);
    assert.equal(signals.length, 1);
    t.mock.timers.tick(1);
    assert.equal(signals.length, 2);

    if (settleLate === 'resolve') {
      old.resolve('obsolete result');
      await setImmediate();
    } else if (settleLate === 'reject') {
      const unhandled = [];
      const onUnhandled = reason => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      t.after(() => process.off('unhandledRejection', onUnhandled));
      old.reject(new Error('Old transport failed after cancellation'));
      await setImmediate();
      assert.deepEqual(unhandled, []);
    }
    const third = shared('image', new AbortController().signal);
    assert.equal(signals.length, 2);
    replacement.resolve('replacement result');
    assert.deepEqual(await Promise.all([first, second, third]), Array(3).fill('replacement result'));
    for (const consumer of [next, later]) assert.equal(getEventListeners(consumer.signal, 'abort').length, 0);
  });
}

test('cancelling a waiting consumer clears its timer and listener immediately', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = Promise.withResolvers();
  const original = new AbortController(), waiting = new AbortController();
  let calls = 0;
  const shared = createSharedLoad(() => ++calls === 1 ? old.promise : 'replacement result',
    { waitForAbort: true, abortWaitMs: 25 });

  const obsolete = shared('image', original.signal);
  original.abort();
  await assert.rejects(obsolete, { name: 'AbortError' });
  const request = shared('image', waiting.signal);
  assert.equal(getEventListeners(waiting.signal, 'abort').length, 1);

  waiting.abort();
  assert.equal(getEventListeners(waiting.signal, 'abort').length, 0);
  await rejectsPromptly(request, waiting.signal.reason);
  t.mock.timers.tick(25);

  const next = shared('image', new AbortController().signal);
  assert.equal(calls, 1, 'the cancelled waiter did not evict the old load');
  old.resolve();
  assert.equal(await Promise.race([next, setImmediate('still pending')]), 'replacement result');
  assert.equal(calls, 2);
});

test('synchronous loader errors release consumers and allow retries', async () => {
  const consumer = new AbortController();
  const failure = new Error('Loader failed');
  let calls = 0;
  const shared = createSharedLoad(() => {
    if (++calls === 1) throw failure;
    return 'retried';
  });

  await rejectsPromptly(shared('image', consumer.signal), failure);
  assert.equal(getEventListeners(consumer.signal, 'abort').length, 0);
  assert.equal(await shared('image', consumer.signal), 'retried');
});
