import { createECDH, createHmac, createPrivateKey, hash, sign as ecdsaSign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import type { Credentials } from './types.ts'

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
export const STREAMING_PAYLOAD = 'STREAMING-UNSIGNED-PAYLOAD-TRAILER'
export const STREAMING_SIGNED_PAYLOAD = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD'
export const STREAMING_SIGNED_PAYLOAD_TRAILER = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'

export const ALGORITHM = 'AWS4-HMAC-SHA256'
export const ALGORITHM_V4A = 'AWS4-ECDSA-P256-SHA256'

// Proxies can change these on the way to the server
const UNSIGNABLE = new Set([
  'authorization', 'cache-control', 'connection', 'expect', 'from', 'keep-alive', 'max-forwards', 'pragma',
  'referer', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'user-agent', 'x-amzn-trace-id'
])

const BLOCK = 64

let cachedSecond = -1
let cachedDate = ''

/** Formats a timestamp as `20261216T102030Z`. The same second is formatted only once. */
export function amzDate (time: number): string {
  const second = Math.floor(time / 1000)
  if (second !== cachedSecond) {
    cachedDate = new Date(second * 1000).toISOString().replace(/[-:]|\.\d+/g, '')
    cachedSecond = second
  }
  return cachedDate
}

const hmac = (key: string | Uint8Array, data: string): Buffer => createHmac('sha256', key).update(data).digest()

/** Sorts a flat list of `name, value` pairs. The list is small and almost sorted already. */
function sortHeaders (h: string[]): void {
  for (let i = 2; i < h.length; i += 2) {
    const name = h[i]
    if (h[i - 2] <= name) continue
    const value = h[i + 1]
    let j = i - 2
    while (j >= 0 && h[j] > name) {
      h[j + 2] = h[j]
      h[j + 3] = h[j + 1]
      j -= 2
    }
    h[j + 2] = name
    h[j + 3] = value
  }
}

function canonicalValue (value: string): string {
  if (value.charCodeAt(0) > 32 && value.charCodeAt(value.length - 1) > 32 && !value.includes('  ') && !value.includes('\t')) return value
  return value.replace(/[ \t]+/g, ' ').replace(/^ | $/g, '')
}

export interface SignatureInput {
  method: string
  path: string
  /** Sorted and encoded, without `?` */
  query: string
  /** Flat list of `name, value` pairs. The headers of the signature are appended to it. */
  headers: string[]
  payloadHash: string
  credentials: Credentials
  /** Milliseconds since the epoch */
  time: number
}

/**
 * Signs the requests for a region and a service. The signing key changes once
 * per day, so it is cached together with everything that can be derived from it.
 */
export class Signer {
  readonly region: string
  readonly service: string
  readonly algorithm: string = ALGORITHM
  #day = ''
  #accessKeyId = ''
  #secretAccessKey = ''
  #scope = ''
  // HMAC is computed with two one-shot hashes over these preallocated blocks, which start
  // with the padded key. It is several times faster than creating an Hmac object.
  #inner = Buffer.alloc(BLOCK + 1024)
  #outer = Buffer.alloc(BLOCK + 32)

  constructor (region: string, service: string) {
    this.region = region
    this.service = service
  }

  scope (date: string): string {
    return `${date.slice(0, 8)}/${this.region}/${this.service}/aws4_request`
  }

  protected prepare (credentials: Credentials, date: string): string {
    if (this.#secretAccessKey !== credentials.secretAccessKey || this.#accessKeyId !== credentials.accessKeyId || !date.startsWith(this.#day) || this.#day === '') {
      const day = date.slice(0, 8)
      const key = hmac(hmac(hmac(hmac('AWS4' + credentials.secretAccessKey, day), this.region), this.service), 'aws4_request')
      for (let i = 0; i < BLOCK; i++) {
        const k = i < key.length ? key[i] : 0
        this.#inner[i] = k ^ 0x36
        this.#outer[i] = k ^ 0x5c
      }
      this.#day = day
      this.#accessKeyId = credentials.accessKeyId
      this.#secretAccessKey = credentials.secretAccessKey
      this.#scope = this.scope(date)
    }
    return this.#scope
  }

  #hmac (data: string | Buffer): string {
    const inner = this.#inner
    const outer = this.#outer
    const length = typeof data === 'string' ? Buffer.byteLength(data) : data.length
    if (length > inner.length - BLOCK) {
      const block = Buffer.concat([inner.subarray(0, BLOCK), Buffer.from(data as string)])
      outer.write(hash('sha256', block, 'latin1'), BLOCK, 'latin1')
    } else {
      if (typeof data === 'string') inner.write(data, BLOCK)
      else data.copy(inner, BLOCK)
      outer.write(hash('sha256', inner.subarray(0, BLOCK + length), 'latin1'), BLOCK, 'latin1')
    }
    return hash('sha256', outer, 'hex')
  }

  /** Signs an arbitrary string, as needed by the POST policies. */
  signString (data: string, credentials: Credentials, date: string): string {
    this.prepare(credentials, date)
    return this.#hmac(data)
  }

  protected signature (canonicalRequest: string, credentials: Credentials, date: string): string {
    const scope = this.prepare(credentials, date)
    return this.#hmac(`${ALGORITHM}\n${date}\n${scope}\n${hash('sha256', canonicalRequest, 'hex')}`)
  }

  /** Adds the headers that are specific of the algorithm. */
  protected extraHeaders (headers: string[]): void {}

  /** Signs a request adding the `authorization` header. Returns the signature. */
  sign (input: SignatureInput): string {
    const { headers, credentials } = input
    const date = amzDate(input.time)
    headers.push('x-amz-content-sha256', input.payloadHash, 'x-amz-date', date)
    if (credentials.sessionToken !== undefined) headers.push('x-amz-security-token', credentials.sessionToken)
    this.extraHeaders(headers)
    sortHeaders(headers)

    let canonical = input.method + '\n' + input.path + '\n' + input.query + '\n'
    let signed = ''
    for (let i = 0; i < headers.length; i += 2) {
      const name = headers[i]
      if (UNSIGNABLE.has(name)) continue
      canonical += name + ':' + canonicalValue(headers[i + 1]) + '\n'
      signed += signed === '' ? name : ';' + name
    }
    canonical += '\n' + signed + '\n' + input.payloadHash

    const signature = this.signature(canonical, credentials, date)
    headers.push('authorization', `${this.algorithm} Credential=${credentials.accessKeyId}/${this.scope(date)}, SignedHeaders=${signed}, Signature=${signature}`)
    return signature
  }

  /** Signs a request adding the signature to the query string, which is returned. */
  presign (input: SignatureInput & { expiresIn: number }): string {
    const { headers, credentials } = input
    const date = amzDate(input.time)
    sortHeaders(headers)
    let canonicalHeaders = ''
    let signed = ''
    for (let i = 0; i < headers.length; i += 2) {
      canonicalHeaders += headers[i] + ':' + canonicalValue(headers[i + 1]) + '\n'
      signed += signed === '' ? headers[i] : ';' + headers[i]
    }

    const params = input.query === '' ? [] : input.query.split('&')
    const add = (name: string, value: string): void => { params.push(name + '=' + encodeURIComponent(value)) }
    add('X-Amz-Algorithm', this.algorithm)
    add('X-Amz-Content-Sha256', input.payloadHash)
    add('X-Amz-Credential', `${credentials.accessKeyId}/${this.scope(date)}`)
    add('X-Amz-Date', date)
    add('X-Amz-Expires', String(input.expiresIn))
    add('X-Amz-SignedHeaders', signed)
    if (credentials.sessionToken !== undefined) add('X-Amz-Security-Token', credentials.sessionToken)
    const extra: string[] = []
    this.extraHeaders(extra)
    if (extra.length > 0) add('X-Amz-Region-Set', extra[1])
    const query = sortQuery(params)

    const canonical = `${input.method}\n${input.path}\n${query}\n${canonicalHeaders}\n${signed}\n${input.payloadHash}`
    return `${query}&X-Amz-Signature=${this.signature(canonical, credentials, date)}`
  }
}

