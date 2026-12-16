import { hash } from 'node:crypto'

export { parseDate, parseHttpDate } from './xml.ts'

const SAFE = /^[A-Za-z0-9\-_.~]*$/
const SAFE_PATH = /^[A-Za-z0-9\-_.~/]*$/
const percent = (c: string): string => '%' + c.charCodeAt(0).toString(16).toUpperCase()

/** RFC 3986 encoding, as required by SigV4. */
export function encode (value: string): string {
  return SAFE.test(value) ? value : encodeURIComponent(value).replace(/[!'()*]/g, percent)
}

/** Same as {@link encode}, but it preserves the slashes. */
export function encodePath (value: string): string {
  return SAFE_PATH.test(value) ? value : encodeURIComponent(value).replace(/[!'()*]/g, percent).replaceAll('%2F', '/')
}

export function isoDate (date: Date): string {
  return date.toISOString().replace('.000Z', 'Z')
}

export function httpDate (date: Date): string {
  return date.toUTCString()
}

export function pushMetadata (headers: string[], metadata: Record<string, string>): void {
  for (const key of Object.keys(metadata)) {
    const value = metadata[key]
    if (value != null) headers.push('x-amz-meta-' + key.toLowerCase(), '' + value)
  }
}

export function readMetadata (headers: Record<string, string | string[]>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key in headers) {
    if (key.startsWith('x-amz-meta-')) {
      const value = headers[key]
      const name = key.slice(11)
      const text = typeof value === 'string' ? value : value.join(', ')
      if (name === '__proto__') Object.defineProperty(out, name, { value: text, enumerable: true, configurable: true, writable: true })
      else out[name] = text
    }
  }
  return out
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Accepts raw or base64 encoded keys, and adds the MD5 that S3 requires. */
export function pushSseKey (headers: string[], name: string, key: string | Uint8Array | ArrayBuffer): void {
  let bytes: Buffer
  if (typeof key === 'string') {
    const decoded = BASE64.test(key) ? Buffer.from(key, 'base64') : undefined
    bytes = decoded?.length === 32 ? decoded : Buffer.from(key)
  } else {
    bytes = toBuffer(key)
  }
  headers.push(name, bytes.toString('base64'), name + '-md5', hash('md5', bytes, 'base64'))
}

export function toBuffer (data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Buffer {
  if (typeof data === 'string') return Buffer.from(data)
  if (Buffer.isBuffer(data)) return data
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return Buffer.from(data as ArrayBuffer)
}
