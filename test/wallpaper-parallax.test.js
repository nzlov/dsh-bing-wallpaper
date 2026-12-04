import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import * as core from '../src/client/theme/palette.js';
import { createPlugin } from '../src/client/client-main.js';
import { PREFERENCES_KEY } from '../src/shared/boot-theme.js';
import { encodeDepthPayload } from '../src/server/depth-service.js';
import { loadParallaxData } from '../src/client/wallpaper/parallax-data.js';
import { createDepthParallaxRenderer, decodeDepthPayload } from '../src/client/wallpaper/parallax-depth-renderer.js';
import {
  DEFAULT_PARALLAX_STRENGTH, decodeWallpaperImage, mountParallaxWallpaper,
  normalizeParallax, parallaxDataUrl, parallaxMotion,
} from '../src/client/wallpaper/wallpaper-parallax.js';

const IMAGE_URL = '/bing-daily-theme/api/image?id=OHR.Test_ZH-CN123_1920x1080.jpg';
const DEPTH_URL = '/bing-daily-theme/api/depth?id=OHR.Test_ZH-CN123_1920x1080.jpg';
const SAMPLE_PAYLOAD = encodeDepthPayload(new Uint8Array(16 * 9).fill(160), 16, 9);
const flush = () => new Promise(setImmediate);
let nextFixture = 0;

function setGlobals(t, globals) {
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
}

test('parallax preferences keep the old depth default and migrate disabled settings', () => {
  assert.equal(core.DEFAULTS.parallaxStrength, DEFAULT_PARALLAX_STRENGTH);
  assert.equal(core.DEFAULTS.parallaxMode, 'depth');
  assert.equal('parallax' in core.DEFAULTS, false);
  assert.deepEqual(normalizeParallax(), { parallaxMode: 'depth', parallaxStrength: 45 });
  assert.deepEqual(normalizeParallax({ parallaxMode: 'sharp', parallaxStrength: 200 }), { parallaxMode: 'sharp', parallaxStrength: 100 });
  assert.deepEqual(normalizeParallax({ parallaxMode: 'unknown', parallaxStrength: -5 }), { parallaxMode: 'depth', parallaxStrength: 0 });
  assert.deepEqual(normalizeParallax({ parallax: false, parallaxStrength: 80 }), { parallaxMode: 'depth', parallaxStrength: 0 });
  for (const invalid of [undefined, null, NaN, Infinity, '30', {}]) {
    assert.equal(normalizeParallax({ parallaxStrength: invalid }).parallaxStrength, DEFAULT_PARALLAX_STRENGTH);
  }
});

test('only canonical wallpaper paths can request the model output for either mode', () => {
  assert.equal(parallaxDataUrl(IMAGE_URL, 'depth'), DEPTH_URL);
  assert.equal(
    parallaxDataUrl('/bing-daily-theme/api/image?market=en-US&resolution=4k&id=OHR.Test_EN-US123_1920x1080.jpg', 'sharp'),
    '/bing-daily-theme/api/scene?v=3&market=en-US&resolution=4k&id=OHR.Test_EN-US123_1920x1080.jpg',
  );
  assert.equal(
    parallaxDataUrl('/bing-daily-theme/api/image?market=nasa&id=NASA.0123456789abcdef.png', 'depth'),
    '/bing-daily-theme/api/depth?market=nasa&id=NASA.0123456789abcdef.png',
  );
  assert.equal(
    parallaxDataUrl('/bing-daily-theme/api/image?market=nasa&resolution=2k&id=NASA.0123456789abcdef.jpg', 'sharp'),
    '/bing-daily-theme/api/scene?v=3&market=nasa&resolution=2k&id=NASA.0123456789abcdef.jpg',
  );
  for (const invalid of [
    'https://example.org' + IMAGE_URL, IMAGE_URL + '&q=1', IMAGE_URL + '#fragment', '/api/image?id=x', null,
    '/bing-daily-theme/api/image?id=NASA.0123456789abcdef.jpg',
    '/bing-daily-theme/api/image?market=nasa&id=OHR.Test_ZH-CN123_1920x1080.jpg',
  ]) {
    assert.equal(parallaxDataUrl(invalid, 'depth'), '');
  }
  assert.equal(parallaxDataUrl(IMAGE_URL, 'anything'), '');
  assert.deepEqual(decodeDepthPayload(SAMPLE_PAYLOAD), { width: 16, height: 9, data: SAMPLE_PAYLOAD.slice(8) });
  assert.equal(decodeDepthPayload(SAMPLE_PAYLOAD.slice(0, -1)), null);
});

test('parallaxMotion approaches target smoothly and settles without overshoot', () => {
  let pos = { x: 0, y: 0 };
  const target = { x: 0.8, y: -0.5 };
  for (let i = 0; i < 100; i++) {
    const next = parallaxMotion(target, pos, 16);
    assert.ok(next.x >= pos.x && next.x <= target.x);
    assert.ok(next.y <= pos.y && next.y >= target.y);
    pos = { x: next.x, y: next.y };
    if (next.settled) break;
  }
  assert.deepEqual(pos, target);
});

