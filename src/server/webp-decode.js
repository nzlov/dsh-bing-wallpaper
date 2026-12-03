import { execFile } from 'node:child_process'

const MAX_PIXELS = 16_000_000
const PAM_HEADER_LIMIT = 128

export function isWebpBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
}

function readImageDimensions(input, start, length, type) {
  if (type === 'VP8 ') {
    if (length < 10) throw new Error('Truncated WebP VP8 header')
    if ((input[start] & 1) || input.readUIntBE(start + 3, 3) !== 0x9d012a) {
      throw new Error('Invalid WebP VP8 key frame header')
    }
    return { width: input.readUInt16LE(start + 6) & 0x3fff, height: input.readUInt16LE(start + 8) & 0x3fff }
  }
  if (length < 5) throw new Error('Truncated WebP VP8L header')
  const bits = input.readUInt32LE(start + 1)
  if (input[start] !== 0x2f || bits >>> 29) throw new Error('Invalid WebP VP8L header')
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
}

function validateWebp(input) {
  if (input.readUInt32LE(4) !== input.length - 8) throw new Error('Invalid WebP RIFF size')
  let image
  let canvas
  for (let offset = 12; offset < input.length;) {
    if (offset + 8 > input.length) throw new Error('Truncated WebP chunk header')
    const type = input.toString('latin1', offset, offset + 4)
    const length = input.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + length + (length % 2)
    if (end > input.length) throw new Error('Truncated WebP chunk')
    if (type === 'VP8X') {
      if (offset !== 12 || length !== 10) throw new Error('Invalid WebP extended header')
      if (input[start] & 0x02) throw new Error('Animated WebP wallpapers are unsupported')
      const width = input.readUIntLE(start + 4, 3) + 1
      const height = input.readUIntLE(start + 7, 3) + 1
      if (width * height > MAX_PIXELS) throw new Error('WebP dimensions out of range')
      canvas = { width, height }
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (image) throw new Error('Multiple WebP image chunks')
      image = readImageDimensions(input, start, length, type)
      if (!image.width || !image.height || image.width * image.height > MAX_PIXELS) {
        throw new Error('WebP dimensions out of range')
      }
    }
    offset = end
  }
  if (!image) throw new Error('Missing WebP image chunk')
  if (canvas && (canvas.width !== image.width || canvas.height !== image.height)) {
    throw new Error('WebP canvas dimensions do not match the image')
  }
  return image
}

function decodeWithFfmpeg(input, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-filter_threads', '1',
      '-protocol_whitelist', 'pipe', '-f', 'webp_pipe', '-c:v', 'webp',
      '-threads', '1', '-max_pixels', String(MAX_PIXELS), '-noautorotate', '-i', 'pipe:0',
      '-frames:v', '1', '-c:v', 'pam', '-pix_fmt', 'rgba', '-f', 'image2pipe', 'pipe:1',
    ], {
      encoding: 'buffer', maxBuffer: MAX_PIXELS * 4 + PAM_HEADER_LIMIT,
      timeout: 10_000, killSignal: 'SIGKILL', signal, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (signal.aborted) reject(signal.reason)
      else if (error?.code === 'ENOENT' || error?.code === 'EACCES' || stderr.includes("Unknown decoder 'webp'")) {
        reject(Object.assign(new Error('WebP wallpaper analysis requires FFmpeg with WebP decoding support on PATH', { cause: error }), {
          code: 'ERR_WEBP_FFMPEG_UNAVAILABLE',
        }))
      } else if (error || stderr.length) reject(new Error('WebP decode failed', { cause: error }))
      else resolve(stdout)
    })
    // A rejected input can close the pipe before all bytes are written.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

export async function decodeWebp(bytes, signal) {
  signal.throwIfAborted()
  if (!isWebpBytes(bytes)) throw new Error('Invalid WebP signature')
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const expected = validateWebp(input)
  const output = await decodeWithFfmpeg(input, signal)
  // FFmpeg's PAM encoder prefixes raw RGBA with the decoded frame dimensions.
  const header = /^P7\nWIDTH (\d+)\nHEIGHT (\d+)\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n/
    .exec(output.toString('latin1', 0, PAM_HEADER_LIMIT))
  if (!header) throw new Error('Invalid WebP decoder output')
  const width = Number(header[1]), height = Number(header[2])
  const offset = header[0].length
  if (width !== expected.width || height !== expected.height || output.length - offset !== width * height * 4) {
    throw new Error('Invalid WebP decoded dimensions')
  }
  const data = new Uint8ClampedArray(output.buffer, output.byteOffset + offset, output.length - offset)
  return { width, height, data }
}
