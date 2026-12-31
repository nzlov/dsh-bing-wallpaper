import test from 'node:test'
import assert from 'node:assert/strict'
import { ARCHIVE_PATH, IMAGE_PATH, PALETTE_PATH, createBingSource } from '../src/server/bing-source.js'
import { createResources } from '@nzlov/dsh-bing-wallpaper'
import { isArchiveDate } from '../src/shared/archive-date.js'
import { normalizeSettings } from '../src/client/theme/palette.js'

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9])
const DATES = Array.from({ length: 8 }, (_, index) => `2026-12-${String(31 - index).padStart(2, '0')}`)
const IDS = DATES.map((_, index) => `OHR.Hist${index}_ZH-CN1234567890_1920x1080.jpg`)
const owner = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
const jpeg = () => new Response(JPEG, { headers: { 'content-type': 'image/jpeg' } })
const request = (path, options = {}) => new Request(`http://x${path}`, options)
const INDEX_URL = 'https://cn.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&mkt=zh-CN'

function archiveImage(date, index = DATES.indexOf(date)) {
  return {
    startdate: date.replaceAll('-', ''),
    title: `Title ${date}`,
    copyright: `© Photographer ${date}`,
    copyrightlink: `https://www.bing.com/search?q=${date}`,
    url: `/th?id=${IDS[index]}&rf=LaDigue_1920x1080.jpg&pid=hp`,
  }
}

function archivePayload() {
  // Upstream order is irrelevant: the index is sorted by validated date.
  return { images: [...DATES].reverse().map(date => archiveImage(date)) }
}

function fixture({ fetchImpl, ...options } = {}) {
  const calls = []
  const source = createBingSource({
    fetchImpl: async (url, init) => {
      calls.push(url)
      if (fetchImpl) {
        const custom = await fetchImpl(url, init)
        if (custom) return custom
      }
      return url.includes('HPImageArchive') ? json(archivePayload()) : jpeg()
    },
    ...options,
  })
  return { source, calls }
}

function apiFor(source) {
  return createResources({ source, admit: () => ({ peer: owner() }) })
}

test('archive dates admit only real calendar days and pins apply to Bing sources only', () => {
  for (const value of ['2026-12-30', '2024-02-29', '2026-01-01']) assert.equal(isArchiveDate(value), true, value)
  for (const value of ['', null, undefined, 20261230, '2026-12-3', '2026-02-30', '2025-02-29', '2026-13-01',
    '2026-12-31T00:00:00Z', ' 2026-12-30', '2026-12-30 ', '0000-00-00']) {
    assert.equal(isArchiveDate(value), false, String(value))
  }
  assert.equal(normalizeSettings({}).pinnedDate, '')
  assert.equal(normalizeSettings({ pinnedDate: '2026-12-28' }).pinnedDate, '2026-12-28')
  assert.equal(normalizeSettings({ market: 'nasa', pinnedDate: '2026-12-28' }).pinnedDate, '')
  assert.equal(normalizeSettings({ market: 'en-US', pinnedDate: '2026-12-28' }).pinnedDate, '2026-12-28')
  assert.equal(normalizeSettings({ pinnedDate: '2026-02-30' }).pinnedDate, '')
})

