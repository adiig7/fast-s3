import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32 } from 'node:zlib'
import { CaptureServer } from './helpers/capture.ts'
import { ChecksumMismatchError, readInto } from '../src/index.ts'

const server = new CaptureServer()
before(() => server.start())
after(() => server.stop())
beforeEach(() => { server.requests = [] })

const input = { Bucket: 'bucket', Key: 'key' }
const crc = (data: Buffer): string => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(crc32(data))
  return b.toString('base64')
}

function respond (body: Buffer, headers: Record<string, string> = {}): void {
  server.handler = (_, res) => {
    res.writeHead(200, { 'content-length': String(body.length), ...headers })
    res.end(body)
  }
}

test('fills the buffer and returns the part that was read', async () => {
  const client = server.client()
  const target = Buffer.alloc(16)
  respond(Buffer.from('hello'))
  const first = await readInto((await client.getObject(input)).Body!, target)
  assert.equal(first.toString(), 'hello')
  assert.equal(first.buffer, target.buffer)
  respond(Buffer.from('bye'))
  const second = await readInto((await client.getObject(input)).Body!, target)
  assert.equal(second.toString(), 'bye')
})

test('bodies of several chunks', async () => {
  const body = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251))
  respond(body)
  const result = await readInto((await server.client().getObject(input)).Body!, Buffer.alloc(body.length))
  assert.deepEqual(result, body)
})

test('a body larger than the buffer is destroyed', async () => {
  const client = server.client()
  respond(Buffer.alloc(100, 'a'))
  const { Body } = await client.getObject(input)
  await assert.rejects(readInto(Body!, Buffer.alloc(10)), RangeError)
  assert.equal(Body!.destroyed, true)
  respond(Buffer.from('ok'))
  assert.equal((await readInto((await client.getObject(input)).Body!, Buffer.alloc(10))).toString(), 'ok')
})

test('the checksum is verified', async () => {
  const body = Buffer.alloc(300_000, 'abc')
  respond(body, { 'x-amz-checksum-crc32': 'AAAAAA==' })
  const { Body } = await server.client().getObject(input)
  await assert.rejects(readInto(Body!, Buffer.alloc(body.length)), (err) =>
    err instanceof ChecksumMismatchError && err.received === crc(body))
})

test('aborting while reading', async () => {
  server.handler = (_, res) => { res.writeHead(200, { 'content-length': 10 }); res.write('a') }
  const controller = new AbortController()
  const { Body } = await server.client().getObject(input, { signal: controller.signal })
  setTimeout(() => controller.abort(), 20)
  await assert.rejects(readInto(Body!, Buffer.alloc(10)), { name: 'AbortError' })
})

test('a body that was already read', async () => {
  respond(Buffer.from('hello'))
  const { Body } = await server.client().getObject(input)
  await Body!.text()
  await assert.rejects(readInto(Body!, Buffer.alloc(10)), TypeError)
})
