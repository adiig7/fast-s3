import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { ChecksumRegistry, WasmCrc32c } from '../src/checksums.ts'
import { parseIni, resolveConfig } from '../src/config.ts'
import { CredentialsCache } from '../src/credentials.ts'
import { resolveEndpoint } from '../src/endpoints.ts'
import { classifyError, CLIENT_ERROR, parseRetryAfter, RetryPolicy, THROTTLING, TRANSIENT } from '../src/retry.ts'
import { encode, encodePath } from '../src/serde.ts'
import { escapeXml, parseDate, parseHttpDate, XmlError, XmlReader } from '../src/xml.ts'
import { service } from './helpers/model.ts'

describe('official endpoint tests', () => {
  for (const { documentation, params, expect } of service.traits['smithy.rules#endpointTests'].testCases) {
    test(documentation ?? JSON.stringify(params), () => {
      if (expect.error !== undefined) {
        assert.throws(() => resolveEndpoint(params), { message: expect.error })
        return
      }
      const { url, authSchemes } = resolveEndpoint(params)
      assert.equal(url.replace(/\/$/, ''), expect.endpoint.url.replace(/\/$/, ''))
      const schemes = expect.endpoint.properties?.authSchemes
      if (schemes !== undefined) {
        assert.deepEqual(authSchemes.map((s) => [s.name, s.signingName, s.signingRegion]),
          schemes.map((s: any) => [s.name, s.signingName, s.signingRegion ?? s.signingRegionSet.join(',')]))
      }
    })
  }
})

describe('checksums', () => {
  test('empty chunks are ignored', () => {
    const registry = new ChecksumRegistry()
    for (const name of ['CRC32', 'CRC32C', 'CRC64NVME', 'SHA1', 'SHA256', 'SHA512', 'MD5']) {
      const info = registry.get(name)
      const hasher = info.create()
      for (const part of ['', 'hel', '', 'lo', '']) hasher.update(Buffer.from(part))
      assert.equal(hasher.digest(), info.oneShot(Buffer.from('hello')), name)
    }
  })

  const registry = new ChecksumRegistry(undefined)
  const hex = (name: string, data: string | Buffer): string => Buffer.from(registry.get(name).oneShot(Buffer.from(data as string)), 'base64').toString('hex')

  test('check values', () => {
    assert.equal(hex('CRC32', '123456789'), 'cbf43926')
    assert.equal(hex('CRC32C', '123456789'), 'e3069283')
    assert.equal(hex('CRC64NVME', '123456789'), 'ae8b14860a799888')
    for (const name of ['SHA1', 'SHA256']) assert.equal(hex(name, 'abc'), createHash(name).update('abc').digest('hex'))
  })

  // On Node.js 26.14 and later the registry uses zlib.crc32c(), so this is what keeps the fallback tested there
  test('the WebAssembly CRC32C matches the one of the registry', () => {
    const data = Buffer.from(Array.from({ length: 200_003 }, (_, i) => (i * 7919) >> 3 & 255))
    for (const length of [0, 1, 9, 65536, 65537, data.length]) {
      const hasher = new WasmCrc32c()
      hasher.update(data.subarray(0, length >> 1))
      hasher.update(data.subarray(length >> 1, length))
      assert.equal(hasher.digest(), registry.get('CRC32C').oneShot(data.subarray(0, length)), `${length} bytes`)
    }
  })

  test('the WebAssembly CRCs match a bit by bit calculation, around the blocks of the two lanes', () => {
    const crc64 = (data: Uint8Array): string => {
      let crc = 0xffffffffffffffffn
      for (const byte of data) {
        crc ^= BigInt(byte)
        for (let i = 0; i < 8; i++) crc = crc & 1n ? (crc >> 1n) ^ 0x9a6c9329ac4bc9b5n : crc >> 1n
      }
      return (crc ^ 0xffffffffffffffffn).toString(16).padStart(16, '0')
    }
    const crc32c = (data: Uint8Array): string => {
      let crc = 0xffffffff
      for (const byte of data) {
        crc ^= byte
        for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1
      }
      return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
    }
    const data = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7919 + (i >> 9)) >> 3 & 255))
    const digest = (hasher: { update: (chunk: Uint8Array) => void, digest: () => string }, part: Buffer, size: number): string => {
      for (let i = 0; i < part.length; i += size) hasher.update(part.subarray(i, i + size))
      return Buffer.from(hasher.digest(), 'base64').toString('hex')
    }
    for (const length of [0, 1, 15, 16, 17, 2047, 2048, 2049, 4096 + 2048 + 31, 65536, 65537]) {
      const part = data.subarray(3, 3 + length)
      const expected64 = crc64(part)
      const expected32 = crc32c(part)
      for (const size of [1000, 4096, 65536]) {
        assert.equal(digest(registry.get('CRC64NVME').create(), part, size), expected64, `CRC64NVME ${length} bytes in ${size}`)
        assert.equal(digest(new WasmCrc32c(), part, size), expected32, `CRC32C ${length} bytes in ${size}`)
      }
    }
  })

  test('incremental updates, also interleaved, match the one-shot calculation', () => {
    const data = Buffer.from(Array.from({ length: 300_001 }, (_, i) => (i * 7919) >> 3 & 255))
    for (const name of ['CRC32', 'CRC32C', 'CRC64NVME', 'SHA1', 'SHA256']) {
      const info = registry.get(name)
      const expected = info.oneShot(data)
      const hashers = [1, 7, 4096, 65537, data.length].map((size) => ({ size, hasher: info.create(), offset: 0 }))
      let pending = true
      while (pending) {
        pending = false
        for (const h of hashers) {
          if (h.offset >= data.length) continue
          // Single bytes are slow, so switch to the whole rest after a while
          const size = h.size === 1 && h.offset > 1000 ? data.length : h.size
          h.hasher.update(data.subarray(h.offset, h.offset + size))
          h.offset += size
          pending = true
        }
      }
      for (const h of hashers) assert.equal(h.hasher.digest(), expected, `${name} ${h.size}`)
    }
    assert.equal(hex('CRC32', data), crc32(data).toString(16).padStart(8, '0'))
  })
})

