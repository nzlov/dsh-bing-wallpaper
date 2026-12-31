// Intentionally dependency-free: each source uses only its fixed HTTPS origin.
import { createHash } from 'node:crypto'
import { isArchiveDate } from '../shared/archive-date.js'

export const MARKET = 'zh-CN'
export const RESOLUTION = '1080p'
export const RESOLUTIONS = Object.freeze(['1080p', '2k', '4k'])
export const MARKETS = Object.freeze(['zh-CN', 'en-US', 'nasa'])
export const DAILY_PATH = '/bing-daily-theme/api/daily'
export const ARCHIVE_PATH = '/bing-daily-theme/api/archive'
export const IMAGE_PATH = '/bing-daily-theme/api/image'
export const PALETTE_PATH = '/bing-daily-theme/api/palette'
export const DEPTH_PATH = '/bing-daily-theme/api/depth'
export const SCENE_PATH = '/bing-daily-theme/api/scene'
export const NASA_ORIGIN = 'https://www.nasa.gov'
export const NASA_PAGE_URL = `${NASA_ORIGIN}/image-of-the-day/`
const BING_ORIGINS = new Map([
  ['zh-CN', 'https://cn.bing.com'],
  ['en-US', 'https://www.bing.com'],
])
const NASA_WIDTHS = Object.freeze({ '1080p': 1920, '2k': 2560, '4k': 3840 })
const NASA_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
const HTML_ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }
// Bing keeps a short rolling window of previous daily images in its archive feed.
const BING_ARCHIVE_DAYS = 8

export function isBingMarket(market) {
  return BING_ORIGINS.has(market) || market === 'nasa'
}

export function isBingResolution(resolution) {
  return RESOLUTIONS.includes(resolution)
}

export function upstreamImageUrl(origin, id, resolution = RESOLUTION) {
  if (resolution === '2k') {
    const uhdId = id.replace(/_1920x1080\.jpg$/, '_UHD.jpg')
    return `${origin}/th?id=${encodeURIComponent(uhdId)}&w=2560&h=1440&rs=1&c=4`
  }
  if (resolution === '4k') {
    const uhdId = id.replace(/_1920x1080\.jpg$/, '_UHD.jpg')
    return `${origin}/th?id=${encodeURIComponent(uhdId)}`
  }
  return `${origin}/th?id=${encodeURIComponent(id)}`
}

export function upstreamNasaImageUrl(pathname, resolution = RESOLUTION) {
  if (pathname.startsWith('/wp-content/uploads/')) {
    return `${NASA_ORIGIN}${pathname}?w=${NASA_WIDTHS[resolution] ?? 1920}`
  }
  return `${NASA_ORIGIN}${pathname}`
}

function isSafeBingUrl(url) {
  return [...BING_ORIGINS.values()].includes(url.origin) && !url.username && !url.password
}

function isSafeNasaUrl(url) {
  return url.origin === NASA_ORIGIN && !url.username && !url.password
}

// No URLs, query strings, slashes, percent escapes, or alternate Bing resources.
export function isBingImageId(id) {
  return typeof id === 'string' && id.length <= 240
    && /^OHR\.[A-Za-z0-9][A-Za-z0-9_-]*_1920x1080\.jpg$/.test(id)
}

export function isNasaImageId(id) {
  return typeof id === 'string' && id.length <= 240
    && /^NASA\.[a-f0-9]{16}\.(?:jpg|jpeg|png|webp)$/.test(id)
}

export function isWallpaperImageId(id, market = MARKET) {
  return market === 'nasa' ? isNasaImageId(id) : isBingImageId(id)
}

export class BingSourceError extends Error {}

function decodeHtml(value) {
  if (typeof value !== 'string' || !value.includes('&')) return value || ''
  return value.replace(/&(?:(amp|quot|apos|lt|gt)|#(\d+)|#x([0-9a-fA-F]+));/g, (match, named, dec, hex) => {
    if (named) return HTML_ENTITIES[named]
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16)
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return ''
    return String.fromCodePoint(code)
  })
}