/** Sorts `name=value` pairs by name, as `=` sorts after some of the characters allowed in a name. */
function sortQuery (params: string[]): string {
  return params
    .map((p) => { const i = p.indexOf('='); return [p.slice(0, i), p] as const })
    .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)
    .map((p) => p[1])
    .join('&')
}

/**
 * Signs the chunks of a streamed body. Each signature depends on the previous
 * one, starting from the signature of the request.
 */
export class ChunkSigner {
  #signer: Signer
  #credentials: Credentials
  #date: string
  #previous: string

  constructor (signer: Signer, credentials: Credentials, time: number, seed: string) {
    this.#signer = signer
    this.#credentials = credentials
    this.#date = amzDate(time)
    this.#previous = seed
  }

  #sign (algorithm: string, hashes: string): string {
    const data = `${algorithm}\n${this.#date}\n${this.#signer.scope(this.#date)}\n${this.#previous}\n${hashes}`
    this.#previous = this.#signer.signString(data, this.#credentials, this.#date)
    return this.#previous
  }

  chunk (data: Uint8Array): string {
    return this.#sign('AWS4-HMAC-SHA256-PAYLOAD', `${EMPTY_SHA256}\n${hash('sha256', data, 'hex')}`)
  }

  trailer (name: string, value: string): string {
    return this.#sign('AWS4-HMAC-SHA256-TRAILER', hash('sha256', `${name}:${value}\n`, 'hex'))
  }
}

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n