describe('XML', () => {
  const read = (xml: string): XmlReader => { const r = new XmlReader(xml); r.next(); return r }

  test('values between escaped quotes', () => {
    for (const [escaped, expected] of [
      ['&quot;9b2cf535f27731c974343645a3985328&quot;', '"9b2cf535f27731c974343645a3985328"'],
      ['&quot;9b2cf535f27731c974343645a3985328-12&quot;', '"9b2cf535f27731c974343645a3985328-12"'],
      ['&quot;&quot;', '""'],
      ['&quot;', '"'],
      ['&quot;a', '"a'],
      ['a&quot;', 'a"'],
      ['&quot;a&amp;b&quot;', '"a&b"'],
      ['&quot;a&b&quot;', '"a&b"'],
      ['&quot;a&quot;b&quot;', '"a"b"'],
      ['&quot;&amp;quot;&quot;', '"&quot;"']
    ]) assert.equal(read(`<a>${escaped}</a>`).text(), expected, escaped)
  })

  test('entities, CDATA, comments and processing instructions', () => {
    const r = read('<?xml version="1.0"?><!-- <a> --><a>&lt;&amp;&gt;&quot;&apos;&#233;&#x1F600;<!-- x --><![CDATA[<b>&amp;]]></a>')
    assert.equal(r.text(), '<&>"\'é😀<b>&amp;')
  })

  test('attributes and empty elements', () => {
    const r = read('<a xsi:type="T&amp;U" b=\'c\'><c/><d></d><e a="/>">1</e></a>')
    assert.equal(r.name(), 'a')
    assert.equal(r.attr('xsi:type'), 'T&U')
    assert.ok(r.next())
    assert.equal(r.name(), 'c')
    assert.equal(r.text(), '')
    assert.ok(r.next())
    assert.equal(r.text(), '')
    assert.ok(r.next())
    assert.equal(r.num(), 1)
    assert.ok(!r.next())
  })

  test('unknown elements can be skipped', () => {
    const r = read('<a><skip><a><skip/></a>text</skip><b>1</b></a>')
    r.next()
    r.skip()
    assert.ok(r.next())
    assert.equal(r.text(), '1')
  })

  test('malformed documents', () => {
    for (const xml of ['', 'text', '<a', '<a><b>', '<a><b></a>']) {
      assert.throws(() => { const r = read(xml); while (r.next()) r.text() }, XmlError, xml)
    }
  })

  test('escaping', () => {
    assert.equal(escapeXml('a<b>&"c"\r\n\u0085 '), 'a&lt;b&gt;&amp;&quot;c&quot;&#x0D;&#x0A;&#x85;&#x2028;')
    assert.equal(escapeXml('plain é'), 'plain é')
  })

  test('dates', () => {
    for (const s of ['2026-12-16T10:20:30.123Z', '2026-12-16T10:20:30Z', '2024-02-29T00:00:00.000Z', '1969-12-31T23:59:59.000Z', '2026-12-16T10:20:30+01:00']) {
      assert.equal(parseDate(s)?.getTime(), Date.parse(s), s)
    }
    assert.equal(parseHttpDate('Wed, 16 Dec 2026 10:20:30 GMT')?.getTime(), Date.parse('2026-12-16T10:20:30Z'))
    assert.equal(parseHttpDate('nonsense'), undefined)
  })
})

