import { fstatSync, ReadStream, statSync } from 'node:fs'
import type { Readable } from 'node:stream'
import type { ChecksumAlgorithmInfo } from './checksums.ts'
import { toBuffer } from './serde.ts'

const noop = (): void => {}

/** A request body, either completely in memory or streamed. */
export interface PreparedBody {
  data: Buffer | null
  stream: AsyncIterable<Uint8Array | string> | Blob | null
  length: number | undefined
  /** Whether the body can be sent again in case of errors. */
  replayable: boolean
}

export function prepareBody (body: unknown, contentLength?: number): PreparedBody {
  if (typeof body === 'string' || ArrayBuffer.isView(body) || body instanceof ArrayBuffer || body instanceof SharedArrayBuffer) {
    const data = toBuffer(body)
    return { data, stream: null, length: data.length, replayable: true }
  }
  if (body instanceof Blob) {
    return { data: null, stream: body, length: body.size, replayable: true }
  }
  if (typeof (body as any)?.[Symbol.asyncIterator] === 'function') {
    // It can fail before it is read, for example while waiting for a connection.
    // The error is not lost, as it is reported when the iteration starts.
    if (typeof (body as any).on === 'function') (body as Readable).on('error', noop)
    return { data: null, stream: body as AsyncIterable<Uint8Array>, length: contentLength ?? streamLength(body), replayable: false }
  }
  throw new TypeError('The body must be a string, a Buffer, a TypedArray, an ArrayBuffer, a Blob, a stream or an async iterable')
}

function streamLength (stream: unknown): number | undefined {
  if (!(stream instanceof ReadStream)) return undefined
  const { fd, path, start, end } = stream as ReadStream & { fd: number | null, start?: number, end?: number }
  try {
    const stats = typeof fd === 'number' ? fstatSync(fd) : statSync(path)
    if (!stats.isFile()) return undefined
    const last = Math.min(end ?? Infinity, stats.size - 1)
    return Math.max(0, last - (start ?? 0) + 1)
  } catch {
    // Opening the file is going to fail too, with a better error
    return undefined
  }
}

export async function * toBuffers (source: AsyncIterable<Uint8Array | string> | Blob): AsyncGenerator<Buffer, void, undefined> {
  const iterable = source instanceof Blob ? source.stream() as unknown as AsyncIterable<Uint8Array> : source
  for await (const chunk of iterable) yield toBuffer(chunk)
}

// S3 requires chunks of at least 8 KB. A fixed size makes the length of the encoded body predictable.
const CHUNK = 64 * 1024
const CHUNK_HEADER = CHUNK.toString(16) + '\r\n'
const CHUNK_OVERHEAD = CHUNK_HEADER.length + 2

/** Length of the output of {@link awsChunked}, or undefined if it is not known in advance. */
export function awsChunkedLength (length: number | undefined, checksum: ChecksumAlgorithmInfo): number | undefined {
  if (length === undefined || checksum.length === 0) return undefined
  const rest = length % CHUNK
  return Math.floor(length / CHUNK) * (CHUNK + CHUNK_OVERHEAD) +
    (rest > 0 ? rest.toString(16).length + rest + 4 : 0) +
    3 + checksum.header.length + 1 + checksum.length + 4
}

/**
 * Encodes a stream with `aws-chunked`, which allows to send the checksum at the end.
 * The small chunks are merged together, to reduce both the overhead and the number of writes.
 */
export async function * awsChunked (source: AsyncIterable<Uint8Array | string> | Blob, checksum: ChecksumAlgorithmInfo): AsyncGenerator<Buffer, void, undefined> {
  const hasher = checksum.create()
  let frame: Buffer | undefined
  let used = 0
  for await (const buffer of toBuffers(source)) {
    hasher.update(buffer)
    let offset = 0
    while (offset < buffer.length) {
      if (frame === undefined) {
        frame = Buffer.allocUnsafeSlow(CHUNK + CHUNK_OVERHEAD)
        frame.write(CHUNK_HEADER, 0, 'latin1')
      }
      const n = Math.min(CHUNK - used, buffer.length - offset)
      buffer.copy(frame, CHUNK_HEADER.length + used, offset, offset + n)
      offset += n
      used += n
      if (used === CHUNK) {
        frame.write('\r\n', CHUNK_HEADER.length + CHUNK, 'latin1')
        yield frame
        frame = undefined
        used = 0
      }
    }
  }
  const end = `0\r\n${checksum.header}:${hasher.digest()}\r\n\r\n`
  if (frame === undefined || used === 0) {
    yield Buffer.from(end)
  } else {
    yield Buffer.concat([
      Buffer.from(used.toString(16) + '\r\n'),
      frame.subarray(CHUNK_HEADER.length, CHUNK_HEADER.length + used),
      Buffer.from('\r\n' + end)
    ])
  }
}
