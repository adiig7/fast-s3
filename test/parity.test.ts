// Compares this client with @aws-sdk/client-s3, for every operation in the model:
// the same input must produce the same HTTP request, the same response must produce the same output.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { hash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import * as aws from '@aws-sdk/client-s3'
import { parseXML } from '@aws-sdk/xml-builder'
import type { S3Client } from '../src/index.ts'
import { CaptureServer } from './helpers/capture.ts'
import type { CapturedRequest } from './helpers/capture.ts'
import { makeInput, makeResponse, operationNames, inputShape } from './helpers/model.ts'

const server = new CaptureServer()
let ours: S3Client
let theirs: aws.S3Client

before(async () => {
  await server.start()
  // The AWS SDK always hashes the body
  ours = server.client({ payloadSigning: 'always' })
  theirs = server.aws()
})
after(() => server.stop())

const method = (op: string): string => op[0].toLowerCase() + op.slice(1)
const callOurs = (op: string, input: any): Promise<any> => (ours as any)[method(op)](input)
const callTheirs = (op: string, input: any): Promise<any> => theirs.send(new (aws as any)[op + 'Command'](input))

const IGNORED_HEADERS = new Set([
  'user-agent', 'x-amz-user-agent', 'amz-sdk-invocation-id', 'amz-sdk-request',
  'authorization', 'x-amz-date', 'connection', 'transfer-encoding', 'x-amz-client-token'
])

// They depend on the order of the elements, so they are checked against the body instead
const BODY_HEADERS = new Set(['content-length', 'x-amz-content-sha256', 'x-amz-checksum-crc32'])

function verifyBodyHeaders ({ body, headers }: CapturedRequest, precalculated: boolean): void {
  if (headers['content-length'] !== undefined) assert.equal(Number(headers['content-length']), body.length)
  if (headers['x-amz-content-sha256'] !== 'UNSIGNED-PAYLOAD') assert.equal(headers['x-amz-content-sha256'], hash('sha256', body, 'hex'))
  if (headers['x-amz-checksum-crc32'] !== undefined && !precalculated) {
    assert.equal(Buffer.from(headers['x-amz-checksum-crc32'], 'base64').readUInt32BE(), crc32(body))
  }
}

function normalize (req: CapturedRequest): unknown {
  return {
    method: req.method,
    scope: /Credential=[^/]+\/\d+\/([^,]+)/.exec(req.headers.authorization)?.[1],
    // Both are equivalent for an operation on a bucket
    path: req.path.replace(/\/$/, ''),
    query: req.query.filter((p) => !p.startsWith('x-id=')).map((p) => p.endsWith('=') ? p.slice(0, -1) : p).sort(),
    headers: Object.fromEntries(Object.entries(req.headers)
      .filter(([k, v]) => !IGNORED_HEADERS.has(k) && !(k === 'content-length' && v === '0'))
      .map(([k, v]) => [k, BODY_HEADERS.has(k) && v !== 'UNSIGNED-PAYLOAD' ? 'present' : v.replace(/,\s+/g, ',')])
      .sort()),
    // The order of the elements is not significant
    body: req.body.toString().startsWith('<') ? parseXML(req.body.toString()) : req.body.toString()
  }
}

async function compareRequests (op: string, input: () => any): Promise<void> {
  server.handler = (_, res) => { res.end() }
  await callTheirs(op, input()).catch(() => {})
  const expected = normalize(server.last()) as any
  // The model marks its payload as unsigned, but the AWS SDK calculates the hash nevertheless
  if (op === 'WriteGetObjectResponse') expected.headers['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD'
  server.requests = []
  await callOurs(op, input()).catch((err) => { if (server.requests.length === 0) throw err })
  assert.deepEqual(normalize(server.last()), expected)
  verifyBodyHeaders(server.last(), Object.keys(input()).some((k) => k.startsWith('ChecksumCRC')))
}

test('every operation is available', () => {
  const commands = Object.keys(aws).filter((k) => k.endsWith('Command') && k !== '$Command').map((k) => k.slice(0, -7)).sort()
  assert.deepEqual(operationNames, commands)
  for (const op of operationNames) assert.equal(typeof (ours as any)[method(op)], 'function', op)
})

describe('requests with all the parameters', () => {
  for (const op of operationNames) test(op, () => compareRequests(op, () => makeInput(op, false)))
})

describe('requests with the required parameters only', () => {
  for (const op of operationNames) test(op, () => compareRequests(op, () => makeInput(op, true)))
})

describe('requests with precalculated checksums', () => {
  for (const op of operationNames) {
    const members = Object.keys(inputShape(op).members).filter((m) => /^Checksum(CRC|SHA)/.test(m))
    if (members.length === 0) continue
    test(op, () => compareRequests(op, () => ({ ...makeInput(op, true), [members[0]]: 'AAAAAA==' })))
  }
})

async function drain (output: any): Promise<any> {
  const { $metadata, ...rest } = output
  for (const [k, v] of Object.entries<any>(rest)) {
    if (typeof v?.pipe === 'function') rest[k] = (await buffer(v)).toString()
  }
  return { ...rest, status: $metadata.httpStatusCode }
}

describe('responses', () => {
  for (const op of operationNames) {
    // It needs a binary event stream, which has its own test
    if (op === 'SelectObjectContent') continue
    test(op, async () => {
      const response = makeResponse(op)
      server.handler = (_, res) => {
        res.writeHead(200, { ...response.headers, 'content-length': Buffer.byteLength(response.body) })
        res.end(response.body)
      }
      const expected = await drain(await callTheirs(op, makeInput(op, true)))
      const actual = await drain(await callOurs(op, makeInput(op, true)))
      assert.deepEqual(actual, expected)
    })
  }
})

describe('errors', () => {
  const cases: Array<[string, string, number, string]> = [
    ['modeled', 'GetObject', 404, '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>The key does not exist</Message><Key>a&amp;b</Key><RequestId>R</RequestId><HostId>H</HostId></Error>'],
    ['with members', 'GetObject', 403, '<Error><Code>InvalidObjectState</Code><Message>Archived</Message><StorageClass>GLACIER</StorageClass><AccessTier>ARCHIVE_ACCESS</AccessTier></Error>'],
    ['not modeled', 'PutObject', 400, '<Error><Code>EntityTooLarge</Code><Message>Too big</Message><MaxSizeAllowed>5</MaxSizeAllowed></Error>'],
    ['from a successful response', 'CompleteMultipartUpload', 200, '<?xml version="1.0"?>\n<Error><Code>InternalError</Code><Message>Try again</Message></Error>'],
    ['empty 404', 'HeadObject', 404, '']
  ]
  for (const [name, op, status, body] of cases) {
    test(name, async () => {
      server.handler = (_, res) => { res.writeHead(status); res.end(body) }
      const expected = await callTheirs(op, makeInput(op, true)).then(() => assert.fail(), (e) => e)
      const actual = await callOurs(op, makeInput(op, true)).then(() => assert.fail(), (e) => e)
      assert.equal(actual.name, expected.name)
      if (body !== '') assert.equal(actual.message, expected.message)
      assert.equal(actual.$fault, expected.$fault)
      assert.equal(actual.$metadata.httpStatusCode, expected.$metadata.httpStatusCode)
      for (const key of ['Key', 'StorageClass', 'AccessTier', 'MaxSizeAllowed']) assert.equal(actual[key], expected[key], key)
    })
  }
})