function hasValidImageMagic(bytes, type) {
  if (type === 'image/jpeg') {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  }
  if (type === 'image/png') {
    return bytes.byteLength >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  }
  if (type === 'image/webp') {
    return bytes.byteLength >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  }
  return false
}

function parseDate(value) {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) throw new BingSourceError('Invalid Bing date')
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BingSourceError('Invalid Bing date')
  }
  return date
}

function parseArchiveImage(image, market, resolution = RESOLUTION) {
  const origin = BING_ORIGINS.get(market)
  if (!image || typeof image.url !== 'string' || image.url.length > 2048) {
    throw new BingSourceError('Missing Bing image')
  }
  let url
  try { url = new URL(image.url, origin) } catch { throw new BingSourceError('Invalid Bing image URL') }
  const id = url.searchParams.get('id')
  if (!isSafeBingUrl(url) || url.pathname !== '/th'
    || url.hash || url.searchParams.getAll('id').length !== 1 || !isBingImageId(id)) {
    throw new BingSourceError('Invalid Bing image ID')
  }
  let copyrightUrl = `${origin}/`
  if (typeof image.copyrightlink === 'string' && image.copyrightlink.length <= 2048) {
    try {
      const link = new URL(image.copyrightlink, origin)
      if (isSafeBingUrl(link)) copyrightUrl = link.href
    } catch { /* Never pass an arbitrary or executable URL to the Client. */ }
  }
  const params = []
  if (market !== MARKET) params.push(`market=${market}`)
  if (resolution !== RESOLUTION) params.push(`resolution=${resolution}`)
  params.push(`id=${encodeURIComponent(id)}`)
  return {
    id,
    metadata: {
      date: parseDate(image.startdate),
      title: typeof image.title === 'string' ? image.title.slice(0, 300) : '',
      copyright: typeof image.copyright === 'string' ? image.copyright.slice(0, 1000) : '',
      copyrightUrl,
      imageUrl: `${IMAGE_PATH}?${params.join('&')}`,
      market,
      ...(resolution !== RESOLUTION ? { resolution } : {}),
    },
  }
}

function parseArchive(bytes, market, resolution = RESOLUTION) {
  let image
  try { image = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).images?.[0] } catch {
    throw new BingSourceError('Invalid Bing archive JSON')
  }
  return parseArchiveImage(image, market, resolution)
}

function parseArchiveList(bytes, market, resolution = RESOLUTION) {
  let images
  try { images = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).images } catch {
    throw new BingSourceError('Invalid Bing archive JSON')
  }
  if (!Array.isArray(images) || images.length === 0) throw new BingSourceError('Invalid Bing archive JSON')
  const days = []
  const seen = new Set()
  for (const image of images.slice(0, BING_ARCHIVE_DAYS)) {
    let record
    try { record = parseArchiveImage(image, market, resolution) } catch { continue }
    if (seen.has(record.metadata.date)) continue
    seen.add(record.metadata.date)
    days.push(record)
  }
  if (!days.length) throw new BingSourceError('Invalid Bing archive JSON')
  return days.sort((left, right) => right.metadata.date.localeCompare(left.metadata.date))
}

function parseNasaImageCandidate(raw, resolution) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return null
  const decoded = decodeHtml(raw).trim()
  if (!decoded || decoded.length > 2048) return null
  let url
  try { url = new URL(decoded, NASA_ORIGIN) } catch { return null }
  if (!isSafeNasaUrl(url) || url.hash) return null
  const segments = url.pathname.split('/')
  if (segments.some(segment => segment === '.' || segment === '..')) return null
  const extMatch = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\.(jpg|jpeg|png|webp)$/i.exec(url.pathname)
  if (!extMatch) return null
  const ext = extMatch[1].toLowerCase()
  const hash = createHash('sha256').update(url.pathname).digest('hex').slice(0, 16)
  return {
    id: `NASA.${hash}.${ext}`,
    url: upstreamNasaImageUrl(url.pathname, resolution),
  }
}

