import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { loadParallaxData, ParallaxDataError } from '../src/client/wallpaper/parallax-data.js';

const depthUrl = '/bing-daily-theme/api/depth?id=OHR.Test_1920x1080.jpg';
const sceneUrl = '/bing-daily-theme/api/scene?v=3&resolution=4k&id=OHR.Test_1920x1080.jpg';
const signal = () => new AbortController().signal;

function generatingResponse(retryAfter) {
  return Response.json({ status: 'generating' }, {
    status: 202,
    headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
  });
}

test('scene polling waits for Retry-After and returns only the completed scene', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-03T08:00:00Z') });
  const pending = [
    generatingResponse('2'),
    generatingResponse('Thu, 03 Dec 2026 08:00:05 GMT'),
    generatingResponse('0'),
    generatingResponse(),
  ];
  const pendingReads = pending.map(response => t.mock.method(response, 'arrayBuffer'));
  const scene = new Response(new Uint8Array([1, 2, 3]), {
    headers: { 'x-bdt-scene-width': '3840' },
  });
  const responses = [...pending, scene];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const request = loadParallaxData(sceneUrl, signal(), fetchImpl);

  for (const [index, delay] of [2000, 3000, 5000, 5000].entries()) {
    await setImmediate();
    t.mock.timers.tick(delay - 1);
    await setImmediate();
    assert.equal(fetchImpl.mock.callCount(), index + 1);
    t.mock.timers.tick(1);
  }
  await setImmediate();
  assert.equal(fetchImpl.mock.callCount(), 5);
  const result = await request;
  assert.deepEqual(new Uint8Array(result.bytes), new Uint8Array([1, 2, 3]));
  assert.equal(result.headers, scene.headers);
  for (const read of pendingReads) assert.equal(read.mock.callCount(), 0);
  assert.ok(pending.every(response => response.bodyUsed));
});

test('scene polling is shared and retains the initial request priority', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const responses = [generatingResponse('5'), new Response('render data')];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const prefetch = new AbortController();
  const first = loadParallaxData(sceneUrl, prefetch.signal, fetchImpl, 'low');
  await setImmediate();
  const renderer = loadParallaxData(sceneUrl, signal(), fetchImpl);
  const another = loadParallaxData(sceneUrl, signal(), fetchImpl);
  prefetch.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(fetchImpl.mock.callCount(), 1);

  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(fetchImpl.mock.callCount(), 2);
  assert.equal(await renderer, await another);
  const [[firstUrl, firstOptions], [nextUrl, nextOptions]] = fetchImpl.mock.calls.map(call => call.arguments);
  assert.equal(firstUrl, sceneUrl);
  assert.equal(nextUrl, sceneUrl);
  assert.equal(nextOptions.credentials, 'same-origin');
  assert.equal(firstOptions.priority, 'low');
  assert.equal(nextOptions.priority, 'low');
  assert.equal(firstOptions.signal, nextOptions.signal);
  assert.equal(nextOptions.signal.aborted, false);
});

test('scene polling stops when every consumer aborts and a later load can start', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const responses = [generatingResponse('5'), new Response('render data')];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const first = new AbortController(), second = new AbortController();
  const a = loadParallaxData(sceneUrl, first.signal, fetchImpl);
  const b = loadParallaxData(sceneUrl, second.signal, fetchImpl);
  await setImmediate();

  first.abort();
  second.abort();
  await Promise.all([
    assert.rejects(a, error => error === first.signal.reason),
    assert.rejects(b, error => error === second.signal.reason),
  ]);
  assert.equal(fetchImpl.mock.calls[0].arguments[1].signal.aborted, true);
  assert.equal(fetchImpl.mock.callCount(), 1);

  const replacement = loadParallaxData(sceneUrl, signal(), fetchImpl);
  await setImmediate();
  assert.equal(fetchImpl.mock.callCount(), 2);
  assert.equal(new TextDecoder().decode((await replacement).bytes), 'render data');
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(fetchImpl.mock.callCount(), 2);
});

test('a genuine HTTP failure ends scene polling and preserves retry information', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failure = new Response('temporarily unavailable', {
    status: 503, headers: { 'Retry-After': '9' },
  });
  const responses = [generatingResponse('5'), failure];
  const fetchImpl = t.mock.fn(async () => responses.shift());
  const request = loadParallaxData(sceneUrl, signal(), fetchImpl);
  const rejection = assert.rejects(request, {
    name: 'ParallaxDataError', status: 503, retryAfterMs: 9000, retryable: true,
  });
  // Observe an early failure while letting the timer advance.
  void rejection.catch(() => {});
  await setImmediate();

  t.mock.timers.tick(5000);
  await setImmediate();
  assert.equal(fetchImpl.mock.callCount(), 2);
  await rejection;
  assert.equal(failure.bodyUsed, true);
  t.mock.timers.tick(30000);
  assert.equal(fetchImpl.mock.callCount(), 2);
});

