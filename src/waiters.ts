import { setTimeout as sleep } from 'node:timers/promises'

export interface WaitOptions {
  /** Maximum time to wait, in seconds. */
  maxWaitTime: number
  /** In seconds. Default: 5. */
  minDelay?: number | undefined
  /** In seconds. Default: 120. */
  maxDelay?: number | undefined
  signal?: AbortSignal | undefined
}

export class WaiterTimeoutError extends Error {
  override name = 'TimeoutError'
}

/** Polls until `check` returns something, with exponential backoff and jitter. */
export async function waitUntil<T> (check: () => Promise<T | undefined>, options: WaitOptions): Promise<T> {
  const { maxWaitTime, minDelay = 5, maxDelay = 120, signal } = options
  if (!(maxWaitTime > 0)) throw new TypeError('maxWaitTime must be greater than 0')
  if (!(minDelay > 0)) throw new TypeError('minDelay must be greater than 0')
  if (maxDelay < minDelay) throw new TypeError('maxDelay must be greater than minDelay')
  const deadline = Date.now() + maxWaitTime * 1000
  for (let attempt = 0; ; attempt++) {
    const result = await check()
    if (result !== undefined) return result
    const ceiling = Math.min(minDelay * 2 ** attempt, maxDelay)
    const delay = (minDelay + Math.random() * (ceiling - minDelay)) * 1000
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new WaiterTimeoutError(`Timed out after waiting for ${maxWaitTime} seconds`)
    await sleep(Math.min(delay, remaining), undefined, signal === undefined ? undefined : { signal })
  }
}
