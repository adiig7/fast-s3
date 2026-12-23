// Integration tests against a real server.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import * as aws from '@aws-sdk/client-s3'
import * as undici from 'undici'
import { S3Client } from '../src/index.ts'
import { startRustFS } from '../scripts/rustfs.ts'
import type { RustFS } from '../scripts/rustfs.ts'

let rustfs: RustFS
let s3: S3Client
let sdk: aws.S3Client
const Bucket = `fast-s3-${Date.now()}`
const MB = 1024 * 1024

before(async () => {
  rustfs = await startRustFS()
  const options = { endpoint: rustfs.endpoint, credentials: rustfs.credentials, region: 'us-east-1', forcePathStyle: true }
  s3 = new S3Client(options)
  sdk = new aws.S3Client(options)
  await s3.createBucket({ Bucket })
  await s3.waitUntilBucketExists({ Bucket }, { maxWaitTime: 10 })
})

after(async () => {
  await s3?.close()
  sdk?.destroy()
  await rustfs?.stop()
})

describe('objects', () => {
  test('round trip', async () => {
    const Key = "some/folder/a b+c&d=é!'()*~ 😀.txt"
    const put = await s3.putObject({ Bucket, Key, Body: 'hello', ContentType: 'text/plain', CacheControl: 'no-cache', Metadata: { Some: 'a  b' } })
    const get = await s3.getObject({ Bucket, Key })
    assert.equal(await get.Body!.text(), 'hello')
    assert.equal(get.ETag, put.ETag)
    assert.equal(get.ContentType, 'text/plain')
    assert.equal(get.CacheControl, 'no-cache')
    assert.deepEqual(get.Metadata, { some: 'a  b' })
    const head = await s3.headObject({ Bucket, Key })
    assert.equal(head.ContentLength, 5)
    assert.ok(head.LastModified instanceof Date)
    // Both clients can read what the other one writes
    assert.equal(await (await sdk.send(new aws.GetObjectCommand({ Bucket, Key }))).Body!.transformToString(), 'hello')
    const { Contents } = await s3.listObjectsV2({ Bucket, Prefix: 'some/' })
    assert.deepEqual(Contents!.map((c) => [c.Key, c.Size]), [[Key, 5]])
    await s3.deleteObject({ Bucket, Key })
    await assert.rejects(s3.getObject({ Bucket, Key }), { name: 'NoSuchKey' })
    await assert.rejects(s3.headObject({ Bucket, Key }), { name: 'NotFound' })
  })

  for (const ChecksumAlgorithm of ['CRC32', 'CRC32C', 'CRC64NVME', 'SHA1', 'SHA256'] as const) {
    test(`${ChecksumAlgorithm} is verified by the server`, async () => {
      const data = randomBytes(200_000)
      for (const Body of [data, Readable.from([data.subarray(0, 1000), data.subarray(1000)]), new Blob([data])]) {
        const Key = `checksum-${ChecksumAlgorithm}`
        await s3.putObject({ Bucket, Key, Body, ContentLength: data.length, ChecksumAlgorithm })
        const get = await s3.getObject({ Bucket, Key })
        assert.ok(get[`Checksum${ChecksumAlgorithm}`])
        assert.ok(data.equals(await get.Body!.bytes()))
      }
      await assert.rejects(s3.putObject({ Bucket, Key: 'wrong', Body: 'abc', [`Checksum${ChecksumAlgorithm}`]: Buffer.alloc({ CRC32: 4, CRC32C: 4, CRC64NVME: 8, SHA1: 20, SHA256: 32 }[ChecksumAlgorithm]).toString('base64') }))
    })
  }

  for (const requestChecksumCalculation of ['WHEN_SUPPORTED', 'WHEN_REQUIRED'] as const) {
    test(`signed chunks, checksum ${requestChecksumCalculation}`, async () => {
      const client = new S3Client({ endpoint: rustfs.endpoint, credentials: rustfs.credentials, region: 'us-east-1', forcePathStyle: true, payloadSigning: 'always', requestChecksumCalculation })
      const data = randomBytes(200_000)
      await client.putObject({ Bucket, Key: 'signed', Body: Readable.from([data]), ContentLength: data.length })
      const get = await client.getObject({ Bucket, Key: 'signed' })
      assert.ok(data.equals(await get.Body!.bytes()))
      assert.ok(!get.ContentEncoding?.includes('aws-chunked'))
      await client.close()
    })
  }

  test('ranges and conditions', async () => {
    const { ETag } = await s3.putObject({ Bucket, Key: 'range', Body: '0123456789' })
    const part = await s3.getObject({ Bucket, Key: 'range', Range: 'bytes=2-4' })
    assert.equal(await part.Body!.text(), '234')
    assert.equal(part.ContentRange, 'bytes 2-4/10')
    await assert.rejects(s3.getObject({ Bucket, Key: 'range', IfNoneMatch: ETag }), (err: any) => err.$metadata.httpStatusCode === 304)
    await assert.rejects(s3.getObject({ Bucket, Key: 'range', IfMatch: '"nope"' }), (err: any) => err.name === 'PreconditionFailed')
    await assert.rejects(s3.getObject({ Bucket, Key: 'range', Range: 'bytes=20-' }), (err: any) => err.name === 'InvalidRange')
    await assert.rejects(s3.putObject({ Bucket, Key: 'range', Body: 'a', IfNoneMatch: '*' }), (err: any) => err.name === 'PreconditionFailed')
  })

  test('copy, tags, attributes and bulk delete', async () => {
    await s3.putObject({ Bucket, Key: 'source', Body: 'hello', Tagging: 'a=b' })
    const copy = await s3.copyObject({ Bucket, Key: 'copy', CopySource: `${Bucket}/source` })
    assert.ok(copy.CopyObjectResult!.ETag)
    await s3.putObjectTagging({ Bucket, Key: 'copy', Tagging: { TagSet: [{ Key: 'k+', Value: 'v @/é' }] } })
    assert.deepEqual((await s3.getObjectTagging({ Bucket, Key: 'copy' })).TagSet, [{ Key: 'k+', Value: 'v @/é' }])
    const { Deleted } = await s3.deleteObjects({ Bucket, Delete: { Objects: [{ Key: 'source' }, { Key: 'copy' }] } })
    assert.deepEqual(Deleted!.map((d) => d.Key).sort(), ['copy', 'source'])
  })

  test('SSE-C', async () => {
    const SSECustomerKey = randomBytes(32)
    const params = { Bucket, Key: 'sse', SSECustomerAlgorithm: 'AES256', SSECustomerKey } as any
    // Servers can refuse it over plain HTTP
    const put = await s3.putObject({ ...params, Body: 'secret' }).catch((err) => err)
    if (put instanceof Error) {
      assert.match(put.message, /secure|https|tls/i)
      return
    }
    assert.equal(await (await s3.getObject(params)).Body!.text(), 'secret')
    await assert.rejects(s3.getObject({ Bucket, Key: 'sse' }))
  })
})

