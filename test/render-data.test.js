import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deflateSync, gunzipSync, gzipSync } from 'node:zlib'
import jpeg from 'jpeg-js'
import { createBingSource, DAILY_PATH, SCENE_PATH } from '../src/server/bing-source.js'
import { createResources, SHARP_ASSET_PATH, WEATHER_ASSET_PATH } from '@nzlov/dsh-bing-wallpaper'
import { createImageAnalyzer } from '../src/server/image-analysis.js'
import { createSharpSceneService } from '../src/server/sharp-scene.js'

const id = 'OHR.Palette_ZH-CN_1920x1080.jpg'
const pixels = Buffer.from(Array.from({ length: 24 * 16 }, () => [208, 41, 28, 255]).flat())
const image = jpeg.encode({ width: 24, height: 16, data: pixels }, 85).data
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })
const request = (pathname, init) => new Request(`https://dsh.test${pathname}`, init)

test('a deferred daily response releases the photo while normal metadata and palette readers share analysis', { timeout: 5000 }, async t => {
  const analyze = createImageAnalyzer()
  const gate = Promise.withResolvers()
  let analyzes = 0
  const source = createBingSource({
    async analyzeImage(bytes, signal) { analyzes++; await gate.promise; return analyze(bytes, signal) },
    async fetchImpl(url) {
      return url.includes('HPImageArchive')
        ? Response.json({ images: [{ startdate: '20261127', url: `/th?id=${id}` }] })
        : new Response(image, { headers: { 'content-type': 'image/jpeg' } })
    },
  })
  t.after(() => { gate.resolve(); source.dispose() })
  const api = createResources({ source, admit: () => ({ rejection: 401 }) })
  const legacy = source.daily()
  const deferred = await api.daily(request(`${DAILY_PATH}?deferPalette=1`), owner())
  const fast = await deferred.json()
  assert.equal(deferred.status, 200)
  assert.equal(fast.palettePending, true)
  assert.equal(fast.imagePalette, undefined)
  assert.equal((await api.image(request(fast.imageUrl), owner())).status, 200)
  const paletteUrl = fast.imageUrl.replace('/api/image?', '/api/palette?')
  assert.equal((await api.palette(request(paletteUrl))).status, 401)
  assert.equal((await api.palette(request(paletteUrl.replace('?id=', '?market=en-US&id=')), owner())).status, 404)
  const colors = api.palette(request(paletteUrl), owner())
  gate.resolve()
  const [a, b, ready] = await Promise.all([legacy, source.daily(), colors])
  assert.deepEqual(b, a)
  assert.deepEqual([a.imageWidth, a.imageHeight], [24, 16])
  assert.ok(a.imagePalette.content[0][0] > 190)
  assert.equal((await source.daily()).imagePalette, a.imagePalette)
  assert.equal(ready.status, 200)
  assert.deepEqual((await ready.json()).imagePalette, a.imagePalette)
  assert.deepEqual(await (await api.daily(request(`${DAILY_PATH}?deferPalette=1`), owner())).json(), a)
  assert.equal(analyzes, 1)
})

test('force retries failed analysis of the same photo and all readers share the retry', async t => {
  const gate = Promise.withResolvers()
  const imagePalette = [208, 41, 28]
  let analyzes = 0, archives = 0, downloads = 0
  const source = createBingSource({
    async analyzeImage() {
      if (++analyzes === 1) return null
      await gate.promise
      return { imagePalette }
    },
    async fetchImpl(url) {
      if (url.includes('HPImageArchive')) {
        archives++
        return Response.json({ images: [{ startdate: '20261127', url: `/th?id=${id}` }] })
      }
      downloads++
      return new Response(image, { headers: { 'content-type': 'image/jpeg' } })
    },
  })
  t.after(() => { gate.resolve(); source.dispose() })
  const api = createResources({ source, admit: () => ({ rejection: 401 }) })
  const first = await source.daily()
  const paletteUrl = first.imageUrl.replace('/api/image?', '/api/palette?')
  assert.equal((await api.palette(request(paletteUrl), owner())).status, 503)
  assert.equal((await source.daily()).imagePalette, undefined)
  assert.equal(analyzes, 1)

  const force = () => api.daily(request(`${DAILY_PATH}?force=1&deferPalette=1`), owner())
  const responses = await Promise.all([force(), force(), force()])
  for (const response of responses) assert.equal((await response.json()).palettePending, true)
  assert.deepEqual([archives, downloads, analyzes], [2, 1, 2])
  const palette = api.palette(request(paletteUrl), owner())
  gate.resolve()
  assert.deepEqual(await (await palette).json(), { imagePalette })
  assert.equal((await (await force()).json()).palettePending, undefined)
  assert.deepEqual([archives, downloads, analyzes], [3, 1, 2])
})

