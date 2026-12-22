import { after, before, describe, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, createPublicKey, verify } from 'node:crypto'
import { SignatureV4 } from '@smithy/signature-v4'
import { SignatureV4a } from '@smithy/signature-v4a'
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createPresignedPost } from '@aws-sdk/s3-presigned-post'
import { CaptureServer, credentials } from './helpers/capture.ts'
import { makeInput, operationNames } from './helpers/model.ts'
import { awsChunked, awsChunkedLength } from '../src/body.ts'
import { ChecksumRegistry } from '../src/checksums.ts'
import { ChunkSigner, Signer, SignerV4a } from '../src/signer.ts'

class Sha256 {
  #hash
  constructor (secret?: any) { this.#hash = secret === undefined ? createHash('sha256') : createHmac('sha256', secret) }
  update (data: any): void { this.#hash.update(data) }
  async digest (): Promise<Uint8Array> { return this.#hash.digest() }
  reset (): void {}
}

const server = new CaptureServer()
before(() => server.start())
after(() => server.stop())

function parseDate (date: string): Date {
  return new Date(date.replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z'))
}

describe('the signature of every operation matches the reference implementation', () => {
  const token = { ...credentials, sessionToken: 'some/token==' }
  for (const op of operationNames) {
    test(op, async () => {
      const client = server.client({ credentials: token }) as any
      await client[op[0].toLowerCase() + op.slice(1)](makeInput(op, false)).catch(() => {})
      const { method, path, query, headers } = server.last()
      const { authorization } = headers
      const signed = /SignedHeaders=([^,]+)/.exec(authorization)![1].split(';')
      for (const name of Object.keys(headers)) {
        if (name.startsWith('x-amz-')) assert.ok(signed.includes(name), `${name} is signed`)
      }
      // That the service is the right one is verified together with the other properties of the request
      const service = authorization.split('/')[3]
      const reference = new SignatureV4({ service, region: 'us-east-1', credentials: token, sha256: Sha256 as any, uriEscapePath: false, applyChecksum: false })
      const expected: any = await reference.sign({
        method,
        path,
        protocol: 'http:',
        hostname: 's3.test',
        query: Object.fromEntries(query.map((p) => p.split('=').map(decodeURIComponent))),
        headers: Object.fromEntries(signed.map((name) => [name, headers[name]]))
      } as any, { signingDate: parseDate(headers['x-amz-date']) })
      assert.equal(authorization, expected.headers.authorization)
    })
  }
})

test('the signing key changes with the day and with the credentials', async () => {
  const signer = new Signer('eu-west-1', 's3')
  for (const creds of [credentials, { accessKeyId: 'other', secretAccessKey: 'other' }, credentials]) {
    const reference = new SignatureV4({ service: 's3', region: 'eu-west-1', credentials: creds, sha256: Sha256 as any, uriEscapePath: false, applyChecksum: false })
    for (const time of ['2026-12-16T23:59:59Z', '2026-12-17T00:00:00Z', '2025-12-17T00:00:00Z']) {
      const headers = ['host', 'a.test', 'x-amz-meta-a', '  some   value ']
      signer.sign({ method: 'GET', path: '/a%20b', query: '', headers, payloadHash: 'UNSIGNED-PAYLOAD', credentials: creds, time: Date.parse(time) })
      const expected: any = await reference.sign({
        method: 'GET', path: '/a%20b', protocol: 'http:', hostname: 'a.test', query: {},
        headers: { host: 'a.test', 'x-amz-meta-a': '  some   value ', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }
      } as any, { signingDate: new Date(time) })
      assert.equal(headers.at(-1), expected.headers.authorization)
    }
  }
})

test('strings longer than the internal buffer', () => {
  const signer = new Signer('eu-west-1', 's3')
  const date = '20261216T000000Z'
  const hmac = (key: any, data: string): Buffer => createHmac('sha256', key).update(data).digest()
  const key = hmac(hmac(hmac(hmac('AWS4' + credentials.secretAccessKey, '20261216'), 'eu-west-1'), 's3'), 'aws4_request')
  for (const length of [0, 1, 63, 64, 400, 448, 1000, 100_000]) {
    const data = 'é'.repeat(length)
    assert.equal(signer.signString(data, credentials, date), hmac(key, data).toString('hex'), String(length))
  }
})

describe('signed chunks match the examples of the AWS documentation', () => {
  const example = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
  const data = Buffer.alloc(66560, 'a')
  const cases = [
    {
      name: 'without a trailer',
      algorithm: undefined,
      length: 66824,
      seed: '4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9',
      signatures: [
        'ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648',
        '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497',
        'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9'
      ]
    },
    {
      name: 'with a trailer',
      algorithm: 'CRC32C',
      length: 66946,
      seed: '106e2a8a18243abcf37539882f36619c00e2dfc72633413f02d3b74544bfeb8e',
      signatures: [
        'b474d8862b1487a5145d686f57f013e54db672cee1c953b3010fb58501ef5aa2',
        '1c1344b170168f8e65b41376b44b20fe354e373826ccbbe2c1d40a8cae51e5c7',
        '2ca2aba2005185cf7159c6277faf83795951dd77a3a99e6e65d5c9f85863f992',
        'd81f82fc3505edab99d459891051a732e8730629a2e4a59689829ca17fe2e435'
      ]
    }
  ]
  for (const { name, algorithm, length, seed, signatures } of cases) {
    test(name, async () => {
      const checksum = algorithm === undefined ? undefined : new ChecksumRegistry().get(algorithm)
      const signer = new ChunkSigner(new Signer('us-east-1', 's3'), example, Date.parse('2013-05-24T00:00:00Z'), seed)
      const chunks: Buffer[] = []
      for await (const chunk of awsChunked(new Blob([data]), checksum, { length: data.length, signer, chunkSize: 65536 })) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      assert.deepEqual(body.toString('latin1').match(/(?<=signature[=:])[0-9a-f]{64}/g), signatures)
      assert.equal(body.length, length)
      assert.equal(awsChunkedLength(data.length, checksum, true, 65536), length)
    })
  }
})

test('SigV4a', async () => {
  const signer = new SignerV4a('us-east-1,eu-west-1', 's3')
  const time = Date.parse('2026-12-16T10:00:00Z')
  const headers = ['host', 'a.test']
  signer.sign({ method: 'GET', path: '/key', query: 'a=b', headers, payloadHash: 'UNSIGNED-PAYLOAD', credentials, time })
  const ours = headers.at(-1)!
  assert.match(ours, /^AWS4-ECDSA-P256-SHA256 Credential=AKIDEXAMPLE\/20261216\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-region-set, Signature=[0-9a-f]+$/)

  // ECDSA signatures are random, so check that the one of the reference can be verified with the same key
  const reference: any = new SignatureV4a({ service: 's3', region: 'us-east-1,eu-west-1', credentials, sha256: Sha256 as any, uriEscapePath: false, applyChecksum: false })
  const expected = await reference.sign({
    method: 'GET', path: '/key', query: { a: 'b' }, protocol: 'http:', hostname: 'a.test', headers: { host: 'a.test', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }
  } as any, { signingDate: new Date(time) })
  assert.equal(ours.split(', Signature=')[0], expected.headers.authorization.split(', Signature=')[0])

  const canonical = 'GET\n/key\na=b\nhost:a.test\nx-amz-content-sha256:UNSIGNED-PAYLOAD\nx-amz-date:20261216T100000Z\nx-amz-region-set:us-east-1,eu-west-1\n\nhost;x-amz-content-sha256;x-amz-date;x-amz-region-set\nUNSIGNED-PAYLOAD'
  const stringToSign = `AWS4-ECDSA-P256-SHA256\n20261216T100000Z\n20261216/s3/aws4_request\n${createHash('sha256').update(canonical).digest('hex')}`
  const { deriveKeyPair } = await import('./helpers/v4a.ts')
  const publicKey = createPublicKey(deriveKeyPair(credentials.accessKeyId, credentials.secretAccessKey))
  for (const authorization of [ours, expected.headers.authorization]) {
    assert.ok(verify('sha256', Buffer.from(stringToSign), publicKey, Buffer.from(authorization.split('Signature=')[1], 'hex')))
  }
})

describe('presigned requests match the AWS SDK', () => {
  const token = { ...credentials, sessionToken: 'some/token==' }
  before(() => mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T10:00:00Z') }))
  after(() => mock.timers.reset())

  const normalize = (url: string): unknown => {
    const { origin, pathname, searchParams } = new URL(url)
    searchParams.delete('x-id')
    searchParams.delete('X-Amz-Signature')
    searchParams.delete('x-amz-user-agent')
    return { origin, pathname, query: [...searchParams].map(([k, v]) => [k.toLowerCase(), v]).sort() }
  }
  const input = { Bucket: 'my-bucket', Key: "some/folder/a b+c&d=é!'()*~" }
  const cases: Array<[string, string, any, any, any?]> = [
    ['get', 'getObject', GetObjectCommand, input],
    ['get with parameters', 'getObject', GetObjectCommand, { ...input, VersionId: 'v/1', ResponseContentType: 'text/plain', PartNumber: 2, RequestPayer: 'requester' }],
    ['head', 'headObject', HeadObjectCommand, input, { expiresIn: 60 }],
    ['put', 'putObject', PutObjectCommand, { ...input, ACL: 'public-read', Metadata: { a: 'b c' }, ContentType: 'text/plain' }, { expiresIn: 604800 }],
    ['put with signed headers', 'putObject', PutObjectCommand, { ...input, Metadata: { a: 'b c' }, ContentType: 'text/plain' }, { unhoistableHeaders: new Set(['x-amz-meta-a']), signableHeaders: new Set(['content-type']) }],
    ['upload part', 'uploadPart', UploadPartCommand, { ...input, UploadId: 'abc', PartNumber: 3 }]
  ]
  for (const [name, method, Command, params, options] of cases) {
    test(name, async () => {
      // Without it the SDK adds the checksum of an empty body to the presigned uploads, which then always fail
      const expected = await getSignedUrl(server.aws({ credentials: token, requestChecksumCalculation: 'WHEN_REQUIRED' }) as any, new Command(params), options)
      const actual = await server.client({ credentials: token }).presign(method as any, params, options)
      assert.deepEqual(normalize(actual), normalize(expected))
    })
  }

  test('invalid options', async () => {
    const client = server.client()
    await assert.rejects(client.presign('getObject', input, { expiresIn: 604801 }), TypeError)
    await assert.rejects(client.presign('getObject', { Bucket: 'b', Key: '' }), TypeError)
    await assert.rejects(client.presign('nope' as any, input as any), /Unknown operation/)
    await assert.rejects(server.client({ credentials: false }).presign('getObject', input), /credentials/)
  })

  test('POST policies', async () => {
    for (const params of [
      { Bucket: 'my-bucket', Key: 'a key' },
      {
        Bucket: 'my-bucket',
        Key: 'folder/${filename}', // eslint-disable-line no-template-curly-in-string
        Conditions: [{ acl: 'public-read' }, ['content-length-range', 0, 100]] as any,
        Fields: { acl: 'public-read' },
        Expires: 600
      }
    ]) {
      const expected = await createPresignedPost(server.aws({ credentials: token }) as any, params)
      const actual = await server.client({ credentials: token }).createPresignedPost(params)
      const decode = (p: { url: string, fields: Record<string, string> }): any => {
        const { Policy, 'X-Amz-Signature': _, ...fields } = p.fields
        const policy = JSON.parse(Buffer.from(Policy, 'base64').toString())
        policy.conditions = policy.conditions.map((c: any) => JSON.stringify(c)).sort()
        return { url: p.url.replace(/\/$/, ''), fields, policy }
      }
      assert.deepEqual(decode(actual), decode(expected))
    }
  })
})
