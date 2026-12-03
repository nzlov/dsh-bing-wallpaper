import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { createBingSource, NASA_PAGE_URL } from '../src/server/bing-source.js'
import { createImageAnalyzer } from '../src/server/image-analysis.js'
import { decodePng } from '../src/server/png-decode.js'
import { decodeWebp } from '../src/server/webp-decode.js'

// 20 × 12 red images encoded with libwebp. The VP8X image has a transparent right half.
const webpFixtures = {
  'VP8': 'UklGRkgAAABXRUJQVlA4IDwAAAAQAwCdASoUAAwAPpE4l0eloyIhMAgAsBIJQBdl0AAQNgAA/u7T3/4DdfFtMv/3OB/3OB/3OB/HM1mAAAA=',
  'VP8L': 'UklGRhwAAABXRUJQVlA4TA8AAAAvE8ACAAcQ/Y/+ByKi/wEA',
  'VP8X': 'UklGRnYAAABXRUJQVlA4WAoAAAAQAAAAEwAACwAAQUxQSBQAAAABDzD/ERGCTMBio39mvwQR/Y+VA1ZQOCA8AAAAEAMAnQEqFAAMAD6ROJdHpaMiITAIALASCUAXZdAAEDYAAP7upj/+A3XxbTL/9zgf9zgf9zgfxzNZgAAA',
}
const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-decoders'], { encoding: 'utf8', timeout: 3000 })
const webpSkip = ffmpeg.error?.code === 'ENOENT' || (ffmpeg.status === 0 && !/\bwebp\b/.test(ffmpeg.stdout))
  ? 'FFmpeg WebP decoder is unavailable' : false

for (const [format, fixture] of Object.entries(webpFixtures)) {
  test(`image analyzer extracts dimensions and all palette modes from ${format} WebP`, { skip: webpSkip, timeout: 5000 }, async () => {
    const bytes = Buffer.from(fixture, 'base64')
    const signal = new AbortController().signal
    const { width, height, data } = await decodeWebp(bytes, signal)
    assert.deepEqual([width, height, data.length], [20, 12, 20 * 12 * 4])
    assert.ok(data[0] > 240 && data[1] < 16 && data[2] < 16)
    assert.equal(data[3], 255)
    assert.equal(data[(width - 1) * 4 + 3], format === 'VP8X' ? 0 : 255)

    const { imageWidth, imageHeight, imagePalette } = await createImageAnalyzer()(bytes, signal)
    assert.deepEqual([imageWidth, imageHeight], [20, 12])
    const modeSizes = {
      content: 1, 'tonal-spot': 1, 'fruit-salad': 1, rainbow: 1, monochrome: 1,
      vibrant: 5, faithful: 5, soft: 5, dysfunctional: 5, muted: 5,
    }
    assert.deepEqual(Object.fromEntries(Object.entries(imagePalette).map(([mode, colors]) => [mode, colors.length])), modeSizes)
    for (const color of Object.values(imagePalette).flat()) {
      assert.equal(color.length, 3)
      assert.ok(color.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255))
    }
    const [r, g, b] = imagePalette.content[0]
    assert.ok(r > 240 && g < 16 && b < 16)
  })
}

test('NASA requests WebP and includes its dimensions and palette in daily metadata', { skip: webpSkip, timeout: 5000 }, async t => {
  const image = 'https://www.nasa.gov/wp-content/uploads/wallpaper.webp'
  const source = createBingSource({
    analyzeImage: createImageAnalyzer(),
    async fetchImpl(url, { headers }) {
      if (url === NASA_PAGE_URL) {
        return new Response('<meta property="og:image" content="' + image + '">', {
          headers: { 'content-type': 'text/html' },
        })
      }
      assert.equal(url, image + '?w=1920')
      assert.ok(headers.accept.split(', ').includes('image/webp'))
      return new Response(Buffer.from(webpFixtures.VP8L, 'base64'), {
        headers: { 'content-type': 'image/webp' },
      })
    },
  })
  t.after(() => source.dispose())
  const metadata = await source.daily('nasa')
  assert.deepEqual([metadata.imageWidth, metadata.imageHeight], [20, 12])
  assert.equal(Object.keys(metadata.imagePalette).length, 10)
})

