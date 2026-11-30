import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as core from '../src/client/theme/palette.js';
import { createPlugin } from '../src/client/client-main.js';
import { createAppearanceController } from '../src/client/theme/appearance.js';
import { BOOT_CACHE_KEY, BOOT_STYLE_ID, PREFERENCES_KEY, makeBootCache } from '../src/shared/boot-theme.js';

test('wallpaper and palette update independently and keep the last available layers', async t => {
  const globals = ['localStorage', 'document', 'window', 'Image'];
  const original = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const disposers = [], slots = new Map(), stored = new Map();
  t.after(() => {
    try { for (const dispose of disposers.reverse()) dispose(); }
    finally {
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  });

  const prefs = { ...core.DEFAULTS, mode: 'follow' };
  const cachedUrl = '/bing-daily-theme/api/image?id=OHR.Cached_1920x1080.jpg';
  const cachedAccent = [100, 60, 205];
  stored.set(PREFERENCES_KEY, JSON.stringify(prefs));
  stored.set(BOOT_CACHE_KEY, JSON.stringify(makeBootCache(prefs, core.makeTokens(cachedAccent), cachedUrl, cachedAccent)));
  globalThis.localStorage = {
    getItem: key => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: key => stored.delete(key),
  };
  const imageUrl = '/bing-daily-theme/api/image?id=OHR.Test_ZH-CN123_1920x1080.jpg';
  const imagePalette = Object.fromEntries(core.PALETTE_MODES.map((mode, index) =>
    [mode, [[40 + index * 10, 105, 205], [45, 170, 70], [215, 80, 45]]]));
  let metadata = { market: 'zh-CN', imageUrl, imageWidth: 256, imageHeight: 144, imagePalette };
  let paletteResponse, failDecode = false;
  let cachedBackdrop = { remove() { cachedBackdrop = null; } };
  globalThis.document = {
    createElement() { assert.fail('the image does not need a canvas for theme colours'); },
    addEventListener() {}, removeEventListener() {},
    getElementById: id => id === BOOT_STYLE_ID ? cachedBackdrop : null,
    querySelectorAll: () => [],
    documentElement: { style: { getPropertyValue: () => '', getPropertyPriority: () => '', setProperty() {} } },
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let finishDecode;
  const pendingDecode = new Promise(resolve => { finishDecode = resolve; });
  let decodes = 0;
  globalThis.Image = class {
    async decode() {
      assert.equal(this.src, metadata.imageUrl);
      decodes++;
      if (failDecode) throw new Error('broken JPEG');
      await pendingDecode;
    }
  };
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url === metadata.imageUrl.replace('/api/image?', '/api/palette?')) return paletteResponse;
    assert.ok(url.startsWith('/bing-daily-theme/api/daily'));
    assert.equal(new URL(url, 'https://dsh.test').searchParams.get('deferPalette'), '1');
    return Response.json(metadata);
  });
  const en = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'));
  const layoutEffects = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(child => child != null && child !== false) }),
    useSyncExternalStore(_subscribe, get) { return get(); },
    useState: initial => [initial(), () => {}], useMemo: make => make(), useId: () => 'test', useEffect() {},
    useRef: current => ({ current }), useLayoutEffect: effect => layoutEffects.push(effect),
  };
  const writes = [];
  const flush = () => new Promise(resolve => setImmediate(resolve));
  createPlugin(React, core, { en, zh: en }, createAppearanceController).apply({
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
    on() {},
    locale: { register() {}, bind: () => key => en[key] ?? key, subscribe: () => () => {}, getSnapshot: () => 'en' },
    slots: { inject: (_, register) => register(), register(options, component) { slots.set(options.id, component); return () => {}; } },
    theme: {
      getTheme: () => ({ preference: 'light', active: { colorScheme: 'light' } }),
      setTheme() {},
      overrideTokens(_source, tokens) { writes.push(tokens); return () => {}; },
    },
  });
  await flush();
  const bootCache = () => JSON.parse(stored.get(BOOT_CACHE_KEY));
  assert.equal(decodes, 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(writes.at(-1), core.makeTokens(imagePalette, core.DEFAULTS.strength, 'content'));
  assert.equal(bootCache().imageUrl, cachedUrl, 'a ready palette cannot cache an undecoded wallpaper');

  function commitWallpaper() {
    const view = slots.get('bing-daily-theme.wallpaper')();
    for (const effect of layoutEffects.splice(0)) {
      const dispose = effect();
      if (dispose) disposers.push(dispose);
    }
    return view;
  }
  assert.equal(commitWallpaper(), null);
  assert.ok(cachedBackdrop, 'the session has a backdrop while decoding');
  finishDecode();
  await flush();
  const wallpaper = commitWallpaper();
  assert.equal(wallpaper.type, 'style');
  assert.ok(wallpaper.children[0].includes(imageUrl));
  assert.equal(cachedBackdrop, null, 'the live style replaces the cached backdrop');
  assert.equal(bootCache().imageUrl, imageUrl);

  const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : [];
  const view = () => nodes(slots.get('bing-daily-theme')());
  for (const mode of core.PALETTE_MODES.slice(1)) {
    const screen = view();
    const choice = screen.find(node => node.props.type === 'radio' && node.props.value === mode);
    const label = screen.find(node => node.type === 'label' && node.props.htmlFor === `test-${mode}`);
    assert.ok(choice && label, `${mode} preview exists`);
    const preview = nodes(label).find(node => node.props.className === 'bdt-mini bdt-mini-light');
    assert.ok(preview, `${mode} light preview exists`);
    assert.equal(preview.props.style['--bdt-mini-brand'],
      core.makeTokens(imagePalette, core.DEFAULTS.strength, mode)['--dsw-alias-brand-primary'].light, `${mode} preview uses its own candidates`);
    choice.props.onChange();
    assert.deepEqual(writes.at(-1), core.makeTokens(imagePalette, core.DEFAULTS.strength, mode), mode);
    assert.equal(JSON.parse(stored.get(BOOT_CACHE_KEY)).paletteMode, mode);
  }
  assert.equal(decodes, 1, 'mode changes reuse the same wallpaper');
  assert.equal(fetch.mock.callCount(), 1, 'mode changes reuse palette metadata');

  const refresh = () => view().find(node => node.props.className === 'bdt-photo-refresh').props.onClick();
  const secondUrl = '/bing-daily-theme/api/image?id=OHR.Second_1920x1080.jpg';
  const pendingPalette = Promise.withResolvers();
  const previousTheme = writes.at(-1);
  metadata = { ...metadata, imageUrl: secondUrl, imagePalette: undefined, palettePending: true };
  paletteResponse = pendingPalette.promise;
  refresh();
  await flush();
  assert.equal(fetch.mock.callCount(), 3);
  assert.ok(commitWallpaper().children[0].includes(secondUrl));
  assert.deepEqual(writes.at(-1), previousTheme, 'the ready image keeps the previous theme during analysis');
  assert.equal(bootCache().imageUrl, secondUrl);
  assert.deepEqual(bootCache().accent, imagePalette);

  const secondAccent = [198, 78, 124];
  pendingPalette.resolve(Response.json({ imagePalette: secondAccent }));
  await flush();
  const secondTheme = core.makeTokens(secondAccent, core.DEFAULTS.strength, 'muted');
  assert.deepEqual(writes.at(-1), secondTheme);
  assert.equal(bootCache().imageUrl, secondUrl);
  assert.deepEqual(bootCache().accent, secondAccent);

  failDecode = true;
  metadata = { ...metadata, imageUrl: '/bing-daily-theme/api/image?id=OHR.Broken_1920x1080.jpg' };
  paletteResponse = new Response(null, { status: 503 });
  refresh();
  await flush();
  assert.ok(commitWallpaper().children[0].includes(secondUrl));
  assert.equal(bootCache().imageUrl, secondUrl);
  assert.deepEqual(writes.at(-1), secondTheme);

  const superseded = Promise.withResolvers();
  metadata = { ...metadata, imageUrl: secondUrl };
  paletteResponse = superseded.promise;
  refresh();
  await flush();
  const latestAccent = [151, 125, 24];
  paletteResponse = Response.json({ imagePalette: latestAccent });
  refresh();
  await flush();
  superseded.resolve(Response.json({ imagePalette: [10, 180, 180] }));
  await flush();
  assert.deepEqual(bootCache().accent, latestAccent, 'a superseded palette cannot replace a newer result');
});