/** Derives the ECDSA key from the credentials, with the KDF in counter mode of NIST SP 800-108. */
function deriveEcdsaKey (credentials: Credentials): KeyObject {
  for (let counter = 1; counter < 255; counter++) {
    const digest = createHmac('sha256', 'AWS4A' + credentials.secretAccessKey)
      .update(Buffer.from([0, 0, 0, 1]))
      .update(ALGORITHM_V4A)
      .update(Buffer.from([0]))
      .update(credentials.accessKeyId)
      .update(Buffer.from([counter, 0, 0, 1, 0]))
      .digest('hex')
    const candidate = BigInt('0x' + digest)
    if (candidate > P256_ORDER - 2n) continue
    const d = Buffer.from((candidate + 1n).toString(16).padStart(64, '0'), 'hex')
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(d)
    const point = ecdh.getPublicKey()
    return createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        d: d.toString('base64url'),
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url')
      }
    })
  }
  throw new Error('Could not derive a SigV4a key from the credentials')
}

/** SigV4a, needed by the Multi-Region Access Points. `region` is a comma separated set. */
export class SignerV4a extends Signer {
  override readonly algorithm = ALGORITHM_V4A
  #key: KeyObject | undefined
  #secretAccessKey = ''
  #accessKeyId = ''

  override scope (date: string): string {
    return `${date.slice(0, 8)}/${this.service}/aws4_request`
  }

  protected override extraHeaders (headers: string[]): void {
    headers.push('x-amz-region-set', this.region)
  }

  protected override signature (canonicalRequest: string, credentials: Credentials, date: string): string {
    if (this.#key === undefined || this.#secretAccessKey !== credentials.secretAccessKey || this.#accessKeyId !== credentials.accessKeyId) {
      this.#key = deriveEcdsaKey(credentials)
      this.#secretAccessKey = credentials.secretAccessKey
      this.#accessKeyId = credentials.accessKeyId
    }
    const stringToSign = `${ALGORITHM_V4A}\n${date}\n${this.scope(date)}\n${hash('sha256', canonicalRequest, 'hex')}`
    return ecdsaSign('sha256', Buffer.from(stringToSign), this.#key).toString('hex')
  }
}