test('URI encoding', () => {
  assert.equal(encode("a/b c+!'()*~é-_."), 'a%2Fb%20c%2B%21%27%28%29%2A~%C3%A9-_.')
  assert.equal(encodePath("a/b c+!'()*~é-_."), 'a/b%20c%2B%21%27%28%29%2A~%C3%A9-_.')
})

describe('config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fast-s3-config-'))
  after(() => rmSync(dir, { recursive: true }))
  const env = { AWS_CONFIG_FILE: join(dir, 'config'), AWS_SHARED_CREDENTIALS_FILE: join(dir, 'credentials') }
  writeFileSync(env.AWS_CONFIG_FILE, `
[default]
region = eu-west-1 ; comment
max_attempts = 5
[profile other]
region=us-west-2
s3_use_arn_region = true
request_checksum_calculation = when_required
services = local
s3 =
  max_concurrent_requests = 20
retry_mode = adaptive
[services local]
s3 =
  endpoint_url = http://localhost:1234
`)
  writeFileSync(env.AWS_SHARED_CREDENTIALS_FILE, '[default]\naws_access_key_id = a\n')

  test('INI files', () => {
    const other = parseIni('[profile  "a b"]\na=1\ns3 =\n  x = 2\nb=3').get('profile a b')
    assert.deepEqual({ ...other }, { a: '1', s3: '', 's3.x': '2', b: '3' })
    assert.equal(parseIni('[__proto__]\na=1').get('__proto__')!.a, '1')
  })

  test('priority: options, environment, files, defaults', () => {
    assert.equal(resolveConfig({}, env).region, 'eu-west-1')
    assert.equal(resolveConfig({}, env).maxAttempts, 5)
    assert.equal(resolveConfig({}, { ...env, AWS_REGION: 'a' }).region, 'a')
    assert.equal(resolveConfig({ region: 'b' }, { ...env, AWS_REGION: 'a' }).region, 'b')
    const other = resolveConfig({ profile: 'other' }, env)
    assert.equal(other.region, 'us-west-2')
    assert.equal(other.useArnRegion, true)
    assert.equal(other.endpoint, 'http://localhost:1234')
    assert.equal(other.retryMode, 'adaptive')
    assert.equal(other.requestChecksumCalculation, 'WHEN_REQUIRED')
    assert.equal(resolveConfig({}, { ...env, AWS_PROFILE: 'other' }).region, 'us-west-2')
    assert.equal(resolveConfig({}, { ...env, AWS_ENDPOINT_URL_S3: 'http://a', AWS_ENDPOINT_URL: 'http://b' }).endpoint, 'http://a')
    assert.throws(() => resolveConfig({}, { ...env, AWS_USE_FIPS_ENDPOINT: 'yes' }), TypeError)
    assert.throws(() => resolveConfig({ maxAttempts: 0 }, env), TypeError)
  })

  test('FIPS pseudo regions', () => {
    const { region, useFips } = resolveConfig({ region: 'fips-us-gov-west-1' }, env)
    assert.deepEqual([region, useFips], ['us-gov-west-1', true])
  })
})