test('image analyzer rejects truncated or invalid-size WebP containers', async () => {
  const bytes = Buffer.from(webpFixtures.VP8, 'base64')
  const signal = new AbortController().signal
  const analyze = createImageAnalyzer()
  await assert.rejects(analyze(bytes.subarray(0, -1), signal), /Invalid WebP RIFF size/)
  bytes.writeUInt32LE(bytes.length, 16)
  await assert.rejects(analyze(bytes, signal), /Truncated WebP chunk/)
})

test('WebP validates VP8 and VP8L dimensions and header lengths before decoding', async () => {
  const signal = new AbortController().signal
  for (const [format, shortLength] of [['VP8', 8], ['VP8L', 4]]) {
    const bytes = Buffer.from(webpFixtures[format], 'base64')
    const truncated = Buffer.from(bytes.subarray(0, 20 + shortLength))
    truncated.writeUInt32LE(truncated.length - 8, 4)
    truncated.writeUInt32LE(shortLength, 16)
    await assert.rejects(decodeWebp(truncated, signal), new RegExp(`Truncated WebP ${format} header`))

    if (format === 'VP8') {
      bytes.writeUInt16LE(4001, 26)
      bytes.writeUInt16LE(4000, 28)
    } else {
      bytes.writeUInt32LE(4000 | (3999 << 14), 21)
    }
    await assert.rejects(decodeWebp(bytes, signal), /WebP dimensions out of range/)
  }
})

test('WebP rejects inconsistent extended canvas and static frame dimensions', async () => {
  const bytes = Buffer.from(webpFixtures.VP8X, 'base64')
  bytes.writeUIntLE(20, 24, 3)
  await assert.rejects(decodeWebp(bytes, new AbortController().signal), /WebP canvas dimensions do not match/)
})

