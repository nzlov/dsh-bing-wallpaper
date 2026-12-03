import { inflateSync } from 'node:zlib'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const CHANNELS_BY_COLOR_TYPE = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const ADAM7_PASSES = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
]

export function isPngBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) return false
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return false
  return true
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function unfilterScanlines(raw, offset, width, height, bitDepth, channels) {
  const bitsPerPixel = bitDepth * channels
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8)
  const stride = Math.max(1, Math.ceil(bitsPerPixel / 8))
  const out = new Uint8Array(height * rowBytes)
  let pos = offset
  for (let y = 0; y < height; y++) {
    if (pos >= raw.length) throw new Error('Truncated PNG scanline')
    const filter = raw[pos++]
    if (pos + rowBytes > raw.length) throw new Error('Truncated PNG scanline')
    const rowStart = y * rowBytes
    const prevStart = (y - 1) * rowBytes
    for (let x = 0; x < rowBytes; x++) {
      const value = raw[pos++]
      const left = x >= stride ? out[rowStart + x - stride] : 0
      const up = y > 0 ? out[prevStart + x] : 0
      const upLeft = y > 0 && x >= stride ? out[prevStart + x - stride] : 0
      let recon
      if (filter === 0) recon = value
      else if (filter === 1) recon = value + left
      else if (filter === 2) recon = value + up
      else if (filter === 3) recon = value + ((left + up) >> 1)
      else if (filter === 4) recon = value + paeth(left, up, upLeft)
      else throw new Error(`Unsupported PNG filter ${filter}`)
      out[rowStart + x] = recon & 0xff
    }
  }
  return { scanlines: out, rowBytes, nextOffset: pos }
}

function writeRgbaPass(target, imageWidth, scanlines, rowBytes, passWidth, passHeight, startX, startY, stepX, stepY, bitDepth, colorType, palette, trns) {
  const maxSample = (1 << bitDepth) - 1
  const readSubByte = (rowOffset, index) => {
    const bitIndex = index * bitDepth
    const byte = scanlines[rowOffset + (bitIndex >> 3)]
    const shift = 8 - bitDepth - (bitIndex & 7)
    return (byte >> shift) & maxSample
  }
  const sampleBytes = bitDepth === 16 ? 2 : 1
  const readSample = index => bitDepth === 16 ? (scanlines[index] << 8) | scanlines[index + 1] : scanlines[index]
  for (let py = 0; py < passHeight; py++) {
    const rowOffset = py * rowBytes
    const dstY = startY + py * stepY
    for (let px = 0; px < passWidth; px++) {
      const dst = (dstY * imageWidth + (startX + px * stepX)) * 4
      if (colorType === 3) {
        const index = bitDepth < 8 ? readSubByte(rowOffset, px) : scanlines[rowOffset + px]
        const p = index * 3
        target[dst] = palette[p] ?? 0
        target[dst + 1] = palette[p + 1] ?? 0
        target[dst + 2] = palette[p + 2] ?? 0
        target[dst + 3] = trns && index < trns.length ? trns[index] : 255
      } else if (colorType === 0) {
        const sample = bitDepth < 8 ? readSubByte(rowOffset, px) : readSample(rowOffset + px * sampleBytes)
        const g = bitDepth < 8 ? Math.round((sample * 255) / maxSample) : sample >> (bitDepth - 8)
        target[dst] = g
        target[dst + 1] = g
        target[dst + 2] = g
        target[dst + 3] = sample === trns ? 0 : 255
      } else if (colorType === 2) {
        const i = rowOffset + px * 3 * sampleBytes
        target[dst] = scanlines[i]
        target[dst + 1] = scanlines[i + sampleBytes]
        target[dst + 2] = scanlines[i + 2 * sampleBytes]
        target[dst + 3] = trns && readSample(i) === trns[0]
          && readSample(i + sampleBytes) === trns[1] && readSample(i + 2 * sampleBytes) === trns[2] ? 0 : 255
      } else if (colorType === 4) {
        const step = bitDepth === 16 ? 2 : 1
        const i = rowOffset + px * 2 * step
        const g = scanlines[i]
        target[dst] = g
        target[dst + 1] = g
        target[dst + 2] = g
        target[dst + 3] = scanlines[i + step]
      } else if (colorType === 6) {
        const step = bitDepth === 16 ? 2 : 1
        const i = rowOffset + px * 4 * step
        target[dst] = scanlines[i]
        target[dst + 1] = scanlines[i + step]
        target[dst + 2] = scanlines[i + 2 * step]
        target[dst + 3] = scanlines[i + 3 * step]
      }
    }
  }
}