function parseNasaPage(bytes, resolution = RESOLUTION, date) {
  let page
  try { page = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
    throw new BingSourceError('Invalid NASA page encoding')
  }
  const start = page.indexOf('hds-gallery-item-single hds-gallery-image')
  const item = start >= 0 ? page.slice(start, start + 4000) : ''

  let primary = '', caption = '', link = ''
  if (item) {
    primary = item.match(/<img[^>]*?\bsrc="([^"]+)"/i)?.[1] ?? ''
    caption = item.match(/class="hds-gallery-item-caption[^"]*">([^<]*)<\/div>/i)?.[1] ?? ''
    link = item.match(/<a[^>]*?\bclass="hds-gallery-item-link[^"]*"[^>]*?\bhref="([^"]+)"/i)?.[1]
      ?? item.match(/<a[^>]*?\bhref="([^"]+)"[^>]*?\bclass="hds-gallery-item-link[^"]*"/i)?.[1]
      ?? ''
  }
  const fallback = page.match(/<meta[^>]*?\bproperty="og:image"[^>]*?\bcontent="([^"]+)"/i)?.[1]
    ?? page.match(/<meta[^>]*?\bcontent="([^"]+)"[^>]*?\bproperty="og:image"/i)?.[1]
    ?? page.match(/<meta[^>]*?\bname="twitter:image"[^>]*?\bcontent="([^"]+)"/i)?.[1]
    ?? page.match(/<meta[^>]*?\bcontent="([^"]+)"[^>]*?\bname="twitter:image"/i)?.[1]
    ?? ''

  const candidates = []
  for (const raw of [primary, fallback]) {
    const candidate = parseNasaImageCandidate(raw, resolution)
    if (candidate && !candidates.some(existing => existing.id === candidate.id)) {
      candidates.push(candidate)
    }
  }
  if (!candidates.length) throw new BingSourceError('Missing NASA image')

  let copyrightUrl = NASA_PAGE_URL
  if (link && link.length <= 2048) {
    try {
      const parsed = new URL(decodeHtml(link).trim(), NASA_ORIGIN)
      if (isSafeNasaUrl(parsed)) copyrightUrl = parsed.href
    } catch { /* Never pass an arbitrary or executable URL to the Client. */ }
  }
  return {
    candidates,
    date,
    title: decodeHtml(caption).replace(/\s+/g, ' ').trim().slice(0, 300),
    copyright: '',
    copyrightUrl,
  }
}