describe('buckets', () => {
  test('configuration', async () => {
    await s3.putBucketVersioning({ Bucket, VersioningConfiguration: { Status: 'Enabled' } })
    assert.equal((await s3.getBucketVersioning({ Bucket })).Status, 'Enabled')
    const CORSRules = [{ AllowedMethods: ['GET', 'PUT'], AllowedOrigins: ['*'], AllowedHeaders: ['*'], MaxAgeSeconds: 10 }]
    await s3.putBucketCors({ Bucket, CORSConfiguration: { CORSRules } })
    assert.deepEqual((await s3.getBucketCors({ Bucket })).CORSRules, (await sdk.send(new aws.GetBucketCorsCommand({ Bucket }))).CORSRules)
    const Policy = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: ['s3:GetObject'], Resource: [`arn:aws:s3:::${Bucket}/public/*`] }] })
    await s3.putBucketPolicy({ Bucket, Policy })
    assert.equal(JSON.parse((await s3.getBucketPolicy({ Bucket })).Policy!).Version, '2012-10-17')
    await s3.putObject({ Bucket, Key: 'public/a', Body: 'public' })
    const anonymous = new S3Client({ endpoint: rustfs.endpoint, region: 'us-east-1', forcePathStyle: true, credentials: false })
    assert.equal(await (await anonymous.getObject({ Bucket, Key: 'public/a' })).Body!.text(), 'public')
    await anonymous.close()
    assert.ok((await s3.listBuckets()).Buckets!.some((b) => b.Name === Bucket))
  })

  test('pagination', async () => {
    await Promise.all(Array.from({ length: 25 }, (_, i) => s3.putObject({ Bucket, Key: `page/${String(i).padStart(2, '0')}`, Body: 'a' })))
    const pages = await Array.fromAsync(s3.paginateListObjectsV2({ Bucket, Prefix: 'page/' }, { pageSize: 10 }))
    assert.deepEqual(pages.map((p) => p.Contents!.length), [10, 10, 5])
    const { CommonPrefixes } = await s3.listObjectsV2({ Bucket, Delimiter: '/' })
    assert.ok(CommonPrefixes!.some((p) => p.Prefix === 'page/'))
  })
})