test('archive index lists eight validated days newest first without trusting upstream image URLs', async () => {
  const { source, calls } = fixture()
  try {
    const index = await source.archive()
    assert.equal(index.market, 'zh-CN')
    assert.equal(index.resolution, undefined)
    assert.deepEqual(index.days.map(day => day.date), DATES)
    assert.deepEqual(index.days[0], {
      date: '2026-12-31',
      title: 'Title 2026-12-31',
      copyright: '© Photographer 2026-12-31',
      copyrightUrl: 'https://www.bing.com/search?q=2026-12-31',
      imageUrl: `${IMAGE_PATH}?id=${IDS[0]}`,
      market: 'zh-CN',
    })
    assert.deepEqual(calls, [INDEX_URL])
    // The index is metadata-only: no image bytes are downloaded or admitted.
    assert.equal(source.image(IDS[0]), undefined)

    const cachedAgain = await source.archive()
    assert.equal(cachedAgain.days.length, 8)
    assert.deepEqual(calls, [INDEX_URL], 'fresh archive windows are reused')

    const global = await source.archive('en-US', '4k')
    assert.equal(global.market, 'en-US')
    assert.equal(global.resolution, '4k')
    assert.equal(global.days[0].imageUrl, `${IMAGE_PATH}?market=en-US&resolution=4k&id=${IDS[0]}`)
    assert.equal(global.days[0].resolution, '4k')
    assert.deepEqual(calls, [INDEX_URL, 'https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&mkt=en-US'])

    await assert.rejects(() => source.archive('nasa'), /archive is unavailable/)
  } finally {
    source.dispose()
  }
})

test('invalid archive entries are skipped and an entirely invalid window fails', async () => {
  const invalid = { images: [
    { ...archiveImage('2026-12-31'), url: '/th?id=https%3A%2F%2Fevil.test%2Fx_1920x1080.jpg' },
    archiveImage('2026-02-30'),
    archiveImage('2026-12-29'),
    archiveImage('2026-12-29', 1),
    archiveImage('2026-12-28'),
  ] }
  const { source } = fixture({ fetchImpl: async url => url.includes('HPImageArchive') ? json(invalid) : null })
  try {
    const index = await source.archive()
    assert.deepEqual(index.days.map(day => day.date), ['2026-12-29', '2026-12-28'])
  } finally {
    source.dispose()
  }
  const broken = fixture({ fetchImpl: async url => url.includes('HPImageArchive') ? json({ images: [{ url: '/th?id=not-an-id' }] }) : null })
  try {
    await assert.rejects(() => broken.source.archive(), /Invalid Bing archive JSON/)
  } finally {
    broken.source.dispose()
  }
})

test('requesting one archived day downloads only that day and serves it through the normal image URL', async () => {
  const { source, calls } = fixture()
  const api = apiFor(source)
  try {
    const indexResponse = await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN`))
    assert.equal(indexResponse.status, 200)
    assert.match(indexResponse.headers.get('cache-control'), /no-store/)
    const index = await indexResponse.json()
    assert.equal(index.days.length, 8)
    assert.equal('market' in index && index.market, 'zh-CN')
    assert.equal(index.parallaxAvailable, undefined)
    assert.deepEqual(calls, [INDEX_URL])

    const date = DATES[4]
    const dayResponse = await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=${date}&deferPalette=1`))
    assert.equal(dayResponse.status, 200)
    const day = await dayResponse.json()
    assert.equal(day.date, date)
    assert.equal(day.title, `Title ${date}`)
    assert.equal(day.market, 'zh-CN')
    assert.equal(day.imageUrl, `${IMAGE_PATH}?id=${IDS[4]}`)
    assert.equal(day.palettePending, undefined, 'no analyzer means nothing is pending')
    assert.equal(day.stale, undefined)
    assert.equal('parallaxAvailable' in day, false)
    assert.deepEqual(calls, [INDEX_URL, `https://cn.bing.com/th?id=${IDS[4]}`])

    const imageResponse = await api.image(request(day.imageUrl))
    assert.equal(imageResponse.status, 200)
    assert.deepEqual(new Uint8Array(await imageResponse.arrayBuffer()), JPEG)

    // A repeated day request reuses both the window and the downloaded bytes.
    const again = await (await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=${date}`))).json()
    assert.equal(again.date, date)
    assert.deepEqual(calls, [INDEX_URL, `https://cn.bing.com/th?id=${IDS[4]}`])
    // Archive bytes do not leak into another market or resolution.
    assert.equal(source.image(IDS[4], 'en-US'), undefined)
    assert.equal(source.image(IDS[4], 'zh-CN', '2k'), undefined)
  } finally {
    source.dispose()
  }
})