function createParallaxHarness({ webgl = true, webgl2 = false, dpr = 1, width = 1280, height = 900, reducedMotion = false, legacyMedia = false, depthStatus = 200, depthBody = SAMPLE_PAYLOAD } = {}) {
  const dataUrl = DEPTH_URL.replace('OHR.Test_', `OHR.Test${++nextFixture}_`);
  const listeners = new Map(), frames = new Map(), attrs = new Map();
  let frameId = 0, time = 0, draws = 0, blits = 0, shadersCompiled = 0, depthFetches = 0, mipmapsGenerated = 0;
  const uniforms = new Map();
  const makeNode = (tag, init = {}) => ({
    tag, style: {}, attributes: {}, children: [], isConnected: true, width: 0, height: 0,
    setAttribute(k, v) { this.attributes[k] = v; if (this === root) attrs.set(k, v); },
    removeAttribute(k) { delete this.attributes[k]; if (this === root) attrs.delete(k); },
    prepend(child) { this.children.unshift(child); child.parent = this; },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); },
    querySelector(sel) {
      const name = sel.slice(1, -1);
      return this.children.find(c => Object.hasOwn(c.attributes, name)) || null;
    },
    addEventListener(name, fn) { listeners.set(`${tag}:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`${tag}:${name}`); },
    getBoundingClientRect() { return this.box || { left: 0, top: 0, width: 0, height: 0 }; },
    ...init,
  });
  const root = makeNode('html');
  const leftPhoto = makeNode('div', { attributes: { 'data-bdt-sidebar-image': '' }, box: { left: -36, top: -36, width: 312, height: 972 } });
  const leftLayer = makeNode('div', { attributes: { 'data-bdt-sidebar-background': '' }, visibility: 'visible', children: [leftPhoto] });
  const rightPhoto = makeNode('div', { attributes: { 'data-bdt-sidebar-image': '' }, box: { left: 1000, top: 0, width: 280, height: 900 } });
  const rightLayer = makeNode('div', { attributes: { 'data-bdt-sidebar-background': '' }, visibility: 'hidden', children: [rightPhoto] });

  const uploadedTextures = [], shaders = [];
  const texParams = new Map();
  let unit = 0, nextTexture = 0;
  const boundTextures = new Map();
  const glMock = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, STATIC_DRAW: 6, FLOAT: 7, TEXTURE0: 8, TEXTURE1: 9,
    TEXTURE_2D: 10, CLAMP_TO_EDGE: 11, LINEAR: 12, RGBA: 13, UNSIGNED_BYTE: 14,
    LUMINANCE: 15, UNPACK_ALIGNMENT: 16, TRIANGLE_STRIP: 17, MAX_TEXTURE_SIZE: 24, R8: 25, RED: 26, NO_ERROR: 0,
    getExtension: () => null, getError: () => 0, getParameter: () => 4096,
    TEXTURE_WRAP_S: 18, TEXTURE_WRAP_T: 19, TEXTURE_MIN_FILTER: 20, TEXTURE_MAG_FILTER: 21,
    createShader: type => ({ type }),
    shaderSource(_shader, source) { shaders.push(source); },
    compileShader() { shadersCompiled++; },
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    deleteProgram() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    deleteBuffer() {},
    getAttribLocation: () => 0,
    getUniformLocation: (_p, name) => name,
    createTexture: () => ({ id: nextTexture++ }),
    bindTexture(_target, tex) { boundTextures.set(unit, tex); },
    texParameteri(_target, pname, param) { texParams.set(`${boundTextures.get(unit)?.id}:${pname}`, param); },
    texImage2D(...args) { uploadedTextures.push(args); },
    deleteTexture() {},
    pixelStorei() {},
    viewport() {},
    useProgram() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    activeTexture(next) { unit = next; },
    uniform1i(loc, v) { uniforms.set(loc, v); },
    uniform2f(loc, x, y) { uniforms.set(loc, [x, y]); },
    uniform1f(loc, v) { uniforms.set(loc, v); },
    drawArrays() { draws++; },
    ...(webgl2 ? {
      LINEAR_MIPMAP_LINEAR: 22,
      texStorage2D() {},
      generateMipmap() { mipmapsGenerated++; },
    } : {}),
  };

  const createdCanvases = [];
  const document = {
    documentElement: root, hidden: false,
    addEventListener(name, fn) { listeners.set(`document:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`document:${name}`); },
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const node = makeNode('canvas', {
        getContext(type) {
          if (type === 'webgl2') return webgl && webgl2 ? glMock : null;
          if (type === 'webgl') return webgl ? glMock : null;
          if (type === '2d') return { drawImage() { blits++; }, clearRect() {} };
          return null;
        },
      });
      createdCanvases.push(node);
      return node;
    },
    querySelectorAll(sel) {
      if (sel === '[data-bdt-sidebar-background]') return [leftLayer, rightLayer];
      if (sel === '[data-bdt-sidebar-canvas]') return [leftPhoto, rightPhoto].flatMap(p => p.children.filter(c => Object.hasOwn(c.attributes, 'data-bdt-sidebar-canvas')));
      return [];
    },
  };

  const mediaListeners = new Set();
  const media = {
    matches: reducedMotion,
    ...(legacyMedia ? {
      addListener(fn) { mediaListeners.add(fn); },
      removeListener(fn) { mediaListeners.delete(fn); },
    } : {
      addEventListener(_name, fn) { mediaListeners.add(fn); },
      removeEventListener(_name, fn) { mediaListeners.delete(fn); },
    }),
  };

  const window = {
    innerWidth: width, innerHeight: height, devicePixelRatio: dpr,
    matchMedia: () => media,
    getComputedStyle: el => ({ visibility: el.visibility || 'visible' }),
    requestAnimationFrame(fn) { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn, delay) { return setTimeout(fn, delay); },
    clearTimeout(timer) { clearTimeout(timer); },
    addEventListener(name, fn) { listeners.set(`window:${name}`, fn); },
    removeEventListener(name) { listeners.delete(`window:${name}`); },
  };

  const fetchImpl = async (url, init) => {
    depthFetches++;
    assert.equal(url, dataUrl);
    assert.equal(init.credentials, 'same-origin');
    return new Response(depthBody, { status: depthStatus });
  };

  const flushFrames = (limit = 120) => {
    let count = 0;
    while (frames.size && count < limit) {
      time += 16;
      const batch = [...frames.values()];
      frames.clear();
      for (const fn of batch) fn(time);
      count++;
    }
    return count;
  };

  return {
    document, window, root, leftLayer, leftPhoto, rightLayer, rightPhoto, attrs, listeners, frames, media, mediaListeners, dataUrl, shaders,
    createdCanvases, uploadedTextures, texParams, uniforms, fetchImpl, flushFrames,
    getDraws: () => draws, getBlits: () => blits, getShadersCompiled: () => shadersCompiled, getDepthFetches: () => depthFetches, getMipmapsGenerated: () => mipmapsGenerated,
  };
}

function mount(h, settings = core.DEFAULTS, createRenderer = createDepthParallaxRenderer) {
  return mountParallaxWallpaper({
    document: h.document, window: h.window, url: IMAGE_URL, dataUrl: h.dataUrl,
    imageWidth: 1920, imageHeight: 1080, photo: { naturalWidth: 1920, naturalHeight: 1080 },
    settings, fetchImpl: h.fetchImpl, createRenderer,
  });
}

async function startRenderer(h) {
  h.flushFrames(2);
  await flush();
  h.flushFrames();
}