test('missing FFmpeg produces a clear error and one warning while NASA keeps serving WebP', { timeout: 5000 }, () => {
  const script = `
    import assert from 'node:assert/strict'
    import { createBingSource, NASA_PAGE_URL } from ${JSON.stringify(new URL('../src/server/bing-source.js', import.meta.url).href)}
    import { createImageAnalyzer } from ${JSON.stringify(new URL('../src/server/image-analysis.js', import.meta.url).href)}
    const bytes = Buffer.from(${JSON.stringify(webpFixtures.VP8L)}, 'base64')
    const analyze = createImageAnalyzer()
    await assert.rejects(analyze(bytes, new AbortController().signal), {
      code: 'ERR_WEBP_FFMPEG_UNAVAILABLE', message: /requires FFmpeg with WebP decoding support on PATH/,
    })
    const source = createBingSource({
      analyzeImage: analyze,
      async fetchImpl(url) {
        return url === NASA_PAGE_URL
          ? new Response('<meta property="og:image" content="https://www.nasa.gov/wp-content/uploads/wallpaper.webp">', {
            headers: { 'content-type': 'text/html' },
          })
          : new Response(bytes, { headers: { 'content-type': 'image/webp' } })
      },
    })
    try {
      for (const resolution of ['1080p', '4k']) {
        const metadata = await source.daily('nasa', resolution)
        assert.equal(metadata.imageWidth, undefined)
        assert.equal(metadata.imageHeight, undefined)
        assert.equal(metadata.imagePalette, undefined)
        const id = new URL(metadata.imageUrl, 'https://dsh.test').searchParams.get('id')
        const image = source.image(id, 'nasa', resolution)
        assert.equal(image.contentType, 'image/webp')
        assert.deepEqual(Buffer.from(image.bytes), bytes)
      }
    } finally {
      source.dispose()
    }
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, PATH: '' }, encoding: 'utf8', timeout: 4000,
  })
  assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  assert.equal(child.stderr.match(/Wallpaper analysis failed/g)?.length, 1)
  assert.match(child.stderr, /requires FFmpeg with WebP decoding support on PATH/)
})

test('a corrupt WebP bitstream fails without blocking later image analysis', { skip: webpSkip, timeout: 5000 }, async () => {
  const bytes = Buffer.from(webpFixtures.VP8L, 'base64').subarray(0, 26)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.writeUInt32LE(6, 16)
  bytes[25] = 0
  const signal = new AbortController().signal
  const analyze = createImageAnalyzer()
  await assert.rejects(analyze(bytes, signal), /WebP decode failed/)
  const valid = await analyze(Buffer.from(webpFixtures.VP8L, 'base64'), signal)
  assert.equal(valid.imageWidth, 20)
})

function makePng({ width, bitDepth, colorType, scanline, transparency, palette }) {
  const chunk = (type, data) => {
    const kind = Buffer.from(type)
    const bytes = Buffer.alloc(12 + data.length)
    bytes.writeUInt32BE(data.length)
    kind.copy(bytes, 4)
    data.copy(bytes, 8)
    bytes.writeUInt32BE(crc32(data, crc32(kind)), 8 + data.length)
    return bytes
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = bitDepth
  ihdr[9] = colorType
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    ...(palette ? [chunk('PLTE', Buffer.from(palette))] : []),
    chunk('tRNS', Buffer.from(transparency)),
    chunk('IDAT', deflateSync(Buffer.from([0, ...scanline]))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('PNG grayscale tRNS matches the original packed, 8-bit, and 16-bit samples', () => {
  for (const [bitDepth, scanline, transparency, expected] of [
    [1, [0x40], [0, 0], [0, 0, 0, 0, 255, 255, 255, 255]],
    [2, [0x60], [0, 1], [85, 85, 85, 0, 170, 170, 170, 255]],
    [4, [0x39], [0, 3], [51, 51, 51, 0, 153, 153, 153, 255]],
    [8, [100, 101], [0, 100], [100, 100, 100, 0, 101, 101, 101, 255]],
    [16, [100, 1, 100, 2], [100, 1], [100, 100, 100, 0, 100, 100, 100, 255]],
  ]) {
    const png = makePng({ width: 2, bitDepth, colorType: 0, scanline, transparency })
    assert.deepEqual([...decodePng(png).data], expected, `${bitDepth}-bit grayscale`)
  }
})

test('PNG RGB tRNS matches all three channels at the original bit depth', () => {
  const png8 = makePng({
    width: 2, bitDepth: 8, colorType: 2,
    scanline: [10, 20, 30, 10, 20, 31],
    transparency: [0, 10, 0, 20, 0, 30],
  })
  assert.deepEqual([...decodePng(png8).data], [10, 20, 30, 0, 10, 20, 31, 255])

  const png16 = makePng({
    width: 4, bitDepth: 16, colorType: 2,
    scanline: [10, 1, 20, 2, 30, 3, 10, 0, 20, 2, 30, 3, 10, 1, 20, 0, 30, 3, 10, 1, 20, 2, 30, 0],
    transparency: [10, 1, 20, 2, 30, 3],
  })
  assert.deepEqual([...decodePng(png16).data], [10, 20, 30, 0, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255])
})

test('PNG ignores incorrectly sized grayscale and RGB tRNS chunks', () => {
  for (const [colorType, scanline, transparency, expected] of [
    [0, [100], [100], [100, 100, 100, 255]],
    [0, [100], [0, 100, 0], [100, 100, 100, 255]],
    [2, [10, 20, 30], [0, 10, 0, 20, 0], [10, 20, 30, 255]],
    [2, [10, 20, 30], [0, 10, 0, 20, 0, 30, 0], [10, 20, 30, 255]],
  ]) {
    const png = makePng({ width: 1, bitDepth: 8, colorType, scanline, transparency })
    assert.deepEqual([...decodePng(png).data], expected)
  }
})

for (const args of [['--input-type=module'], ['--input-type', 'module']]) {
  test(`image analysis worker supports ${args.join(' ')}`, { timeout: 5000 }, () => {
    const png = makePng({ width: 2, bitDepth: 8, colorType: 0, scanline: [100, 101], transparency: [0, 100] })
    const script = `
      import assert from 'node:assert/strict'
      import { createImageAnalyzer } from ${JSON.stringify(new URL('../src/server/image-analysis.js', import.meta.url).href)}
      const bytes = Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64')
      const result = await createImageAnalyzer()(bytes, new AbortController().signal)
      assert.deepEqual([result.imageWidth, result.imageHeight], [2, 1])
      assert.equal(Object.keys(result.imagePalette).length, 10)
    `
    const child = spawnSync(process.execPath, [...args, '-e', script], { encoding: 'utf8', timeout: 4000 })
    assert.equal(child.status, 0, child.error?.message ?? child.stderr)
  })
}

test('indexed PNG tRNS preserves partial alpha and defaults missing entries to opaque', () => {
  const png = makePng({
    width: 3, bitDepth: 2, colorType: 3, scanline: [0x18],
    palette: [100, 0, 0, 0, 100, 0, 0, 0, 100], transparency: [0, 128],
  })
  assert.deepEqual([...decodePng(png).data], [100, 0, 0, 0, 0, 100, 0, 128, 0, 0, 100, 255])
})