test('archive route validates query keys, dates and sources with bounded errors', async () => {
  let archiveResponses = 0
  const { source } = fixture({ fetchImpl: async url => {
    if (url.includes('HPImageArchive')) { archiveResponses++; return null }
    throw new Error('image offline')
  } })
  const api = apiFor(source)
  try {
    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=nasa`))).status, 400)
    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=nasa&date=2026-12-30`))).status, 400)
    for (const query of ['date=', 'date=2026-02-30', 'date=20261230', 'date=2026-12-30&date=2026-12-29',
      'force=true', 'force=1&force=1', 'deferPalette=true', 'extra=1', 'resolution=8k', 'market=fr-FR']) {
      assert.equal((await api.archive(request(`${ARCHIVE_PATH}?${query}`))).status, 400, query)
    }
    assert.equal(archiveResponses, 0, 'invalid requests never reach Bing')

    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN`))).status, 200)
    assert.equal(archiveResponses, 1)
    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=2020-01-01&deferPalette=1`))).status, 404)
    assert.equal(archiveResponses, 2, 'a cached window missing the date refreshes once before answering 404')
    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=2020-01-01`))).status, 404)
    assert.equal(archiveResponses, 2, 'a recent miss is remembered while the window stays cached')
    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&force=1`))).status, 200)
    assert.equal(archiveResponses, 3, 'force=1 bypasses the server-side window cache')

    assert.equal((await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=${DATES[0]}`))).status, 502)
  } finally {
    source.dispose()
  }
})

test('archived day palette analysis integrates with deferred palette and palette route', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let analyzed = 0
  const { source } = fixture({
    analyzeImage: async () => { analyzed++; await gate; return { imagePalette: { light: [[10, 20, 30]] } } },
  })
  const api = apiFor(source)
  try {
    const date = DATES[2]
    const pending = await (await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=${date}&deferPalette=1`))).json()
    assert.equal(pending.date, date)
    assert.equal(pending.palettePending, true)
    assert.equal(pending.imagePalette, undefined)

    const paletteRequest = api.palette(request(`${PALETTE_PATH}?id=${IDS[2]}`))
    release()
    const palette = await paletteRequest
    assert.equal(palette.status, 200)
    assert.deepEqual(await palette.json(), { imagePalette: { light: [[10, 20, 30]] } })

    const resolved = await (await api.archive(request(`${ARCHIVE_PATH}?market=zh-CN&date=${date}`))).json()
    assert.equal(resolved.palettePending, undefined)
    assert.deepEqual(resolved.imagePalette, { light: [[10, 20, 30]] })
    assert.equal(analyzed, 1, 'cached archived bytes are analyzed once')
  } finally {
    release()
    source.dispose()
  }
})

test('archive expiry falls back to a fresh window once and then reports the day as gone', async () => {
  let clock = 0
  let payload = archivePayload()
  let archiveCalls = 0
  const { source } = fixture({
    now: () => clock,
    archiveTtlMs: 100,
    fetchImpl: async url => {
      if (url.includes('HPImageArchive')) { archiveCalls++; return json(payload) }
      return null
    },
  })
  try {
    await source.archive()
    assert.equal(archiveCalls, 1)
    clock = 101
    // The window rolled over: the previously listed oldest day disappeared upstream.
    payload = { images: [
      { ...archiveImage(DATES[0], 0), startdate: '20260102' },
      { ...archiveImage(DATES[1], 1), startdate: '20260101' },
    ] }
    await assert.rejects(() => source.archive('zh-CN', '1080p', { date: DATES[7] }), error => error.code === 'ARCHIVE_DATE_UNAVAILABLE')
    assert.equal(archiveCalls, 2)
    assert.equal((await source.archive()).days.length, 2)
  } finally {
    source.dispose()
  }
})