describe('uploads', () => {
  const data = randomBytes(12 * MB + 123)
  test('stream of unknown length', async () => {
    const source = Readable.from((function * () { for (let i = 0; i < data.length; i += 65_000) yield data.subarray(i, i + 65_000) })())
    const result = await s3.upload({ Bucket, Key: 'big', Body: source }, { tags: [{ Key: 'a', Value: 'b' }] })
    assert.match(result.ETag!, /-3"$/)
    const get = await s3.getObject({ Bucket, Key: 'big' })
    assert.ok(data.equals(await buffer(get.Body!)))
    assert.equal((await s3.getObjectTagging({ Bucket, Key: 'big' })).TagSet![0].Value, 'b')
  })

  test('manual multipart', async () => {
    const params = { Bucket, Key: 'manual' }
    const { UploadId } = await s3.createMultipartUpload(params)
    const { ETag } = await s3.uploadPart({ ...params, UploadId: UploadId!, PartNumber: 1, Body: 'hello' })
    assert.equal((await s3.listParts({ ...params, UploadId: UploadId! })).Parts!.length, 1)
    await s3.completeMultipartUpload({ ...params, UploadId: UploadId!, MultipartUpload: { Parts: [{ PartNumber: 1, ETag }] } })
    assert.equal(await (await s3.getObject(params)).Body!.text(), 'hello')
    const other = await s3.createMultipartUpload(params)
    await s3.abortMultipartUpload({ ...params, UploadId: other.UploadId! })
    await assert.rejects(s3.listParts({ ...params, UploadId: other.UploadId! }), { name: 'NoSuchUpload' })
  })
})

describe('presigned', () => {
  test('GET and PUT', async () => {
    const params = { Bucket, Key: 'presigned é+ .txt' }
    const put = await fetch(await s3.presign('putObject', { ...params, Metadata: { a: 'b' } }), { method: 'PUT', body: 'hello' })
    assert.equal(put.status, 200, await put.text())
    const get = await fetch(await s3.presign('getObject', { ...params, ResponseContentType: 'text/x-test' }, { expiresIn: 60 }))
    assert.equal(await get.text(), 'hello')
    assert.equal(get.headers.get('content-type'), 'text/x-test')
    const expired = await fetch(await s3.presign('getObject', params, { signingDate: new Date(Date.now() - 3600_000), expiresIn: 1 }))
    assert.equal(expired.status, 403)
  })

  test('POST', async () => {
    const { url, fields } = await s3.createPresignedPost({
      Bucket,
      Key: 'post/${filename}', // eslint-disable-line no-template-curly-in-string
      Conditions: [['content-length-range', 0, 10]]
    })
    // The fetch() of Node.js 22.19 does not end the form with a CRLF, which rustfs requires
    const post = async (content: string): Promise<undici.Response> => {
      const form = new undici.FormData()
      for (const [k, v] of Object.entries(fields)) form.append(k, v)
      form.append('file', new Blob([content]), 'a.txt')
      return await undici.fetch(url, { method: 'POST', body: form })
    }
    const res = await post('hello')
    assert.ok(res.ok, await res.text())
    assert.equal(await (await s3.getObject({ Bucket, Key: 'post/a.txt' })).Body!.text(), 'hello')
    assert.ok(!(await post('x'.repeat(100))).ok)
  })
})

test('wrong credentials', async () => {
  const client = new S3Client({ endpoint: rustfs.endpoint, region: 'us-east-1', forcePathStyle: true, credentials: { ...rustfs.credentials, secretAccessKey: 'nope' } })
  await assert.rejects(client.listBuckets(), { name: 'SignatureDoesNotMatch' })
  await client.close()
})