test('image analyzer shares a SHA-256 task across byte-identical buffers and releases failed tasks', async () => {
  const analyze = createImageAnalyzer()
  const { signal } = new AbortController()
  const corrupted = Buffer.from([0xff, 0xd8])
  const bad = analyze(corrupted, signal)
  assert.equal(analyze(Buffer.from(corrupted), signal), bad)
  const first = analyze(image, signal)
  assert.equal(analyze(new Uint8Array(image), signal), first)
  await assert.rejects(bad)
  const result = await first
  assert.deepEqual([result.imageWidth, result.imageHeight], [24, 16])
  const retry = analyze(corrupted, signal)
  assert.notEqual(retry, bad)
  await assert.rejects(retry)
})

const sceneUrl = `${SCENE_PATH}?v=3&resolution=4k&id=${id}`
const splat = Buffer.alloc(32)
const compressed = gzipSync(splat)
const sceneHeader = Buffer.alloc(32)
sceneHeader.write('BDS1')
sceneHeader.writeUInt32LE(1920, 4)
sceneHeader.writeUInt32LE(1080, 8)
sceneHeader.writeDoubleLE(1260.5, 12)
sceneHeader.writeDoubleLE(1.5, 20)
sceneHeader.writeUInt32LE(1, 28)
const sceneFile = Buffer.concat([sceneHeader, compressed])

async function sharpFixture(t, run) {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'bdt-scene-route-'))
  const checkpoint = path.join(cacheDir, 'model.pt')
  await writeFile(checkpoint, 'fixture weights')
  const sharp = createSharpSceneService({ python: process.execPath, checkpoint, cacheDir, run })
  t.after(async () => {
    sharp.dispose()
    await rm(cacheDir, { recursive: true, force: true })
  })
  return sharp
}

async function assertGenerating(response) {
  assert.equal(response.status, 202)
  assert.equal(response.headers.get('retry-after'), '5')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.deepEqual(await response.json(), { status: 'generating' })
}

test('SHARP reports pending and serves gzip with camera metadata after shared generation', { timeout: 5000 }, async t => {
  const wanted = sceneUrl
  let ready = false
  const source = {
    async daily() { ready = true; return { date: '2026-11-27' } },
    image(candidate, _market, resolution) {
      if (ready && candidate === id && resolution === '4k') return { bytes: Buffer.from(image) }
    },
  }
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  t.after(() => finish.resolve())
  let runs = 0
  const sharp = await sharpFixture(t, async (_python, [, , , output], { signal }) => {
    runs++
    started.resolve()
    await finish.promise
    signal.throwIfAborted()
    await writeFile(output, sceneFile)
  })
  const resources = createResources({ source, sharp, depth: { available: true }, admit: () => ({ rejection: 401 }) })
  assert.equal((await resources.scene(request(wanted))).status, 401)
  assert.equal((await resources.scene(request(wanted), { ...owner(), principal: { kind: 'guest' } })).status, 403)
  assert.equal((await resources.scene(request(wanted), owner())).status, 404)
  const daily = await resources.daily(request(DAILY_PATH), owner())
  assert.deepEqual((await daily.json()).parallaxModes, ['depth', 'sharp'])
  for (const query of [`${wanted}&x=1`, `${wanted}&id=${id}`, `${SCENE_PATH}?id=bad`]) {
    assert.equal((await resources.scene(request(query), owner())).status, 400)
  }
  const pendingHead = await resources.scene(request(wanted, { method: 'HEAD' }), owner())
  assert.equal(pendingHead.status, 202)
  assert.equal(pendingHead.body, null)
  await started.promise

  const client = new AbortController()
  const cancelled = resources.scene(request(wanted, { signal: client.signal }), owner())
  client.abort()
  assert.equal((await cancelled).status, 408)

  const pendingGet = await resources.scene(request(wanted), owner())
  await assertGenerating(pendingGet)
  assert.deepEqual([...pendingHead.headers], [...pendingGet.headers])

  finish.resolve()
  await sharp.load(image)
  const head = await resources.scene(request(wanted, { method: 'HEAD' }), owner())
  assert.equal(head.status, 200)
  const result = await resources.scene(request(wanted), owner())
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('content-type'), 'application/octet-stream')
  assert.equal(result.headers.get('content-encoding'), 'gzip')
  assert.equal(result.headers.get('content-length'), String(compressed.length))
  assert.equal(result.headers.get('x-bdt-scene-width'), '1920')
  assert.equal(result.headers.get('x-bdt-scene-height'), '1080')
  assert.equal(result.headers.get('x-bdt-scene-focal-px'), '1260.5')
  assert.equal(result.headers.get('x-bdt-scene-near-depth'), '1.5')
  assert.deepEqual(gunzipSync(Buffer.from(await result.arrayBuffer())), splat)
  assert.deepEqual([...head.headers], [...result.headers])
  assert.equal(await head.text(), '')
  assert.equal(runs, 1)
  const unconfigured = createResources({ source })
  assert.equal((await unconfigured.scene(request(wanted), owner())).status, 501)
})

