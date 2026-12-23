import { createHash, hash } from 'node:crypto'
import type { Hash } from 'node:crypto'
import * as zlib from 'node:zlib'
import { wasm } from './generated/crc-wasm.ts'
import type { ChecksumImplementation } from './types.ts'

// The types of WebAssembly are only part of the DOM library
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object
  Instance: new (module: object) => { exports: unknown }
}

interface CrcExports {
  memory: { buffer: ArrayBuffer }
  crc32c: (crc: number, offset: number, length: number) => number
  crc64: (crc: bigint, offset: number, length: number) => bigint
}

const { crc32 } = zlib
// Added in Node.js 26.14. It is several times faster than WebAssembly where it is hardware accelerated.
const nativeCrc32c = (zlib as { crc32c?: (data: Uint8Array, value?: number) => number }).crc32c

const DATA = 65536
const CHUNK = 65536
// The layout of codegen/crc.ts
const SHIFT_64 = 131072
const SHIFT_32 = 147456
const LANE = 1024

let wasmExports: CrcExports | undefined
let wasmData: Uint8Array

function load (): CrcExports {
  if (wasmExports !== undefined) return wasmExports
  const module = new WebAssembly.Module(Buffer.from(wasm, 'base64'))
  const exports = new WebAssembly.Instance(module).exports as CrcExports
  const { buffer } = exports.memory

  const t64 = new BigUint64Array(buffer, 0, 16 * 256)
  const t32 = new Uint32Array(buffer, 32768, 16 * 256)
  for (let i = 0; i < 256; i++) {
    let a = BigInt(i)
    let b = i
    for (let j = 0; j < 8; j++) {
      a = a & 1n ? (a >> 1n) ^ 0x9a6c9329ac4bc9b5n : a >> 1n
      b = b & 1 ? (b >>> 1) ^ 0x82f63b78 : b >>> 1
    }
    t64[i] = a
    t32[i] = b
  }
  for (let i = 256; i < 16 * 256; i++) {
    const a = t64[i - 256]
    const b = t32[i - 256]
    t64[i] = (a >> 8n) ^ t64[Number(a & 255n)]
    t32[i] = (b >>> 8) ^ t32[b & 255]
  }

  // To move a CRC forward by LANE bytes, the CRCs of LANE zero bytes starting from each bit
  const s64 = new BigUint64Array(buffer, SHIFT_64, 8 * 256)
  const s32 = new Uint32Array(buffer, SHIFT_32, 4 * 256)
  new Uint8Array(buffer, DATA, LANE).fill(0)
  for (let bit = 0; bit < 64; bit++) {
    const a = BigInt.asUintN(64, exports.crc64(1n << BigInt(bit), DATA, LANE))
    const b = bit < 32 ? exports.crc32c(1 << bit, DATA, LANE) : 0
    const table = (bit >> 3) * 256
    const step = 1 << (bit & 7)
    for (let i = step; i < 2 * step; i++) {
      s64[table + i] = s64[table + i - step] ^ a
      if (bit < 32) s32[table + i] = s32[table + i - step] ^ b
    }
  }

  wasmData = new Uint8Array(buffer, DATA, CHUNK)
  wasmExports = exports
  return exports
}

/** Incremental checksum that produces the base64 value used by the S3 headers. */
export interface Hasher {
  update: (chunk: Uint8Array) => void
  digest: () => string
}

function base64Int32 (value: number): string {
  const b = Buffer.allocUnsafe(4)
  b.writeInt32BE(value | 0)
  return b.toString('base64')
}

class Crc32 implements Hasher {
  #crc = 0
  update (chunk: Uint8Array): void {
    // With no data zlib can start again from 0, losing the checksum of the previous chunks (seen on Node.js 22).
    // undici delivers empty chunks when the parser is resumed after backpressure.
    if (chunk.length !== 0) this.#crc = crc32(chunk, this.#crc)
  }

  digest (): string {
    return base64Int32(this.#crc)
  }
}

class NativeCrc32c implements Hasher {
  #crc = 0
  update (chunk: Uint8Array): void {
    if (chunk.length !== 0) this.#crc = nativeCrc32c!(chunk, this.#crc)
  }

  digest (): string {
    return base64Int32(this.#crc)
  }
}

/** Used when `zlib.crc32c()` is not available. */
export class WasmCrc32c implements Hasher {
  #crc = -1
  #wasm = load()
  update (chunk: Uint8Array): void {
    for (let i = 0; i < chunk.length; i += CHUNK) {
      const part = chunk.length <= CHUNK ? chunk : chunk.subarray(i, i + CHUNK)
      wasmData.set(part)
      this.#crc = this.#wasm.crc32c(this.#crc, DATA, part.length)
    }
  }