test('parallax HTTP failures retain their status and bounded Retry-After delay', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  for (const [status, header, delay, retryable] of [
    [503, ' 5 ', 5000, true],
    [404, null, undefined, true],
    [408, '0', 0, true],
    [500, '9999999999999999999999', 300000, true],
    [504, 'Thu, 03 Dec 2026 08:00:07 GMT', 7000, true],
    [429, 'Thursday, 03-Dec-26 08:00:07 GMT', 7000, true],
    [503, 'Thu Dec  3 08:00:07 2026', 7000, true],
    [503, 'Thu, 03 Dec 2026 08:06:00 GMT', 300000, true],
    [503, 'Thu, 03 Dec 2026 07:59:59 GMT', 0, true],
    [503, '-1', undefined, true],
    [503, '1.5', undefined, true],
    [503, 'tomorrow', undefined, true],
    [403, '30', 30000, false],
    [501, null, undefined, false],
  ]) {
    let cancelled = false;
    const fetchImpl = async () => ({
      ok: false, status, headers: new Headers(header === null ? {} : { 'Retry-After': header }),
      body: { async cancel() { cancelled = true; throw new Error('Body already closed'); } },
    });
    await assert.rejects(loadParallaxData(depthUrl, signal(), fetchImpl), {
      name: 'ParallaxDataError', status, retryAfterMs: delay, retryable,
    }, String(header));
    assert.equal(cancelled, true);
  }
});

test('a synchronous response body cancellation failure preserves the HTTP error', async () => {
  let cancels = 0;
  const fetchImpl = async () => ({
    ok: false, status: 503, headers: new Headers({ 'Retry-After': '5' }),
    body: { cancel() { cancels++; throw new Error('Body already closed'); } },
  });

  await assert.rejects(loadParallaxData(depthUrl, signal(), fetchImpl), {
    name: 'ParallaxDataError', message: 'Parallax data HTTP 503', status: 503, retryAfterMs: 5000, retryable: true,
  });
  assert.equal(cancels, 1);
});

test('a stuck response body cancellation does not delay a retryable HTTP error', async () => {
  const cancellation = Promise.withResolvers();
  let cancels = 0;
  const fetchImpl = async () => ({
    ok: false, status: 503, headers: new Headers({ 'Retry-After': '5' }),
    body: { cancel() { cancels++; return cancellation.promise; } },
  });

  const request = loadParallaxData(depthUrl, signal(), fetchImpl);
  await assert.rejects(Promise.race([request, setImmediate('still pending')]), {
    name: 'ParallaxDataError', status: 503, retryAfterMs: 5000, retryable: true,
  });
  assert.equal(cancels, 1);
});

test('parallax read and transport failures retry while consumer cancellation preserves its reason', async () => {
  const timeout = new DOMException('Request timed out', 'TimeoutError');
  const network = new TypeError('Body download failed');
  for (const [fetchImpl, cause] of [
    [async () => { throw timeout; }, timeout],
    [async () => ({ ok: true, async arrayBuffer() { throw network; } }), network],
  ]) {
    await assert.rejects(loadParallaxData(depthUrl, signal(), fetchImpl),
      error => error instanceof ParallaxDataError && error.retryable && error.status === undefined && error.cause === cause);
  }

  const controller = new AbortController();
  const incoming = Promise.withResolvers();
  const request = loadParallaxData(depthUrl, controller.signal, async () => incoming.promise);
  controller.abort();
  incoming.reject(controller.signal.reason);
  await assert.rejects(request, error => error === controller.signal.reason);
});

for (const [mode, url] of [['depth', depthUrl], ['scene', sceneUrl]]) {
  test('aborted ' + mode + ' transport settles before its single replacement', async () => {
    const oldRequest = Promise.withResolvers(), replacement = Promise.withResolvers();
    const activeSignals = [];
    const fetchImpl = (_url, { signal }) => {
      activeSignals.push(signal);
      return activeSignals.length === 1 ? oldRequest.promise : replacement.promise;
    };
    const first = new AbortController();
    const a = loadParallaxData(url, first.signal, fetchImpl, 'low');
    first.abort();
    await assert.rejects(a, { name: 'AbortError' });
    assert.equal(activeSignals[0].aborted, true);

    const obsolete = new AbortController();
    const b = loadParallaxData(url, obsolete.signal, fetchImpl);
    const c = loadParallaxData(url, signal(), fetchImpl, 'low');
    const d = loadParallaxData(url, signal(), fetchImpl);
    obsolete.abort();
    await assert.rejects(b, { name: 'AbortError' });
    assert.equal(activeSignals.length, 1);
    oldRequest.reject(activeSignals[0].reason);
    replacement.resolve(new Response('render data'));
    assert.deepEqual((await c).bytes, (await d).bytes);
    assert.equal(activeSignals.length, 2);
  });
}