test('motion updates depth uniforms without reloading images or a backend depth map', async t => {
  const h = createParallaxHarness();
  const settings = core.normalizeSettings({ filterMode: 'blur', filterAmounts: { blur: 12 }, parallaxStrength: 60 });
  const controller = mount(h, settings);
  t.after(() => controller.dispose());
  await startRenderer(h);

  assert.equal(h.getDepthFetches(), 1);
  assert.equal(h.getShadersCompiled(), 2);
  assert.equal(h.getDraws(), 1);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  assert.equal(h.leftPhoto.children.length, 1);
  assert.equal(h.rightPhoto.children.length, 0);
  assert.equal(h.getBlits(), 1);
  assert.equal(h.uploadedTextures.length, 2);
  assert.equal(h.uploadedTextures[1][2], 15, 'WebGL1 uses a luminance texture');
  assert.deepEqual(h.uploadedTextures[1][8], SAMPLE_PAYLOAD.slice(8), 'uploads the server data as delivered');
  const canvas = h.createdCanvases[0];
  assert.equal(canvas.style.inset, '-36px');
  assert.equal(canvas.style.zIndex, '-3');
  assert.equal(canvas.style.filter, 'blur(12px)');

  h.listeners.get('window:pointermove')({ clientX: 1100, clientY: 200 });
  h.flushFrames(1);
  const first = h.uniforms.get('u_offset')[0];
  assert.ok(first > 0 && first < 0.7);
  const steps = h.flushFrames();
  assert.ok(steps > 1 && steps < 120);
  assert.equal(h.getDraws(), 2 + steps);
  assert.equal(h.getBlits(), h.getDraws());
  assert.equal(h.getDepthFetches(), 1);
  assert.equal(h.uploadedTextures.length, 2);

  controller.update({ settings: core.normalizeSettings({ filterMode: 'grayscale', parallaxStrength: 90 }) });
  h.flushFrames();
  assert.equal(canvas.style.inset, '0');
  assert.equal(canvas.style.filter, 'grayscale(100%)');

  controller.dispose();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  assert.equal(h.leftPhoto.children.length, 0);
  assert.equal(h.root.children.length, 0);
  assert.equal(h.listeners.size, 0);

  const remount = mount(h, settings);
  t.after(() => remount.dispose());
  await startRenderer(h);
  assert.equal(h.getDepthFetches(), 1, 'another mount can reuse the current depth map');
});

test('iframe pointer movement drives the shared wallpaper across insertion, navigation and removal', async () => {
  const h = createParallaxHarness();
  function frameDocument() {
    return Object.assign(new EventTarget(), {
      iframes: [],
      documentElement: new EventTarget(),
      querySelectorAll(selector) { assert.equal(selector, 'iframe'); return this.iframes; },
      pointermove(clientX, clientY) {
        this.dispatchEvent(Object.assign(new Event('pointermove'), { clientX, clientY }));
      },
      pointerleave(pointerType = 'mouse') {
        const event = new Event('pointerleave');
        Object.assign(event, { pointerType });
        Object.defineProperty(event, 'target', { value: this.documentElement });
        this.dispatchEvent(event);
      },
    });
  }
  const top = frameDocument();
  Object.assign(top, h.document, {
    querySelectorAll: selector => selector === 'iframe' ? top.iframes : h.document.querySelectorAll(selector),
  });
  const observers = new Map();
  h.window.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(node) { this.node = node; observers.set(node, this.callback); }
    disconnect() { observers.delete(this.node); }
  };
  function iframe(contentDocument, left, top, scale = 1) {
    return {
      localName: 'iframe', nodeType: 1, contentDocument,
      clientLeft: 2, clientTop: 2, offsetWidth: 200, offsetHeight: 200,
      getBoundingClientRect: () => ({ left, top, width: 200 * scale, height: 200 * scale }),
    };
  }
  const child = frameDocument(), nested = frameDocument(), foreign = iframe(null, 0, 0);
  child.iframes.push(iframe(nested, 20, 20));
  const tile = iframe(child, 800, 500, 2);
  top.iframes.push(foreign);
  const controller = mount({ ...h, document: top });
  await startRenderer(h);

  top.iframes.push(tile);
  observers.get(top)([{ addedNodes: [tile], removedNodes: [] }]);
  nested.pointermove(96, 76);
  assert.ok(h.flushFrames() > 0);
  assert.deepEqual(h.uniforms.get('u_offset'), [(1040 / 1280 - 0.5) * 2, (700 / 900 - 0.5) * 2]);

  nested.pointerleave();
  child.pointerleave();
  assert.equal(h.flushFrames(), 0, 'crossing iframe boundaries keeps the last position until the next pointermove');

  top.hasFocus = () => true;
  for (const frame of [tile, foreign]) {
    top.activeElement = frame;
    h.listeners.get('window:blur')();
    assert.equal(h.flushFrames(), 0, 'focusing an iframe keeps the wallpaper position');
  }
  top.hasFocus = () => false;
  h.listeners.get('window:blur')();
  assert.ok(h.flushFrames() > 0);
  assert.deepEqual(h.uniforms.get('u_offset'), [0, 0]);

  nested.pointermove(96, 76);
  h.flushFrames();
  nested.pointerleave('touch');
  assert.ok(h.flushFrames() > 0);
  assert.deepEqual(h.uniforms.get('u_offset'), [0, 0]);

  const reloaded = frameDocument();
  tile.contentDocument = reloaded;
  h.listeners.get('document:load')({ target: tile });
  nested.pointermove(0, 0);
  assert.equal(h.flushFrames(), 0);
  reloaded.pointermove(98, 98);
  assert.ok(h.flushFrames() > 0);
  assert.deepEqual(h.uniforms.get('u_offset'), [(1000 / 1280 - 0.5) * 2, (700 / 900 - 0.5) * 2]);

  h.listeners.get('html:pointerleave')();
  assert.ok(h.flushFrames() > 0);
  assert.deepEqual(h.uniforms.get('u_offset'), [0, 0]);

  top.iframes.pop();
  observers.get(top)([{ addedNodes: [], removedNodes: [tile] }]);
  reloaded.pointermove(0, 0);
  assert.equal(h.flushFrames(), 0);
  controller.dispose();
  assert.equal(observers.size, 0);
});

test('WebGL2 compiles GLSL 3 with a single-channel depth texture and chooses the photo filter for the display scale', async t => {
  const h = createParallaxHarness({ webgl2: true, width: 1280, height: 720 });
  const controller = mount(h);
  t.after(() => controller.dispose());
  await startRenderer(h);
  assert.ok(h.shaders.every(source => source.startsWith('#version 300 es\n')));
  assert.equal(h.uploadedTextures[1][2], 25);
  assert.equal(h.uploadedTextures[1][6], 26);
  assert.equal(h.getMipmapsGenerated(), 1);
  assert.equal(h.uniforms.get('u_useBicubic'), 0);
  assert.equal(h.texParams.get('0:20'), 22);

  h.window.devicePixelRatio = 2;
  h.listeners.get('window:resize')();
  h.flushFrames();
  assert.equal(h.uniforms.get('u_useBicubic'), 1);
  assert.equal(h.texParams.get('0:20'), 12);
});

