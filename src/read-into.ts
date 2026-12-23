import type { Readable } from 'node:stream'

/**
 * Reads a whole body into `target` and returns the part of it that was filled.
 *
 * Unlike `bytes()` it allocates no buffer, so the same `target` can be reused for many small
 * downloads. Fresh buffers for each response make V8 run full GCs, more often as the heap grows.
 * If the body is larger than `target`, it is destroyed and the promise rejects with a `RangeError`.
 */
export function readInto<T extends Uint8Array> (body: Readable, target: T): Promise<T> {
  return new Promise((resolve, reject) => {
    if (body.readableDidRead || body.readableEnded || body.destroyed) {
      reject(new TypeError('The body has already been read'))
      return
    }
    let length = 0
    const onData = (chunk: Uint8Array): void => {
      if (length + chunk.length > target.length) {
        cleanup()
        body.destroy()
        reject(new RangeError(`The body is larger than the buffer of ${target.length} bytes`))
        return
      }
      target.set(chunk, length)
      length += chunk.length
    }
    const onEnd = (): void => {
      cleanup()
      resolve(target.subarray(0, length) as T)
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    const cleanup = (): void => {
      body.off('data', onData)
      body.off('end', onEnd)
      body.off('error', onError)
    }
    body.on('data', onData)
    body.on('end', onEnd)
    body.on('error', onError)
  })
}