export function decodePng(bytes, { maxResolutionInMP = 16, maxMemoryUsageInMB = 256 } = {}) {
  if (!isPngBytes(bytes)) throw new Error('Invalid PNG signature')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 8
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  let seenIhdr = false, seenIend = false
  let palette = null, trns = null
  const idatChunks = []

  while (pos + 12 <= bytes.byteLength) {
    const length = view.getUint32(pos)
    pos += 4
    const type = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3])
    pos += 4
    if (pos + length + 4 > bytes.byteLength) throw new Error('Truncated PNG chunk')
    const dataStart = pos
    pos += length + 4 // Skip chunk data and CRC.

    if (!seenIhdr) {
      if (type !== 'IHDR' || length !== 13) throw new Error('Missing PNG IHDR')
      width = view.getUint32(dataStart)
      height = view.getUint32(dataStart + 4)
      bitDepth = bytes[dataStart + 8]
      colorType = bytes[dataStart + 9]
      const compression = bytes[dataStart + 10]
      const filterMethod = bytes[dataStart + 11]
      interlace = bytes[dataStart + 12]
      if (!width || !height || width * height > maxResolutionInMP * 1_000_000) {
        throw new Error('PNG dimensions out of range')
      }
      if (compression !== 0 || filterMethod !== 0 || (interlace !== 0 && interlace !== 1)) {
        throw new Error('Unsupported PNG encoding')
      }
      if (!(colorType in CHANNELS_BY_COLOR_TYPE)) throw new Error('Unsupported PNG color type')
      const validDepths = colorType === 0 ? [1, 2, 4, 8, 16]
        : colorType === 3 ? [1, 2, 4, 8]
        : [8, 16]
      if (!validDepths.includes(bitDepth)) throw new Error('Unsupported PNG bit depth')
      seenIhdr = true
    } else if (type === 'PLTE') {
      if (length % 3 !== 0) throw new Error('Invalid PNG palette')
      palette = bytes.subarray(dataStart, dataStart + length)
    } else if (type === 'tRNS') {
      const mask = (1 << bitDepth) - 1
      if (colorType === 0 && length === 2) {
        trns = view.getUint16(dataStart) & mask
      } else if (colorType === 2 && length === 6) {
        trns = [0, 2, 4].map(offset => view.getUint16(dataStart + offset) & mask)
      } else if (colorType === 3) {
        trns = bytes.subarray(dataStart, dataStart + length)
      }
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataStart + length))
    } else if (type === 'IEND') {
      seenIend = true
      break
    }
  }

  if (!seenIhdr || !seenIend || idatChunks.length === 0) throw new Error('Incomplete PNG')
  if (colorType === 3 && !palette) throw new Error('Missing PNG palette')

  const channels = CHANNELS_BY_COLOR_TYPE[colorType]
  const totalIdat = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  const compressed = new Uint8Array(totalIdat)
  let offset = 0
  for (const chunk of idatChunks) { compressed.set(chunk, offset); offset += chunk.byteLength }

  const maxOutputLength = maxMemoryUsageInMB * 1024 * 1024
  const inflated = inflateSync(compressed, { maxOutputLength })
  const raw = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
  const rgba = new Uint8ClampedArray(width * height * 4)

  if (interlace === 0) {
    const { scanlines, rowBytes } = unfilterScanlines(raw, 0, width, height, bitDepth, channels)
    writeRgbaPass(rgba, width, scanlines, rowBytes, width, height, 0, 0, 1, 1, bitDepth, colorType, palette, trns)
  } else {
    let rawPos = 0
    for (const [startX, startY, stepX, stepY] of ADAM7_PASSES) {
      const passWidth = Math.ceil((width - startX) / stepX)
      const passHeight = Math.ceil((height - startY) / stepY)
      if (passWidth <= 0 || passHeight <= 0) continue
      const pass = unfilterScanlines(raw, rawPos, passWidth, passHeight, bitDepth, channels)
      rawPos = pass.nextOffset
      writeRgbaPass(rgba, width, pass.scanlines, pass.rowBytes, passWidth, passHeight, startX, startY, stepX, stepY, bitDepth, colorType, palette, trns)
    }
  }

  return { width, height, data: rgba }
}