test('SHARP keeps source pixel density across wallpaper resolutions and viewport crops', async t => {
  for (const width of [1920, 2560, 3840]) {
    const h = createParallaxHarness({ width: 960, height: 540 });
    let pixels;
    const controller = mount(h, { ...core.DEFAULTS, parallaxMode: 'sharp' }, async () => ({
      sourceWidth: width, maxCanvasSide: 8192,
      draw({ pixelWidth, pixelHeight }) { pixels = [pixelWidth, pixelHeight]; },
      dispose() {},
    }));
    t.after(() => controller.dispose());
    controller.update({ imageWidth: width, imageHeight: width * 9 / 16 });
    h.listeners.get('window:pointermove')({ clientX: 900, clientY: 270 });
    await startRenderer(h);
    assert.deepEqual(pixels, [width, width * 9 / 16]);
    h.window.innerWidth = 480;
    h.listeners.get('window:resize')();
    h.flushFrames();
    assert.deepEqual(pixels, [width / 2, width * 9 / 16]);
  }
});

test('SHARP shows the photograph at center and keeps the 3D view while resting off-center', async t => {
  const h = createParallaxHarness();
  let starts = 0, draws = 0;
  const controller = mount(h, { ...core.DEFAULTS, parallaxMode: 'sharp', parallaxStrength: 1 }, async () => {
    starts++;
    return { draw() { draws++; }, dispose() {} };
  });
  t.after(() => controller.dispose());
  await startRenderer(h);
  const canvas = h.createdCanvases[0];
  assert.equal(draws, 0);
  assert.equal(canvas.style.display, 'none');
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  assert.equal(h.leftPhoto.children.length, 0);
  for (let cycle = 0; cycle < 2; cycle++) {
    h.listeners.get('window:pointermove')({ clientX: 1100, clientY: 200 });
    h.flushFrames();
    assert.equal(canvas.style.display, 'block');
    assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
    assert.equal(h.leftPhoto.children.length, 1);
    assert.equal(h.frames.size, 0);
    if (cycle === 0) {
      h.rightLayer.visibility = 'visible';
      controller.syncSidebars();
      h.flushFrames();
    }
    assert.equal(h.rightPhoto.children.length, 1);
    assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
    if (cycle === 0) h.listeners.get('window:blur')();
    else h.listeners.get('window:pointermove')({ clientX: h.window.innerWidth / 2, clientY: h.window.innerHeight / 2 });
    assert.equal(canvas.style.display, 'none');
    assert.equal(h.leftPhoto.children.length, 0);
    assert.equal(h.rightPhoto.children.length, 0);
    assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  }
  assert.equal(starts, 1);
  assert.ok(draws > 0);
});

test('a busy SHARP software renderer retries with the latest pointer and publishes only completed draws', async t => {
  const h = createParallaxHarness({ width: 800, height: 600 });
  const offsets = [];
  let ready = false;
  const controller = mount(h, { ...core.DEFAULTS, parallaxMode: 'sharp' }, async ({ canvas }) => ({
    interpolateMotion: false,
    draw({ offset, pixelWidth, pixelHeight }) {
      offsets.push(offset.x);
      if (!ready) return false;
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      return true;
    },
    dispose() {},
  }));
  t.after(() => controller.dispose());
  await startRenderer(h);
  const move = x => h.listeners.get('window:pointermove')({ clientX: x, clientY: 300 });
  move(500);
  h.flushFrames(1);
  assert.equal(h.getBlits(), 0);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  move(700);
  ready = true;
  h.flushFrames();
  assert.deepEqual(offsets, [0.25, 0.75]);
  assert.equal(h.getBlits(), 1);
  const canvas = h.createdCanvases[0];
  assert.equal(canvas.width, 800);
  ready = false;
  h.window.innerWidth = 960;
  h.listeners.get('window:resize')();
  move(600);
  h.flushFrames(1);
  assert.equal(canvas.width, 800, 'a pending resize keeps the last presented frame');
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  move(480);
  h.flushFrames();
  assert.equal(h.getBlits(), 1);
  assert.equal(h.leftPhoto.children.length, 0);
  assert.equal(h.frames.size, 0);
});

test('SHARP keeps the photograph while loading and restores it when disabled or drawing fails', async t => {
  const h = createParallaxHarness();
  const pending = Promise.withResolvers();
  const settings = { ...core.DEFAULTS, parallaxMode: 'sharp' };
  const controller = mount(h, settings, () => pending.promise);
  t.after(() => controller.dispose());
  const move = (clientX = 1100) => h.listeners.get('window:pointermove')({ clientX, clientY: 200 });
  const assertStatic = () => {
    assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
    assert.equal(h.createdCanvases[0].style.display, 'none');
    assert.equal(h.leftPhoto.children.length, 0);
  };
  await startRenderer(h);
  move();
  assertStatic();

  let failed = false, disposed = false;
  pending.resolve({
    draw() { if (failed) throw new Error('lost SHARP frame'); },
    dispose() { disposed = true; },
  });
  await flush();
  h.flushFrames();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  assert.equal(h.leftPhoto.children.length, 1);

  controller.update({ settings: { ...settings, parallaxStrength: 0 } });
  assertStatic();
  controller.update({ settings });
  move();
  h.flushFrames();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);

  failed = true;
  move(1000);
  h.flushFrames();
  assertStatic();
  assert.equal(h.root.children.length, 0);
  assert.equal(disposed, true);
});

test('the common canvas starts once and suspends drawing in background tabs or reduced motion', async t => {
  const h = createParallaxHarness({ reducedMotion: true });
  let starts = 0, dirty, disposed = 0, calls = [];
  const controller = mount(h, core.DEFAULTS, async ({ invalidate }) => {
    starts++;
    dirty = invalidate;
    return { draw(layout) { calls.push(layout); }, dispose() { disposed++; }, maxPixels: 800 * 450 };
  });
  t.after(() => controller.dispose());
  await flush();
  assert.equal(starts, 0);

  h.media.matches = false;
  for (const fn of h.mediaListeners) fn();
  await startRenderer(h);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].pixelWidth * calls[0].pixelHeight <= 801 * 451);
  assert.equal(h.leftPhoto.children.length, 1);
  dirty();
  h.flushFrames();
  assert.equal(calls.length, 2);

  h.document.hidden = true;
  h.listeners.get('document:visibilitychange')();
  dirty();
  h.flushFrames();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  assert.equal(h.leftPhoto.children.length, 0);
  assert.equal(calls.length, 2);
  h.document.hidden = false;
  h.listeners.get('document:visibilitychange')();
  h.flushFrames();
  assert.equal(calls.length, 3);

  controller.update({ settings: { ...core.DEFAULTS, parallaxStrength: 0 } });
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  controller.update({ settings: core.DEFAULTS });
  h.flushFrames();
  assert.equal(starts, 1);
  assert.equal(calls.length, 4);
  assert.equal(disposed, 0);
});

