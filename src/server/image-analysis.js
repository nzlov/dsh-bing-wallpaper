import { createHash } from 'node:crypto'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import jpeg from 'jpeg-js'
import { extractImagePalettes } from './image-palette.js'
import { getExifOrientation } from './jpeg-orientation.js'
import { decodePng, isPngBytes } from './png-decode.js'
import { decodeWebp, isWebpBytes } from './webp-decode.js'

const IMAGE_ANALYSIS_JOB = 'dsh-bing-wallpaper-image-analysis'

if (!isMainThread && workerData?.job === IMAGE_ANALYSIS_JOB) {
  const { bytes, decoded } = workerData
  const limits = { maxResolutionInMP: 16, maxMemoryUsageInMB: 256 }
  const { width, height, data, exifBuffer } = decoded ?? (isPngBytes(bytes)
    ? decodePng(bytes, limits)
    : jpeg.decode(bytes, { ...limits, useTArray: true }))
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
  const swapped = getExifOrientation(exifBuffer) >= 5
  parentPort.postMessage({
    imageWidth: swapped ? height : width,
    imageHeight: swapped ? width : height,
    imagePalette: extractImagePalettes(pixels, width, height),
  })
}

async function analyzeInWorker(bytes, signal) {
  const input = isWebpBytes(bytes) ? { decoded: await decodeWebp(bytes, signal) } : { bytes }
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    // --input-type applies to inline scripts and is invalid for a file-backed worker.
    const execArgv = process.execArgv.filter((arg, i, args) =>
      arg !== '--input-type' && !arg.startsWith('--input-type=') && args[i - 1] !== '--input-type')
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: execArgv.length < process.execArgv.length ? execArgv : undefined,
      workerData: { job: IMAGE_ANALYSIS_JOB, ...input },
    })
    let result, failure
    const abort = () => { void worker.terminate() }
    signal.addEventListener('abort', abort, { once: true })
    worker.once('message', value => { result = value })
    worker.once('error', error => { failure = error })
    worker.once('exit', code => {
      signal.removeEventListener('abort', abort)
      if (signal.aborted) reject(signal.reason)
      else if (failure) reject(failure)
      else if (result && code === 0) resolve(result)
      else reject(new Error(`Wallpaper analysis worker exited with code ${code} before returning metadata`))
    })
  })
}

export function createImageAnalyzer() {
  // All sources share one lifecycle signal and a queue to limit peak decode memory.
  let queue = Promise.resolve()
  const pending = new Map()
  return (bytes, signal) => {
    if (signal.aborted) return Promise.reject(signal.reason)
    const key = createHash('sha256').update(bytes).digest('hex')
    let task = pending.get(key)
    if (!task) {
      task = queue.then(() => analyzeInWorker(bytes, signal)).finally(() => { pending.delete(key) })
      pending.set(key, task)
      queue = task.catch(() => {})
    }
    return task
  }
}
