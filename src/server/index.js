import { readFile } from 'node:fs/promises'
import { createBingSource, ARCHIVE_PATH, DAILY_PATH, DEPTH_PATH, IMAGE_PATH, PALETTE_PATH, SCENE_PATH, MARKET, RESOLUTION, isBingMarket, isBingResolution, isWallpaperImageId } from './bing-source.js'
import { isArchiveDate } from '../shared/archive-date.js'
import { DEFAULT_SETTINGS_PATH } from '../shared/default-settings.js'
import { createDefaultSettingsHandler } from './default-settings.js'
import { bootThemeInjection } from '../shared/boot-theme.js'
import { createDepthService } from './depth-service.js'
import { createImageAnalyzer } from './image-analysis.js'
import { createSharpSceneService } from './sharp-scene.js'
import { SHARP_ASSET_PATH, WEATHER_ASSET_PATH } from '../shared/renderer-assets.js'

// The carrier does not authenticate named routes. Connection is a real dependency.
export const inject = ['webServer', 'connection']

function response(request, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value)
  return new Response(request.method === 'HEAD' ? null : body, {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      ...extraHeaders,
    },
  })
}

function binaryResponse(request, bytes, type, maxAge, extraHeaders = {}) {
  return new Response(request.method === 'HEAD' ? null : bytes, {
    headers: {
      'content-type': type,
      'content-length': String(bytes.byteLength),
      'cache-control': `private, max-age=${maxAge}`,
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      ...extraHeaders,
    },
  })
}

export { SHARP_ASSET_PATH, WEATHER_ASSET_PATH }
const RESOURCE_PATHS = {
  daily: DAILY_PATH, archive: ARCHIVE_PATH, image: IMAGE_PATH, palette: PALETTE_PATH, depth: DEPTH_PATH, scene: SCENE_PATH,
  sharpAsset: SHARP_ASSET_PATH, weatherAsset: WEATHER_ASSET_PATH,
}
const SOURCE_QUERY = ['market', 'resolution']
const IMAGE_QUERY = [...SOURCE_QUERY, 'id']
const SCENE_RETRY_HEADERS = { 'retry-after': '5' }

