import type { ResponseMetadata } from './types.ts'

export const CLIENT_ERROR = 0
export const TRANSIENT = 1
export const THROTTLING = 2

const THROTTLING_CODES = new Set([
  'BandwidthLimitExceeded', 'EC2ThrottledException', 'LimitExceededException', 'PriorRequestNotComplete',
  'ProvisionedThroughputExceededException', 'RequestLimitExceeded', 'RequestThrottled', 'RequestThrottledException',
  'SlowDown', 'ThrottledException', 'Throttling', 'ThrottlingException', 'TooManyRequestsException', 'TransactionInProgressException'
])

const TRANSIENT_CODES = new Set(['TimeoutError', 'RequestTimeout', 'RequestTimeoutException', 'InternalError'])

const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
])

export const CLOCK_SKEW_CODES = new Set([
  'AccessDeniedException', 'AuthFailure', 'InvalidSignatureException', 'RequestExpired', 'RequestInTheFuture',
  'RequestTimeTooSkewed', 'SignatureDoesNotMatch'
])

export function classifyError (error: any, depth = 0): number {
  if (error == null || typeof error !== 'object' || error.name === 'AbortError') return CLIENT_ERROR
  const status = (error.$metadata as ResponseMetadata | undefined)?.httpStatusCode
  if (status === 429 || THROTTLING_CODES.has(error.name)) return THROTTLING
  if (status === 500 || status === 502 || status === 503 || status === 504) return TRANSIENT
  if (TRANSIENT_CODES.has(error.name) || NETWORK_CODES.has(error.code)) return TRANSIENT
  // undici leaves the code of its parser errors undefined, as when a chunked response is cut
  if (error.name === 'HTTPParserError') return TRANSIENT
  if (Array.isArray(error.errors) && error.errors.length > 0 && depth < 10) return classifyError(error.errors[0], depth + 1)
  return error.cause != null && depth < 10 ? classifyError(error.cause, depth + 1) : CLIENT_ERROR
}

const MAX_CAPACITY = 500
const MAX_DELAY = 20_000

/** Same behavior of the standard retry mode of the AWS SDK, including the quota shared by all the requests. */
export class RetryPolicy {
  readonly maxAttempts: number
  #capacity = MAX_CAPACITY

  constructor (maxAttempts: number) {
    this.maxAttempts = maxAttempts
  }

  /** Returns how long to wait before the next attempt, or -1 to give up. */
  next (kind: number, attempts: number, retryAfter: number | undefined): number {
    const cost = kind === THROTTLING ? 5 : 14
    if (kind === CLIENT_ERROR || attempts >= this.maxAttempts || this.#capacity < cost) return -1
    this.#capacity -= cost
    const base = kind === THROTTLING ? 1000 : 50
    const delay = Math.floor(Math.random() * Math.min(base * 2 ** (attempts - 1), MAX_DELAY))
    return retryAfter === undefined ? delay : Math.max(delay, Math.min(retryAfter, delay + 5000))
  }

  success (attempts: number): void {
    if (this.#capacity < MAX_CAPACITY) this.#capacity = Math.min(MAX_CAPACITY, this.#capacity + (attempts > 1 ? 14 : 1))
  }
}

export function parseRetryAfter (headers: Record<string, string> | undefined): number | undefined {
  const value = headers?.['retry-after']
  if (value === undefined) return undefined
  const seconds = Number(value)
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000
  return Number.isNaN(ms) ? undefined : Math.max(0, ms)
}

/** Client side rate limiting for the adaptive retry mode: a token bucket driven by CUBIC. */
export class RateLimiter {
  #enabled = false
  #fillRate = 0.5
  #maxCapacity = 1
  #tokens = 0
  #lastRefill = 0
  #lastMaxRate = 0
  #measuredRate = 0
  #requests = 0
  #lastThrottle = Date.now() / 1000
  #lastBucket = Math.floor(Date.now() / 1000)
  #timeWindow = 0

  async acquire (): Promise<void> {
    if (!this.#enabled) return
    this.#refill()
    while (this.#tokens < 1) {
      const delay = (1 - this.#tokens) / this.#fillRate * 1000
      await new Promise((resolve) => setTimeout(resolve, delay))
      this.#refill()
    }
    this.#tokens -= 1
  }

  update (throttled: boolean): void {
    const now = Date.now() / 1000
    this.#measure(now)
    let rate: number
    if (throttled) {
      const current = this.#enabled ? Math.min(this.#measuredRate, this.#fillRate) : this.#measuredRate
      this.#lastMaxRate = current
      this.#timeWindow = Math.cbrt(current * 0.3 / 0.4)
      this.#lastThrottle = now
      this.#enabled = true
      rate = current * 0.7
    } else {
      this.#timeWindow = Math.cbrt(this.#lastMaxRate * 0.3 / 0.4)
      rate = 0.4 * (now - this.#lastThrottle - this.#timeWindow) ** 3 + this.#lastMaxRate
    }
    rate = Math.min(rate, 2 * this.#measuredRate)
    this.#refill()
    this.#fillRate = Math.max(rate, 0.5)
    this.#maxCapacity = Math.max(rate, 1)
    this.#tokens = Math.min(this.#tokens, this.#maxCapacity)
  }

  #refill (): void {
    const now = Date.now() / 1000
    if (this.#lastRefill !== 0) {
      this.#tokens = Math.min(this.#maxCapacity, this.#tokens + (now - this.#lastRefill) * this.#fillRate)
    }
    this.#lastRefill = now
  }

  #measure (now: number): void {
    const bucket = Math.floor(now * 2) / 2
    this.#requests++
    if (bucket > this.#lastBucket) {
      const rate = this.#requests / (bucket - this.#lastBucket)
      this.#measuredRate = rate * 0.8 + this.#measuredRate * 0.2
      this.#requests = 0
      this.#lastBucket = bucket
    }
  }
}