test('SHARP polls can observe a background failure and restart after the cooldown', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 })
  const warn = t.mock.method(console, 'warn', () => {})
  const fail = Promise.withResolvers()
  t.after(() => fail.resolve())
  let runs = 0
  const sharp = await sharpFixture(t, async (_python, [, , , output]) => {
    if (++runs === 1) {
      await fail.promise
      throw new Error('private mock runtime details')
    }
    await writeFile(output, sceneFile)
  })
  const { scene } = createResources({ source: { image: () => ({ bytes: image }) }, sharp })
  const poll = () => scene(request(sceneUrl), owner())

  await assertGenerating(await poll())
  const failed = assert.rejects(sharp.load(image), /private mock runtime details/)
  fail.resolve()
  await failed

  t.mock.timers.tick(5000)
  const unavailable = await poll()
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.headers.get('retry-after'), '5')
  assert.deepEqual(await unavailable.json(), { error: 'SHARP scene unavailable; please retry later' })
  const head = await scene(request(sceneUrl, { method: 'HEAD' }), owner())
  assert.equal(head.status, 503)
  assert.deepEqual([...head.headers], [...unavailable.headers])
  assert.equal(head.body, null)
  assert.equal(runs, 1)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[dsh-bing-wallpaper] SHARP scene generation failed. %s', 'private mock runtime details'],
  ])

  t.mock.timers.tick(5000)
  await assertGenerating(await poll())
  await sharp.load(image)
  assert.equal((await poll()).status, 200)
  assert.equal(runs, 2)
})

for (const { name, path, resource, load } of [
  { name: 'SHARP', path: SHARP_ASSET_PATH, resource: 'sharpAsset', load: 'loadSharpAsset' },
  { name: 'weather', path: WEATHER_ASSET_PATH, resource: 'weatherAsset', load: 'loadWeatherAsset' },
]) {
  test(`optional ${name} script is owner-only and loaded once without a wallpaper request`, async () => {
    let reads = 0
    const code = Buffer.from('export const fixture = true;')
    const serve = createResources({
      admit: () => ({ rejection: 401 }),
      async [load]() { reads++; return code },
    })[resource]
    assert.equal((await serve(request(path))).status, 401)
    assert.equal((await serve(request(`${path}?q=1`), owner())).status, 400)
    assert.equal(reads, 0)
    const [get, head] = await Promise.all([
      serve(request(path), owner()),
      serve(request(path, { method: 'HEAD' }), owner()),
    ])
    assert.equal(reads, 1)
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(get.headers.get('cache-control'), 'private, max-age=0')
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), code)
    assert.equal(head.headers.get('content-length'), String(code.length))
    assert.equal(await head.text(), '')
  })
}

function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'ascii')
    data.copy(out, 8)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const scanlines = Buffer.alloc(height * (1 + width * 4))
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4)
    scanlines[row] = 0
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4
      scanlines[p] = r; scanlines[p + 1] = g; scanlines[p + 2] = b; scanlines[p + 3] = a
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('image analyzer extracts dimensions and palettes from PNG wallpapers', { timeout: 5000 }, async () => {
  const analyze = createImageAnalyzer()
  const png = makeSolidPng(20, 12, [34, 156, 224, 255])
  const result = await analyze(png, new AbortController().signal)
  assert.deepEqual([result.imageWidth, result.imageHeight], [20, 12])
  assert.ok(result.imagePalette.content[0][2] > 180)
})