function waitFor(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    // One disconnected reader must not cancel the refresh other readers share.
    promise.then(value => {
      signal.removeEventListener('abort', abort)
      resolve(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
  })
}

export function createResources({
  source, admit, depth, sharp,
  loadSharpAsset = () => readFile(new URL('../../dist/sharp-renderer.js', import.meta.url)),
  loadWeatherAsset = () => readFile(new URL('../../dist/weather-renderer.js', import.meta.url)),
}) {
  const renderers = {
    sharpAsset: { name: 'SHARP', load: loadSharpAsset },
    weatherAsset: { name: 'Weather', load: loadWeatherAsset },
  }
  const parallaxMetadata = () => ({
    ...(depth?.available ? { parallaxAvailable: true } : {}),
    ...(depth || sharp ? { parallaxModes: [...(depth?.available ? ['depth'] : []), ...(sharp?.available ? ['sharp'] : [])] } : {}),
  })
  async function serve(request, peer, kind) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return response(request, 405, { error: 'Method not allowed' }, { allow: 'GET, HEAD' })
    }
    try {
      // readResource callers have already admitted their Peer. HTTP has no Peer:
      // re-use DSH's signed cookie / Host / Origin policy, never URL authority.
      const admission = peer ? { peer } : admit(request)
      if ('rejection' in admission) return response(request, admission.rejection, { error: 'Authentication required' })
      if (admission.peer.signal.aborted) return response(request, 401, { error: 'Peer expired' })
      if (admission.peer.principal.kind !== 'owner') return response(request, 403, { error: 'Owner access required' })
    } catch {
      // A missing/unavailable auth provider must never turn this into a public proxy.
      return response(request, 503, { error: 'DSH authentication unavailable' })
    }
    if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
    const url = new URL(request.url)
    if (url.pathname !== RESOURCE_PATHS[kind]) return response(request, 404, { error: 'Not found' })
    if (url.search.length > 1024) return response(request, 400, { error: 'Invalid query' })
    const renderer = renderers[kind]
    if (renderer) {
      if (url.search) return response(request, 400, { error: 'Invalid query' })
      try {
        renderer.pending ??= renderer.load().catch(error => { renderer.pending = undefined; throw error })
        const bytes = await waitFor(renderer.pending, request.signal)
        return binaryResponse(request, bytes, 'text/javascript; charset=utf-8', 0)
      } catch {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
        return response(request, 503, { error: `${renderer.name} renderer unavailable` })
      }
    }
    const allowedKeys = kind === 'daily' ? [...SOURCE_QUERY, 'deferPalette', 'force']
      : kind === 'archive' ? [...SOURCE_QUERY, 'deferPalette', 'date', 'force']
      : kind === 'scene' ? [...IMAGE_QUERY, 'v'] : IMAGE_QUERY
    if ([...url.searchParams.keys()].some(name => !allowedKeys.includes(name))
      || allowedKeys.some(name => url.searchParams.getAll(name).length > 1)) {
      return response(request, 400, { error: 'Invalid query' })
    }
    const market = url.searchParams.has('market') ? url.searchParams.get('market') : MARKET
    if (!isBingMarket(market)) return response(request, 400, { error: 'Unsupported Bing market' })
    const resolution = url.searchParams.has('resolution') ? url.searchParams.get('resolution') : RESOLUTION
    if (!isBingResolution(resolution)) return response(request, 400, { error: 'Unsupported Bing resolution' })
    if (kind === 'daily') {
      const deferPalette = url.searchParams.get('deferPalette')
      if (deferPalette !== null && deferPalette !== '1') return response(request, 400, { error: 'Invalid palette mode' })
      try {
        const force = url.searchParams.get('force') === '1'
        const metadata = await waitFor(source.daily(market, resolution, { deferPalette: deferPalette === '1', force }), request.signal)
        return response(request, 200, { ...metadata, ...parallaxMetadata() })
      } catch {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
        return response(request, 502, { error: 'Bing wallpaper unavailable; please retry later' }, { 'retry-after': '60' })
      }
    }
    if (kind === 'archive') {
      if (!['zh-CN', 'en-US'].includes(market)) return response(request, 400, { error: 'Bing archive is unavailable for this source' })
      const deferPalette = url.searchParams.get('deferPalette')
      if (deferPalette !== null && deferPalette !== '1') return response(request, 400, { error: 'Invalid palette mode' })
      const forceParam = url.searchParams.get('force')
      if (forceParam !== null && forceParam !== '1') return response(request, 400, { error: 'Invalid refresh mode' })
      const hasDate = url.searchParams.has('date')
      const date = url.searchParams.get('date')
      if (hasDate && !isArchiveDate(date)) return response(request, 400, { error: 'Invalid archive date' })
      try {
        const payload = await waitFor(
          source.archive(market, resolution, { ...(hasDate ? { date } : {}), deferPalette: deferPalette === '1', force: forceParam === '1' }),
          request.signal,
        )
        // The index is pure metadata; a single day also advertises renderer extras like /daily.
        return response(request, 200, hasDate ? { ...payload, ...parallaxMetadata() } : payload)
      } catch (error) {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
        if (error?.code === 'ARCHIVE_DATE_UNAVAILABLE') {
          return response(request, 404, { error: 'Bing wallpaper is not available for that date' })
        }
        return response(request, 502, { error: 'Bing wallpaper unavailable; please retry later' }, { 'retry-after': '60' })
      }
    }
    const id = url.searchParams.get('id')
    if (!isWallpaperImageId(id, market)) return response(request, 400, { error: 'Invalid Bing image ID' })
    const image = source.image(id, market, resolution)
    if (!image) return response(request, 404, { error: 'Image not cached; refresh daily metadata first' })
    if (kind === 'palette') {
      try {
        const analysis = await waitFor(image.analysisPending ?? Promise.resolve(image.analysis), request.signal)
        if (analysis?.imagePalette) return response(request, 200, analysis)
      } catch {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
      }
      return response(request, 503, { error: 'Wallpaper palette unavailable' })
    }
    if (kind === 'scene') {
      if (!sharp?.available) return response(request, 501, { error: 'SHARP must be configured on the server' })
      try {
        const scene = await waitFor(sharp.getOrStart(image.bytes), request.signal)
        if (!scene) return response(request, 202, { status: 'generating' }, SCENE_RETRY_HEADERS)
        const { bytes, width, height, focalPx, nearDepth } = scene
        return binaryResponse(request, bytes, 'application/octet-stream', 3600, {
          'content-encoding': 'gzip',
          'x-bdt-scene-width': String(width),
          'x-bdt-scene-height': String(height),
          'x-bdt-scene-focal-px': String(focalPx),
          'x-bdt-scene-near-depth': String(nearDepth),
        })
      } catch {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
        return response(request, 503, { error: 'SHARP scene unavailable; please retry later' }, SCENE_RETRY_HEADERS)
      }
    }
    if (kind === 'depth') {
      if (!depth?.available) return response(request, 501, { error: 'Depth parallax requires optional dependency @huggingface/transformers' })
      try {
        const payload = await waitFor(depth.estimate(image.bytes), request.signal)
        return binaryResponse(request, payload, 'application/octet-stream', 86400)
      } catch {
        if (request.signal.aborted) return response(request, 408, { error: 'Request cancelled' })
        return response(request, 503, { error: 'Depth map unavailable; please retry later' }, { 'retry-after': '60' })
      }
    }
    return binaryResponse(request, image.bytes, image.contentType, 3600)
  }
  return {
    daily: (request, peer) => serve(request, peer, 'daily'),
    archive: (request, peer) => serve(request, peer, 'archive'),
    image: (request, peer) => serve(request, peer, 'image'),
    palette: (request, peer) => serve(request, peer, 'palette'),
    depth: (request, peer) => serve(request, peer, 'depth'),
    scene: (request, peer) => serve(request, peer, 'scene'),
    sharpAsset: (request, peer) => serve(request, peer, 'sharpAsset'),
    weatherAsset: (request, peer) => serve(request, peer, 'weatherAsset'),
  }
}