test('reduced motion cancels in-flight initialization and restarts it at nonzero strength', async t => {
  const h = createParallaxHarness();
  const transportSignals = [], attemptSignals = [];
  h.fetchImpl = (_url, { signal }) => {
    transportSignals.push(signal);
    if (transportSignals.length > 1) return Promise.resolve(new Response(SAMPLE_PAYLOAD));
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const controller = mount(h, core.DEFAULTS, options => {
    attemptSignals.push(options.signal);
    return createDepthParallaxRenderer(options);
  });
  t.after(() => controller.dispose());

  function setReducedMotion(matches) {
    h.media.matches = matches;
    for (const listener of h.mediaListeners) listener();
  }

  await startRenderer(h);
  assert.equal(transportSignals.length, 1);
  setReducedMotion(true);
  assert.equal(attemptSignals[0].aborted, true);
  assert.equal(h.mediaListeners.size, 1);
  assert.equal(h.listeners.has('canvas:webglcontextlost'), false);
  await flush();
  assert.equal(transportSignals[0].aborted, true);
  assert.equal(h.getDraws(), 0);

  controller.update({ settings: { ...core.DEFAULTS, parallaxStrength: 0 } });
  setReducedMotion(false);
  await startRenderer(h);
  assert.equal(attemptSignals.length, 1);

  setReducedMotion(true);
  controller.update({ settings: core.DEFAULTS });
  await startRenderer(h);
  assert.equal(attemptSignals.length, 1);

  setReducedMotion(false);
  await startRenderer(h);
  assert.equal(transportSignals.length, 2);
  assert.equal(attemptSignals.length, 2);
  assert.equal(attemptSignals[1].aborted, false);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  assert.equal(h.getDraws(), 1);
});

test('unsupported or invalid renderers, permanent data responses and context loss stay static', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  for (const options of [{ webgl: false }, { depthStatus: 501 }, { depthBody: new Uint8Array(1) }]) {
    const h = createParallaxHarness(options);
    const controller = mount(h);
    t.after(() => controller.dispose());
    await startRenderer(h);
    assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
    assert.equal(h.root.children.length, 0);
    controller.retryNow();
    t.mock.timers.tick(300000);
    await startRenderer(h);
    assert.equal(h.createdCanvases.length, 1);
    assert.equal(h.listeners.size, 0);
  }
  const h = createParallaxHarness();
  const controller = mount(h);
  t.after(() => controller.dispose());
  await startRenderer(h);
  h.listeners.get('canvas:webglcontextlost')({ preventDefault() {} });
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  assert.equal(h.root.children.length, 0);
});

test('data retry observes Retry-After and waits for a visible tab', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = createParallaxHarness();
  let requests = 0;
  h.fetchImpl = async () => ++requests === 1
    ? { ok: false, status: 503, headers: new Headers({ 'Retry-After': '5' }),
      body: { cancel: () => new Promise(() => {}) } }
    : new Response(SAMPLE_PAYLOAD);
  const controller = mount(h);
  t.after(() => controller.dispose());
  await startRenderer(h);
  assert.equal(h.root.children.length, 0);
  assert.equal(h.listeners.has('canvas:webglcontextlost'), false);

  t.mock.timers.tick(4999);
  assert.equal(requests, 1);
  h.document.hidden = true;
  h.listeners.get('document:visibilitychange')();
  t.mock.timers.tick(60000);
  assert.equal(requests, 1);
  h.document.hidden = false;
  h.listeners.get('document:visibilitychange')();
  assert.equal(requests, 2);

  await startRenderer(h);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  controller.retryNow();
  t.mock.timers.tick(300000);
  assert.equal(requests, 2);
  assert.equal(h.createdCanvases.filter(canvas => 'data-bdt-parallax-canvas' in canvas.attributes).length, 2);
});

test('network and 404 failures back off automatically and allow a manual restart after exhaustion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = createParallaxHarness();
  let requests = 0;
  const recovery = Promise.withResolvers();
  h.fetchImpl = async () => {
    if (++requests === 1) throw new TypeError('Failed to fetch');
    if (requests <= 6) return new Response(null, { status: 404 });
    return recovery.promise;
  };
  const controller = mount(h);
  t.after(() => controller.dispose());
  await startRenderer(h);
  for (const [i, delay] of [1000, 2000, 4000, 8000, 16000].entries()) {
    t.mock.timers.tick(delay - 1);
    assert.equal(requests, i + 1);
    t.mock.timers.tick(1);
    assert.equal(requests, i + 2);
    await flush();
  }
  t.mock.timers.tick(300000);
  assert.equal(requests, 6);
  assert.equal(h.root.children.length, 0);
  controller.retryNow();
  controller.retryNow();
  assert.equal(requests, 7);
  recovery.resolve(new Response(SAMPLE_PAYLOAD));
  await startRenderer(h);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
});

test('manual retry replaces the timer and defers in hidden windows', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = createParallaxHarness();
  let requests = 0;
  const pending = Promise.withResolvers();
  h.fetchImpl = async () => ++requests === 1 ? new Response(null, { status: 503 }) : pending.promise;
  const controller = mount(h);
  t.after(() => controller.dispose());
  await startRenderer(h);
  h.document.hidden = true;
  h.listeners.get('document:visibilitychange')();
  controller.retryNow();
  assert.equal(requests, 1);
  h.document.hidden = false;
  h.listeners.get('document:visibilitychange')();
  controller.retryNow();
  t.mock.timers.tick(1000);
  assert.equal(requests, 2);
  pending.resolve(new Response(SAMPLE_PAYLOAD));
  await startRenderer(h);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
});