  digest (): string {
    return base64Int32(~this.#crc)
  }
}

class Crc64Nvme implements Hasher {
  #crc = -1n
  #wasm = load()
  update (chunk: Uint8Array): void {
    for (let i = 0; i < chunk.length; i += CHUNK) {
      const part = chunk.length <= CHUNK ? chunk : chunk.subarray(i, i + CHUNK)
      wasmData.set(part)
      this.#crc = this.#wasm.crc64(this.#crc, DATA, part.length)
    }
  }

  digest (): string {
    const b = Buffer.allocUnsafe(8)
    b.writeBigUInt64BE(BigInt.asUintN(64, ~this.#crc))
    return b.toString('base64')
  }
}

class CryptoHasher implements Hasher {
  #hash: Hash
  constructor (algorithm: string) {
    this.#hash = createHash(algorithm)
  }

  update (chunk: Uint8Array): void {
    this.#hash.update(chunk)
  }

  digest (): string {
    return this.#hash.digest('base64')
  }
}

class CustomHasher implements Hasher {
  #checksum: ChecksumImplementation
  constructor (checksum: ChecksumImplementation) {
    this.#checksum = checksum
  }

  update (chunk: Uint8Array): void {
    this.#checksum.update(chunk)
  }

  digest (): string {
    const bytes = this.#checksum.digest()
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Custom checksum algorithms must return their digest synchronously')
    }
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
}

export interface ChecksumAlgorithmInfo {
  name: string
  /** Name of the header, or of the trailer. */
  header: string
  /** Length of the base64 encoded value. */
  length: number
  create: () => Hasher
  /** Checksum of data which is completely in memory. */
  oneShot: (data: Uint8Array) => string
}

function define (name: string, size: number, create: () => Hasher, oneShot?: (data: Uint8Array) => string): ChecksumAlgorithmInfo {
  return {
    name,
    header: name === 'MD5' ? 'content-md5' : `x-amz-checksum-${name.toLowerCase()}`,
    length: size === 0 ? 0 : Math.ceil(size / 3) * 4,
    create,
    oneShot: oneShot ?? ((data) => {
      const hasher = create()
      hasher.update(data)
      return hasher.digest()
    })
  }
}

// In order of preference for validating the responses, the fastest first.
const builtin = [
  define('CRC32', 4, () => new Crc32(), (data) => base64Int32(crc32(data))),
  nativeCrc32c === undefined
    ? define('CRC32C', 4, () => new WasmCrc32c())
    : define('CRC32C', 4, () => new NativeCrc32c(), (data) => base64Int32(nativeCrc32c(data))),
  define('CRC64NVME', 8, () => new Crc64Nvme()),
  define('SHA1', 20, () => new CryptoHasher('sha1'), (data) => hash('sha1', data, 'base64')),
  define('SHA256', 32, () => new CryptoHasher('sha256'), (data) => hash('sha256', data, 'base64')),
  define('SHA512', 64, () => new CryptoHasher('sha512'), (data) => hash('sha512', data, 'base64')),
  define('MD5', 16, () => new CryptoHasher('md5'), (data) => hash('md5', data, 'base64'))
]

export class ChecksumRegistry {
  #byName = new Map<string, ChecksumAlgorithmInfo>()
  #responses: Array<{ header: string, info: ChecksumAlgorithmInfo }>

  constructor (custom: Record<string, new () => ChecksumImplementation> = {}) {
    for (const info of builtin) this.#byName.set(info.name, info)
    for (const [name, Algorithm] of Object.entries(custom)) {
      this.#byName.set(name, define(name, 0, () => new CustomHasher(new Algorithm())))
    }
    this.#responses = [...this.#byName.values()].map((info) => ({ header: `x-amz-checksum-${info.name.toLowerCase()}`, info }))
  }

  get (name: string): ChecksumAlgorithmInfo {
    const info = this.#byName.get(name)
    if (info === undefined) {
      throw new TypeError(`The checksum algorithm "${name}" is not supported. Use one of ${[...this.#byName.keys()].join(', ')}, or provide it in the "checksumAlgorithms" option`)
    }
    return info
  }

  /** Finds the checksum to use to validate a response. */
  forResponse (headers: Record<string, string>): { header: string, info: ChecksumAlgorithmInfo, expected: string } | undefined {
    for (const { header, info } of this.#responses) {
      const expected = headers[header]
      // Composite checksums (`<checksum of the checksums>-<number of parts>`) can't be verified
      if (expected !== undefined && !expected.includes('-')) return { header, info, expected }
    }
    return undefined
  }
}