export function apply(ctx) {
  // Structured injection runs before Client plugin loading. No index replacement.
  ctx.on('webserver/index-inject', (table, peer) => {
    if (peer.principal.kind === 'owner') table.push(bootThemeInjection())
  })
  ctx.effect(() => {
    const source = createBingSource({ analyzeImage: createImageAnalyzer() })
    const depth = createDepthService()
    const profileDir = ctx.get?.('profileContext')?.dir
    const sharp = createSharpSceneService({ profileDir })
    const resources = createResources({
      source,
      depth,
      sharp,
      admit: request => ctx.connection.admit({ headers: request.headers }),
    })
    const disposers = []
    function dispose() {
      sharp.dispose()
      depth.dispose()
      source.dispose() // Abort every outstanding upstream fetch before releasing routes.
      for (const dispose of disposers.reverse()) dispose()
    }
    try {
      // webServer.register() returns a plain disposer; it is not context-owned.
      for (const [name, path] of Object.entries(RESOURCE_PATHS)) {
        disposers.push(ctx.webServer.register({ kind: 'exact', path, resource: resources[name] }))
      }
      disposers.push(ctx.webServer.register({
        kind: 'exact', path: DEFAULT_SETTINGS_PATH,
        handler: createDefaultSettingsHandler(profileDir, request => ctx.connection.admit(request)),
      }))
    } catch (error) {
      dispose()
      throw error
    }
    return dispose
  })
}