test('disposal cancels pending retries and ignores an obsolete renderer completion', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = createParallaxHarness({ depthStatus: 503 });
  const controller = mount(h);
  await startRenderer(h);
  controller.dispose();
  controller.retryNow();
  t.mock.timers.tick(300000);
  assert.equal(h.getDepthFetches(), 1);
  assert.equal(h.listeners.size, 0);
  assert.equal(h.mediaListeners.size, 0);

  const pending = Promise.withResolvers();
  let signal, disposed = 0;
  const obsolete = mount(h, core.DEFAULTS, options => { signal = options.signal; return pending.promise; });
  await startRenderer(h);
  obsolete.dispose();
  assert.equal(signal.aborted, true);
  const current = mount(h, core.DEFAULTS, async () => ({ draw() {}, dispose() {} }));
  t.after(() => current.dispose());
  await startRenderer(h);
  pending.resolve({ draw() { assert.fail('obsolete renderer was installed'); }, dispose() { disposed++; } });
  await flush();
  assert.equal(disposed, 1);
  assert.equal(h.root.children.length, 1);
});

test('the wallpaper gets a paint before WebGL initialization and stays visible until depth arrives', async t => {
  const h = createParallaxHarness();
  let deliverDepth, requested = 0;
  h.fetchImpl = () => {
    requested++;
    return new Promise(resolve => { deliverDepth = resolve; });
  };
  const controller = mount(h);
  t.after(() => controller.dispose());
  h.flushFrames(1);
  assert.equal(h.createdCanvases.length, 0);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  h.flushFrames(1);
  assert.equal(requested, 1);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), false);
  assert.equal(h.getDraws(), 0);
  deliverDepth(new Response(SAMPLE_PAYLOAD));
  await flush();
  h.flushFrames();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
  assert.equal(h.getDraws(), 1);
  assert.equal(requested, 1);
});

test('depth prefetch and a remounted renderer share the body download', async t => {
  const h = createParallaxHarness();
  const response = Promise.withResolvers();
  const body = Promise.withResolvers();
  let calls = 0, reads = 0, transport;
  h.fetchImpl = (url, { signal, priority }) => {
    calls++;
    assert.equal(url, h.dataUrl);
    assert.equal(priority, 'low');
    transport = signal;
    return response.promise;
  };
  const prefetch = new AbortController();
  const warmup = loadParallaxData(h.dataUrl, prefetch.signal, h.fetchImpl, 'low');
  const first = mount(h);
  h.flushFrames(2);
  response.resolve({ ok: true, headers: new Headers(), arrayBuffer() { reads++; return body.promise; } });
  await flush();

  first.dispose();
  const remounted = mount(h);
  t.after(() => remounted.dispose());
  h.flushFrames(2);
  prefetch.abort();
  await assert.rejects(warmup, { name: 'AbortError' });
  assert.equal(transport.aborted, false);
  assert.equal(calls, 1);
  assert.equal(reads, 1);
  body.resolve(SAMPLE_PAYLOAD.buffer);
  await flush();
  h.flushFrames();
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
});

test('wallpaper image decoding is single-flight and only the last cancellation releases the image', async t => {
  const decoded = Promise.withResolvers();
  const images = [];
  setGlobals(t, { Image: class {
    constructor() { images.push(this); }
    decode() { return decoded.promise; }
    removeAttribute(name) { assert.equal(name, 'src'); this.removed = true; }
  } });
  const first = new AbortController();
  const second = new AbortController();
  const a = decodeWallpaperImage(IMAGE_URL, first.signal);
  const b = decodeWallpaperImage(IMAGE_URL, second.signal);
  assert.equal(images.length, 1);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(images[0].removed, undefined);
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(images[0].removed, true);
  const retry = decodeWallpaperImage(IMAGE_URL, new AbortController().signal);
  decoded.resolve();
  assert.equal(await retry, images[1]);
});

const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : [];

async function settingsApp(t, parallaxModes, {
  photoPending, depthPending, language = 'en', harness, getImageUrl = () => IMAGE_URL, fetchDepth,
} = {}) {
  const en = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'));
  const zh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'));
  const dictionary = language === 'zh' ? zh : en;
  const localeSnapshot = { active: language };
  const storage = new Map([[PREFERENCES_KEY, JSON.stringify({ mode: 'follow' })]]);
  const disposers = [], slots = new Map(), wallpaperHooks = [];
  let layoutEffects, hookIndex;
  const dispose = () => {
    for (const hook of wallpaperHooks.splice(0)) hook.dispose?.();
    for (const stop of disposers.splice(0).reverse()) stop();
  };
  t.after(dispose);
  const document = harness?.document ?? { addEventListener() {}, removeEventListener() {} };
  document.getElementById = () => null;
  if (harness) {
    const properties = new Map();
    Object.assign(harness.root.style, {
      getPropertyValue: key => properties.get(key) ?? '',
      getPropertyPriority: () => '',
      setProperty: (key, value) => properties.set(key, value),
      removeProperty: key => properties.delete(key),
    });
  }
  const window = harness?.window ?? { addEventListener() {}, removeEventListener() {} };
  if (depthPending || fetchDepth) window.WebGLRenderingContext = class {};
  setGlobals(t, {
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    document, window,
    Image: class { async decode() { assert.equal(this.src, getImageUrl()); await photoPending; } },
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/api/depth') && fetchDepth) return fetchDepth(url, options);
    if (url === DEPTH_URL) {
      assert.ok(depthPending);
      assert.equal(options.priority, 'low');
      return depthPending;
    }
    assert.ok(url.includes('/api/daily'));
    return Response.json({ market: 'zh-CN', imageUrl: getImageUrl(), imageWidth: 1920, imageHeight: 1080, imagePalette: [40, 105, 205], date: '2026-11-24', parallaxModes });
  });
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(child => child != null && child !== false) }),
    useSyncExternalStore: (_, get) => get(), useState: initial => [initial(), () => {}], useMemo: make => make(),
    useRef(current) { return layoutEffects ? (wallpaperHooks[hookIndex++] ??= { current }) : { current }; },
    useId: () => 'test', useEffect() {},
    useLayoutEffect(effect, dependencies) {
      if (!layoutEffects) return;
      const index = hookIndex++;
      const previous = wallpaperHooks[index];
      if (previous && dependencies.every((value, i) => Object.is(value, previous.dependencies[i]))) return;
      layoutEffects.push({
        dispose: previous?.dispose,
        run() { wallpaperHooks[index] = { dependencies, dispose: effect() }; },
      });
    },
  };
  let resolveTheme;
  const themeReady = new Promise(resolve => { resolveTheme = resolve; });
  createPlugin(React, core, { en, zh }, () => ({ sync() {}, restore() {}, changed() {} })).apply({
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }, on() {},
    locale: { register() {}, bind: () => key => dictionary[key] ?? key, subscribe: () => () => {}, getSnapshot: () => localeSnapshot },
    slots: { inject: (_, register) => register(), register(options, component) { slots.set(options.id, component); return () => {}; } },
    theme: { getTheme: () => ({ active: { colorScheme: 'light' } }), overrideTokens() { resolveTheme(); return () => {}; } },
  });
  if (!photoPending) { await themeReady; await flush(); }
  const screen = () => nodes(slots.get('bing-daily-theme')());
  return {
    en, zh, fetch, themeReady, screen, dispose, saved: () => JSON.parse(storage.get(PREFERENCES_KEY)),
    control: id => screen().find(node => node.props.id === `bdt-${id}`),
    wallpaper: () => slots.get('bing-daily-theme.wallpaper')()?.children[0],
    commitWallpaper() {
      const effects = [];
      layoutEffects = effects;
      hookIndex = 0;
      const style = slots.get('bing-daily-theme.wallpaper')()?.children[0];
      layoutEffects = undefined;
      for (const effect of effects) effect.dispose?.();
      for (const effect of effects) effect.run();
      return style;
    },
  };
}