describe('credentials', () => {
  const make = (ttl?: number): any => ({ accessKeyId: 'a', secretAccessKey: 'b', expiration: ttl === undefined ? undefined : new Date(Date.now() + ttl) })
  const minutes = 60_000

  test('concurrent calls are deduplicated, then synchronous', async () => {
    let calls = 0
    const cache = new CredentialsCache(async () => { calls++; return make(60 * minutes) })
    await Promise.all([cache.get(), cache.get()])
    assert.ok(!(cache.get() instanceof Promise))
    assert.equal(calls, 1)
  })

  test('refreshed in the background while still valid', async () => {
    let calls = 0
    const cache = new CredentialsCache(async () => {
      if (++calls === 2) throw new Error('temporary')
      return make(calls === 1 ? 3 * minutes : 60 * minutes)
    })
    const first = await cache.get()
    assert.equal(await cache.get(), first)
    await new Promise(setImmediate)
    assert.equal(await cache.get(), first)
    await new Promise(setImmediate)
    assert.notEqual(await cache.get(), first)
    assert.equal(calls, 3)
  })

  test('never used when about to expire', async () => {
    let calls = 0
    const cache = new CredentialsCache(async () => make(++calls === 1 ? 10_000 : 60 * minutes))
    const first = await cache.get()
    assert.notEqual(await cache.get(), first)
  })

  test('failures are not cached', async () => {
    let calls = 0
    const cache = new CredentialsCache(async () => { if (++calls === 1) throw new Error('no'); return make() })
    await assert.rejects(async () => await cache.get(), /no/)
    await cache.get()
  })

  test('validation', async () => {
    assert.throws(() => new CredentialsCache({} as any), TypeError)
    await assert.rejects(async () => await new CredentialsCache(async () => ({}) as any).get(), TypeError)
  })
})

describe('retry policy', () => {
  test('classification', () => {
    assert.equal(classifyError({ name: 'SlowDown', $metadata: { httpStatusCode: 503 } }), THROTTLING)
    assert.equal(classifyError({ name: 'x', $metadata: { httpStatusCode: 429 } }), THROTTLING)
    assert.equal(classifyError({ name: 'x', $metadata: { httpStatusCode: 502 } }), TRANSIENT)
    assert.equal(classifyError({ code: 'ECONNRESET' }), TRANSIENT)
    assert.equal(classifyError(new AggregateError([{ code: 'ECONNREFUSED' }])), TRANSIENT)
    assert.equal(classifyError(new Error('a', { cause: { code: 'EPIPE' } })), TRANSIENT)
    assert.equal(classifyError({ name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } }), CLIENT_ERROR)
    assert.equal(classifyError(undefined), CLIENT_ERROR)
  })

  test('the quota is limited', () => {
    const policy = new RetryPolicy(10)
    let retries = 0
    while (policy.next(TRANSIENT, 1, undefined) !== -1) retries++
    assert.equal(retries, Math.floor(500 / 14))
    policy.success(2)
    assert.notEqual(policy.next(TRANSIENT, 1, undefined), -1)
  })

  test('delays', () => {
    const policy = new RetryPolicy(20)
    for (let i = 0; i < 20; i++) assert.ok(policy.next(TRANSIENT, 1, undefined) < 50)
    assert.ok(policy.next(TRANSIENT, 1, 2000) >= 2000)
    assert.ok(policy.next(TRANSIENT, 1, 1e9) < 6000)
    assert.equal(parseRetryAfter({ 'retry-after': '2' }), 2000)
    assert.equal(parseRetryAfter({ 'retry-after': 'x' }), undefined)
    assert.equal(parseRetryAfter({}), undefined)
  })
})