async function readLimited(response, limit) {
  const length = response.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) {
    await response.body?.cancel().catch(() => {})
    throw new BingSourceError('Bing response exceeds size limit')
  }
  if (!response.body) throw new BingSourceError('Empty Bing response')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new BingSourceError('Bing response exceeds size limit')
      chunks.push(value)
    }
    if (!size) throw new BingSourceError('Empty Bing response')
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
    return bytes
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export function createBingSource({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timeoutMs = 30_000,
  metadataMaxBytes = 128 * 1024,
  nasaMetadataMaxBytes = 2 * 1024 * 1024,
  imageMaxBytes = 16 * 1024 * 1024,
  refreshMs = 60 * 60 * 1000,
  retryMs = 60 * 1000,
  archiveTtlMs = 5 * 60 * 1000,
  analyzeImage,
} = {}) {
  let disposed = false
  let warnedAboutFfmpeg = false
  const lifetime = new AbortController()
  // No shared fallback or cache admission across markets or resolutions.
  const states = new Map()
  for (const market of MARKETS) {
    for (const resolution of RESOLUTIONS) {
      states.set(`${market}:${resolution}`, {
        snapshot: undefined,
        nextCheck: 0,
        stale: false,
        pending: undefined,
        images: new Map(),
        archive: { fetchedAt: 0, version: 0, days: [], pending: undefined, missing: new Set(), images: new Map() },
      })
    }
  }
  const controllers = new Set()

  async function download(url, kind) {
    if (disposed) throw new BingSourceError('Bing source disposed')
    const controller = new AbortController()
    controllers.add(controller)
    const timer = setTimeout(() => controller.abort(new BingSourceError('Bing request timed out')), timeoutMs)
    const accept = kind === 'image' ? 'image/jpeg'
      : kind === 'nasa-image' ? (/[.]webp(?:[?]|$)/i.test(url) ? 'image/webp, image/jpeg, image/png' : 'image/jpeg, image/png')
      : kind === 'nasa-page' ? 'text/html'
      : 'application/json'
    const limit = kind === 'image' || kind === 'nasa-image' ? imageMaxBytes
      : kind === 'nasa-page' ? nasaMetadataMaxBytes
      : metadataMaxBytes
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: controller.signal,
        headers: { accept },
      })
      if (!response.ok || response.redirected || (response.url && response.url !== url)) {
        await response.body?.cancel().catch(() => {})
        throw new BingSourceError('Bing upstream request failed')
      }
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      const validType = kind === 'image' ? type === 'image/jpeg'
        : kind === 'nasa-image' ? NASA_IMAGE_TYPES.has(type)
        : kind === 'nasa-page' ? type === 'text/html'
        : ['application/json', 'text/javascript'].includes(type)
      if (!validType) {
        await response.body?.cancel().catch(() => {})
        throw new BingSourceError('Unexpected Bing response type')
      }
      const bytes = await readLimited(response, limit)
      controller.signal.throwIfAborted()
      if ((kind === 'image' || kind === 'nasa-image') && !hasValidImageMagic(bytes, type)) {
        throw new BingSourceError(kind === 'image' ? 'Invalid Bing JPEG' : 'Invalid NASA image')
      }
      return kind === 'nasa-image' ? { bytes, contentType: type } : bytes
    } finally {
      clearTimeout(timer)
      controllers.delete(controller)
    }
  }

  function attachAnalysis(image) {
    if (!analyzeImage) return
    image.analysisPending = Promise.resolve().then(() => analyzeImage(image.bytes, lifetime.signal))
      .catch(error => {
        if (lifetime.signal.aborted) return null
        if (error?.code === 'ERR_WEBP_FFMPEG_UNAVAILABLE') {
          if (warnedAboutFfmpeg) return null
          warnedAboutFfmpeg = true
        }
        console.warn('[dsh-bing-wallpaper] Wallpaper analysis failed (%s). %s', image.contentType, error?.message ?? String(error))
        return null
      })
      .then(analysis => { image.analysis = analysis ?? null; return image.analysis })
      .finally(() => { image.analysisPending = undefined })
  }

  function publish(state, id, image, metadata) {
    if (disposed) throw new BingSourceError('Bing source disposed')
    // Atomic publication: a failed new download never replaces the old picture.
    state.images.delete(id)
    state.images.set(id, image)
    while (state.images.size > 2) state.images.delete(state.images.keys().next().value)
    state.snapshot = { metadata, image }
    state.stale = false
    state.nextCheck = now() + refreshMs
  }

  // Daily refreshes keep their small rolling pair; browsed archive days have their own cache.
  function cachedImage(state, id) {
    return state.images.get(id) ?? state.archive.images.get(id)
  }

  function publishArchiveImage(state, id, image) {
    if (disposed) throw new BingSourceError('Bing source disposed')
    const images = state.archive.images
    images.delete(id)
    images.set(id, image)
    while (images.size > BING_ARCHIVE_DAYS) images.delete(images.keys().next().value)
  }

  async function loadArchive(market, resolution, state, { force = false } = {}) {
    const archive = state.archive
    if (!force && archive.days.length && now() < archive.fetchedAt + archiveTtlMs) return archive.days
    if (!archive.pending) {
      const origin = BING_ORIGINS.get(market)
      const archiveUrl = `${origin}/HPImageArchive.aspx?format=js&idx=0&n=${BING_ARCHIVE_DAYS}&mkt=${market}`
      archive.pending = (async () => {
        const days = parseArchiveList(await download(archiveUrl, 'metadata'), market, resolution)
        if (disposed) throw new BingSourceError('Bing source disposed')
        archive.days = days
        archive.fetchedAt = now()
        archive.version++
        archive.missing.clear()
        return days
      })().finally(() => { archive.pending = undefined })
    }
    return archive.pending
  }

  async function refreshNasa(resolution, state) {
    try {
      const date = new Date(now()).toISOString().slice(0, 10)
      const record = parseNasaPage(await download(NASA_PAGE_URL, 'nasa-page'), resolution, date)
      let chosenId, image, reusedImage, lastError
      for (const candidate of record.candidates) {
        const cached = state.images.get(candidate.id)
        if (cached) {
          chosenId = candidate.id
          image = reusedImage = cached
          break
        }
        try {
          const downloaded = await download(candidate.url, 'nasa-image')
          image = { bytes: downloaded.bytes, contentType: downloaded.contentType }
          attachAnalysis(image)
          chosenId = candidate.id
          break
        } catch (error) {
          if (disposed) throw error
          lastError = error
        }
      }
      if (!image || !chosenId) throw lastError ?? new BingSourceError('NASA image unavailable')
      const params = ['market=nasa']
      if (resolution !== RESOLUTION) params.push(`resolution=${resolution}`)
      params.push(`id=${encodeURIComponent(chosenId)}`)
      const metadata = {
        date: record.date,
        title: record.title,
        copyright: record.copyright,
        copyrightUrl: record.copyrightUrl,
        imageUrl: `${IMAGE_PATH}?${params.join('&')}`,
        market: 'nasa',
        ...(resolution !== RESOLUTION ? { resolution } : {}),
      }
      publish(state, chosenId, image, metadata)
      return reusedImage
    } catch (error) {
      state.stale = true
      state.nextCheck = now() + retryMs
      if (disposed || !state.snapshot) throw error
    }
  }

  async function refresh(market, resolution, state) {
    if (market === 'nasa') return refreshNasa(resolution, state)
    const origin = BING_ORIGINS.get(market)
    try {
      const archiveUrl = `${origin}/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=${market}`
      const record = parseArchive(await download(archiveUrl, 'metadata'), market, resolution)
      const reusedImage = cachedImage(state, record.id)
      let image = reusedImage
      if (!image) {
        // Archive URLs only admit an ID; construct only fixed Bing resolution URLs.
        const url = upstreamImageUrl(origin, record.id, resolution)
        const bytes = await download(url, 'image')
        image = { bytes, contentType: 'image/jpeg' }
        attachAnalysis(image)
      }
      publish(state, record.id, image, record.metadata)
      return reusedImage
    } catch (error) {
      state.stale = true
      state.nextCheck = now() + retryMs
      if (disposed || !state.snapshot) throw error
    }
  }

  return {
    async daily(market = MARKET, resolution = RESOLUTION, { deferPalette = false, force = false } = {}) {
      if (disposed) throw new BingSourceError('Bing source disposed')
      if (!isBingMarket(market)) throw new BingSourceError('Unsupported Bing market')
      if (!isBingResolution(resolution)) throw new BingSourceError('Unsupported Bing resolution')
      const state = states.get(`${market}:${resolution}`)
      if (!state.pending && (force || now() >= state.nextCheck)) {
        state.pending = refresh(market, resolution, state).finally(() => { state.pending = undefined })
      }
      const reusedImage = state.pending && await state.pending
      if (disposed) throw new BingSourceError('Bing source disposed')
      if (force && reusedImage?.analysis === null && !reusedImage.analysisPending) {
        attachAnalysis(reusedImage)
      }
      if (!state.snapshot) throw new BingSourceError('Bing temporarily unavailable')
      const { metadata, image } = state.snapshot
      const stale = state.stale
      const analysis = deferPalette ? image.analysis : await (image.analysisPending ?? image.analysis)
      if (disposed) throw new BingSourceError('Bing source disposed')
      return {
        ...metadata, ...analysis,
        ...(deferPalette && image.analysisPending ? { palettePending: true } : {}),
        ...(stale ? { stale: true } : {}),
      }
    },
    async archive(market = MARKET, resolution = RESOLUTION, { date, deferPalette = false, force = false } = {}) {
      if (disposed) throw new BingSourceError('Bing source disposed')
      if (!isBingMarket(market)) throw new BingSourceError('Unsupported Bing market')
      if (!isBingResolution(resolution)) throw new BingSourceError('Unsupported Bing resolution')
      if (!BING_ORIGINS.has(market)) throw new BingSourceError('Bing archive is unavailable for this market')
      const state = states.get(`${market}:${resolution}`)
      const archive = state.archive
      if (date === undefined) {
        const days = await loadArchive(market, resolution, state, { force })
        if (disposed) throw new BingSourceError('Bing source disposed')
        return {
          market,
          ...(resolution !== RESOLUTION ? { resolution } : {}),
          days: days.map(record => record.metadata),
        }
      }
      if (!isArchiveDate(date)) throw new BingSourceError('Invalid archive date')
      const versionBefore = archive.version
      let days = await loadArchive(market, resolution, state, { force })
      let record = days.find(candidate => candidate.metadata.date === date)
      if (!record && !archive.missing.has(date) && archive.version === versionBefore) {
        // The cached window may have rolled over; refresh it once before reporting a gap.
        days = await loadArchive(market, resolution, state, { force: true })
        record = days.find(candidate => candidate.metadata.date === date)
      }
      if (!record) {
        archive.missing.add(date)
        const error = new BingSourceError('Bing archive has no image for that date')
        error.code = 'ARCHIVE_DATE_UNAVAILABLE'
        throw error
      }
      let image = cachedImage(state, record.id)
      if (!image) {
        // Archive metadata only contributes an admitted ID; the upstream URL is fixed here.
        const bytes = await download(upstreamImageUrl(BING_ORIGINS.get(market), record.id, resolution), 'image')
        if (disposed) throw new BingSourceError('Bing source disposed')
        image = { bytes, contentType: 'image/jpeg' }
        attachAnalysis(image)
        publishArchiveImage(state, record.id, image)
      }
      if (disposed) throw new BingSourceError('Bing source disposed')
      const analysis = deferPalette ? image.analysis : await (image.analysisPending ?? image.analysis)
      if (disposed) throw new BingSourceError('Bing source disposed')
      return {
        ...record.metadata, ...analysis,
        ...(deferPalette && image.analysisPending ? { palettePending: true } : {}),
      }
    },
    image(id, market = MARKET, resolution = RESOLUTION) {
      if (disposed || !isBingMarket(market) || !isBingResolution(resolution) || !isWallpaperImageId(id, market)) return undefined
      // Even syntactically valid IDs must have been admitted for this market and resolution.
      return cachedImage(states.get(`${market}:${resolution}`), id)
    },
    dispose() {
      disposed = true
      lifetime.abort(new BingSourceError('Bing source disposed'))
      for (const controller of controllers) controller.abort(new BingSourceError('Bing source disposed'))
      controllers.clear()
      for (const state of states.values()) {
        state.images.clear()
        state.archive.images.clear()
        state.archive.days = []
        state.archive.missing.clear()
        state.snapshot = undefined
      }
    },
  }
}