for (const { name, joinsPrefetch, legacyMedia } of [
  { name: 'shared by the renderer', joinsPrefetch: true, legacyMedia: false },
  { name: 'shared by the renderer with legacy media events', joinsPrefetch: true, legacyMedia: true },
  { name: 'before the renderer mounts', joinsPrefetch: false, legacyMedia: false },
]) {
  test(`reduced motion aborts a prefetch ${name} and a renderer can reload`, { timeout: 5000 }, async t => {
    const h = createParallaxHarness({ legacyMedia });
    const imageUrl = h.dataUrl.replace('/api/depth?', '/api/image?');
    const signals = [];
    const NativeAbortController = globalThis.AbortController;
    setGlobals(t, { AbortController: class extends NativeAbortController {
      constructor() {
        super();
        signals.push(this.signal);
      }
    } });
    const loads = [];
    const app = await settingsApp(t, ['depth'], {
      harness: h,
      getImageUrl: () => imageUrl,
      fetchDepth(url, options) {
        loads.push({ url, ...options });
        if (loads.length > 1) return new Response(SAMPLE_PAYLOAD);
        return new Promise((_, reject) => {
          const { signal } = options;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    });
    assert.equal(loads.length, 1);
    const [{ signal: transport, priority, url }] = loads;
    assert.equal(url, h.dataUrl);
    assert.equal(priority, 'low');
    const consumers = () => signals.filter(signal => signal !== transport && getEventListeners(signal, 'abort').length);
    const [prefetch] = consumers();
    assert.equal(consumers().length, 1);
    assert.equal(prefetch.aborted, false);

    let renderer;
    if (joinsPrefetch) {
      app.commitWallpaper();
      await startRenderer(h);
      assert.equal(loads.length, 1, 'the renderer joined the prefetch transport');
      assert.equal(h.createdCanvases.length, 1);
      const rendererSignals = consumers().filter(signal => signal !== prefetch);
      assert.equal(rendererSignals.length, 1);
      [renderer] = rendererSignals;
      assert.equal(renderer.aborted, false);
    } else {
      assert.equal(h.createdCanvases.length, 0);
    }

    const setMotionPreference = matches => {
      h.media.matches = matches;
      for (const listener of h.mediaListeners) listener({ matches });
    };
    setMotionPreference(true);
    assert.equal(prefetch.aborted, true, 'the prefetch consumer is cancelled on the change event');
    if (renderer) assert.equal(renderer.aborted, true, 'the renderer consumer is also cancelled');
    await flush();
    assert.equal(transport.aborted, true, 'the shared transport is aborted after both consumers release it');
    app.commitWallpaper();
    await startRenderer(h);
    assert.equal(loads.length, 1, 'reduced motion keeps the renderer idle');
    assert.equal(h.getDraws(), 0);

    setMotionPreference(false);
    await startRenderer(h);
    assert.equal(loads.length, 2);
    assert.equal(loads[1].url, h.dataUrl);
    assert.equal(loads[1].priority, undefined);
    assert.equal(loads[1].signal.aborted, false);
    assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
    assert.equal(h.getDraws(), 1);

    assert.equal(h.mediaListeners.size, 2);
    app.dispose();
    assert.equal(h.mediaListeners.size, 0);
  });
}

test('reduced motion at startup skips the prefetch and permits loading after recovery', { timeout: 5000 }, async t => {
  const h = createParallaxHarness({ reducedMotion: true });
  const imageUrl = h.dataUrl.replace('/api/depth?', '/api/image?');
  const loads = [];
  const app = await settingsApp(t, ['depth'], {
    harness: h,
    getImageUrl: () => imageUrl,
    fetchDepth(url, options) {
      loads.push({ url, ...options });
      return new Response(SAMPLE_PAYLOAD);
    },
  });
  assert.equal(loads.length, 0);
  app.commitWallpaper();
  await startRenderer(h);
  assert.equal(loads.length, 0);

  h.media.matches = false;
  for (const listener of h.mediaListeners) listener({ matches: false });
  await startRenderer(h);
  assert.deepEqual(loads.map(({ url, priority }) => [url, priority]), [[h.dataUrl, undefined]]);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);
});

test('settings refresh recovers the same wallpaper in place and a changed URL uses one prefetch', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const h = createParallaxHarness();
  const first = Promise.withResolvers(), retry = Promise.withResolvers();
  const next = Promise.withResolvers(), beforeDisable = Promise.withResolvers();
  const nextUrl = IMAGE_URL.replace('OHR.Test_', 'OHR.Next_');
  let imageUrl = IMAGE_URL;
  const loads = [];
  const app = await settingsApp(t, ['depth'], {
    harness: h,
    getImageUrl: () => imageUrl,
    fetchDepth(url, options) {
      loads.push({ url, ...options });
      return [first, retry, next, beforeDisable][loads.length - 1].promise;
    },
  });
  const refresh = async () => {
    const button = app.screen().find(node => node.props.className === 'bdt-photo-refresh');
    assert.equal(button.props.disabled, false);
    await button.props.onClick();
    app.commitWallpaper();
    await startRenderer(h);
  };
  app.commitWallpaper();
  await startRenderer(h);
  assert.equal(loads.length, 1);
  assert.equal(loads[0].priority, 'low');

  await refresh();
  assert.equal(loads.length, 1, 'refresh joins the existing controller during the first load');
  first.resolve(new Response(null, { status: 503, headers: { 'Retry-After': '60' } }));
  await flush();
  assert.equal(h.root.children.length, 0);

  await refresh();
  assert.equal(loads.length, 2, 'same photo refresh skips the backoff');
  assert.equal(loads[1].url, DEPTH_URL);
  await refresh();
  assert.equal(loads.length, 2, 'refresh adds no request while the retry is loading');
  retry.resolve(new Response(SAMPLE_PAYLOAD));
  await startRenderer(h);
  const readyCanvas = h.root.children[0];
  assert.ok(readyCanvas);
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);

  await refresh();
  t.mock.timers.tick(60000);
  assert.equal(loads.length, 2);
  assert.equal(h.root.children[0], readyCanvas, 'refresh keeps the active canvas mounted');
  assert.equal(h.attrs.has('data-bdt-parallax-active'), true);

  imageUrl = nextUrl;
  await refresh();
  assert.equal(loads.length, 3);
  assert.equal(loads[2].url, parallaxDataUrl(nextUrl, 'depth'));
  assert.equal(loads[2].priority, 'low');
  assert.equal(h.root.children.length, 0, 'the old wallpaper renderer was disposed');
  assert.equal(loads[2].signal.aborted, false);
  app.control('parallaxMode').props.onChange({ target: { value: 'sharp' } });
  app.commitWallpaper();
  await flush();
  assert.equal(loads[2].signal.aborted, true, 'changing modes releases the old transport');
  next.resolve(new Response(SAMPLE_PAYLOAD));
  await startRenderer(h);
  assert.equal(h.root.children.length, 0);

  app.control('parallaxMode').props.onChange({ target: { value: 'depth' } });
  app.commitWallpaper();
  await startRenderer(h);
  assert.equal(loads.length, 4);
  beforeDisable.resolve(new Response(null, { status: 503 }));
  await flush();
  app.control('parallax').props.onChange({ target: { value: '0' } });
  app.commitWallpaper();
  t.mock.timers.tick(1000);
  await refresh();
  assert.equal(loads.length, 4, 'disabling parallax cancels its scheduled retry');
  assert.equal(h.root.children.length, 0);
});

test('photo and depth start concurrently and a pending or failed depth request preserves the wallpaper and theme', { timeout: 5000 }, async t => {
  let resolvePhoto, rejectDepth;
  const photoPending = new Promise(resolve => { resolvePhoto = resolve; });
  const depthPending = new Promise((_, reject) => { rejectDepth = reject; });
  const { fetch, themeReady, wallpaper } = await settingsApp(t, ['depth'], { photoPending, depthPending });
  await flush();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(fetch.mock.calls[1].arguments[0], DEPTH_URL);
  assert.equal(wallpaper(), undefined);

  await themeReady;
  resolvePhoto();
  await flush();
  const first = wallpaper();
  assert.ok(first.includes(IMAGE_URL));

  rejectDepth(new Error('Depth inference unavailable'));
  await flush();
  assert.equal(wallpaper(), first);
  assert.equal(fetch.mock.callCount(), 2);
});

test('settings select either server mode and keep one shared display image and an original preview', { timeout: 5000 }, async t => {
  const { en, zh, fetch, screen, control, saved, wallpaper } = await settingsApp(t, ['depth', 'sharp']);
  for (const dict of [en, zh]) for (const key of ['parallax', 'parallaxOff', 'parallaxMode', 'parallaxMode.depth', 'parallaxMode.sharp']) assert.ok(dict[key]);
  assert.equal(control('parallaxMode').props.value, 'depth');
  assert.deepEqual(control('parallaxMode').children.map(option => option.props.value), ['depth', 'sharp']);
  assert.equal(control('parallax').props.value, 45);
  assert.equal(control('parallax').props.disabled, false);
  assert.equal(control('parallaxHint'), undefined);
  assert.match(wallpaper(), /html\[data-bdt-parallax-active\]::before\{display:none\}/);
  assert.match(wallpaper(), /\[data-bdt-sidebar-image\]>\[data-bdt-sidebar-canvas\]/);
  assert.equal(screen().find(node => node.props.className === 'bdt-preview-image').props.src, IMAGE_URL);

  control('parallaxMode').props.onChange({ target: { value: 'sharp' } });
  assert.equal(saved().parallaxMode, 'sharp');
  assert.equal(control('parallax').props.disabled, false);
  assert.equal(control('parallax').props.value, 45);
  assert.equal(control('parallax').props.max, 100);
  assert.match(wallpaper(), /html\[data-bdt-parallax-active\]::before\{display:none\}/);
  assert.match(wallpaper(), /html\[data-bdt-parallax-active\] \[data-bdt-sidebar-image\]\{background-image:none!important\}/);
  control('parallax').props.onChange({ target: { value: '0' } });
  assert.equal(saved().parallaxStrength, 0);
  assert.equal(control('parallax').props['aria-valuetext'], en.parallaxOff);
  assert.doesNotMatch(wallpaper(), /data-bdt-parallax-active/);
  assert.equal(fetch.mock.callCount(), 1, 'settings changes do not refresh the original');
});

for (const [language, filename] of [['en', 'sharp-install.md'], ['zh', 'sharp-install.zh-CN.md']]) {
  test(`unconfigured SHARP shows the ${language} installation guide while depth remains selectable`, { timeout: 5000 }, async t => {
    const app = await settingsApp(t, ['depth'], { language });
    const { control, fetch, wallpaper } = app;
    control('parallaxMode').props.onChange({ target: { value: 'sharp' } });
    assert.equal(control('parallax').props.disabled, true);
    assert.equal(control('parallaxMode').props['aria-describedby'], 'bdt-parallaxHint');
    const [hint, , guide] = control('parallaxHint').children;
    assert.equal(hint, app[language]['parallaxUnavailable.sharp']);
    assert.match(hint, /model-runtime\/sharp/);
    assert.equal(guide.props.href, `https://github.com/nzlov/dsh-bing-wallpaper/blob/main/docs/${filename}`);
    assert.doesNotMatch(wallpaper(), /data-bdt-parallax-active/);

    control('parallaxMode').props.onChange({ target: { value: 'depth' } });
    assert.equal(control('parallax').props.disabled, false);
    assert.equal(control('parallax').props.value, 45);
    assert.equal(control('parallaxHint'), undefined);
    assert.equal(fetch.mock.callCount(), 1);
  });
}
