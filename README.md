# fast-s3

A fast Amazon S3 client for Node.js, built on [`undici`](https://undici.nodejs.org).

It supports all the 115 operations of `@aws-sdk/client-s3`, with the same parameters and the same results, plus
multipart uploads, presigned URLs and POST policies, paginators and waiters.

## Install

It requires Node.js 22.19 or later, and it is only available as an ES module.

It is a private package of the `@platformatic` organization on npm, so `npm` must be logged in with an account that
has access to it:

```sh
npm install @platformatic/fast-s3
```

## Usage

```ts
import { S3Client } from '@platformatic/fast-s3'

const s3 = new S3Client({ region: 'eu-west-1' })

await s3.putObject({ Bucket: 'my-bucket', Key: 'hello.txt', Body: 'Hello!' })

const { Body, ContentType } = await s3.getObject({ Bucket: 'my-bucket', Key: 'hello.txt' })
console.log(await Body.text())
```

`Body` is a Node.js `Readable` with the `bytes()`, `text()`, `json()`, `blob()` and `arrayBuffer()` shortcuts.
Always consume it or call `Body.destroy()`, otherwise its connection can't be reused.

## Performance

Compared with `@aws-sdk/client-s3` 3.1191.0 on Node.js 24.18.0 and an Apple Silicon laptop, over plain HTTP.

The first table uses a fake server that does nothing, to measure the clients (`npm run bench`):

| Operation | AWS SDK | fast-s3 | Speedup |
| --- | ---: | ---: | ---: |
| `headObject` | 8,422 op/s | 65,712 op/s | 7.8x |
| `getObject`, 1 KB | 8,067 op/s | 54,522 op/s | 6.8x |
| `putObject`, 1 KB | 7,716 op/s | 61,434 op/s | 8.0x |
| `getObject`, 1 MB | 2,445 op/s | 5,351 op/s | 2.2x |
| `putObject`, 1 MB | 1,531 op/s | 1,947 op/s | 1.3x |
| `listObjectsV2`, 1000 keys | 179 op/s | 1,184 op/s | 6.6x |
| Presigned URL | 11,548 op/s | 359,205 op/s | 31x |

With a real server, rustfs (`npm run bench:rustfs`), reads of small objects are 6-8x faster. Writes and lists have the
same throughput with both clients, because the server is the bottleneck: what changes is the CPU time used by the client.

| Operation | Speedup | Less client CPU |
| --- | ---: | ---: |
| `headObject` | 7.7x | 8.7x |
| `getObject`, 1 KB | 6.3x | 5.9x |
| `putObject`, 1 KB | 1.0x | 4.9x |
| `getObject`, 1 MB | 1.9x | 1.7x |
| `listObjectsV2`, 1000 keys | 1.0x | 5.1x |
| `upload`, 64 MB | 1.05x | 1.3x |

Over a real network the latency of the service dominates, so expect lower CPU usage rather than faster responses.

## Coming from the AWS SDK

There are no commands and no middleware: each operation is a method, with the second argument for the request options.

| AWS SDK | fast-s3 |
| --- | --- |
| `client.send(new GetObjectCommand(input), { abortSignal })` | `s3.getObject(input, { signal })` |
| `Body.transformToString()` | `Body.text()` |
| `Body.transformToByteArray()` | `Body.bytes()` |
| `paginateListObjectsV2({ client, pageSize }, input)` | `s3.paginateListObjectsV2(input, { pageSize })` |
| `waitUntilObjectExists({ client, maxWaitTime }, input)` | `s3.waitUntilObjectExists(input, { maxWaitTime })` |
| `new Upload({ client, params, partSize }).done()` | `s3.upload(params, { partSize })` |
| `upload.on('httpUploadProgress', fn)` | `s3.upload(params, { onProgress: fn })` |
| `getSignedUrl(client, new GetObjectCommand(input), { expiresIn })` | `s3.presign('getObject', input, { expiresIn })` |
| `createPresignedPost(client, input)` | `s3.createPresignedPost(input)` |
| `client.middlewareStack` | the `onRequest` and `onResponse` options |
| `requestHandler` | the `dispatcher` option, any undici dispatcher |
| `client.destroy()` | `await s3.close()` or `await s3.destroy()` |

The environment variables, the shared config files and the default credentials chain work as in the AWS SDK.
Providers from `@aws-sdk/credential-providers` can be passed as `credentials`.

### Differences

- `Expect: 100-continue` is not sent, as undici does not support it: the body of a rejected upload can be sent anyway.
- The payload is hashed with SHA-256 only over plain HTTP, and for the configuration documents. Over TLS the content of
  the objects is protected by TLS and by its checksum. Use `payloadSigning: 'always'` if a bucket policy requires it.
- The `XXHASH*` checksums need an implementation in the `checksumAlgorithms` option, all the others are built in.
- The checksum of a range is not verified, unless it is a whole part requested with `PartNumber`.
- Requests with a stream as the body are not retried. Use a `Buffer`, a `Blob` or `upload()`.
- SigV4a, required by the Multi-Region Access Points, is built in: there is no CRT to install.

## Options

The most common ones, all optional. The others are documented in [`src/types.ts`](src/types.ts).

| Option | Description |
| --- | --- |
| `region` | Read from the environment or from the config files if missing |
| `credentials` | An object, a function returning a promise, or `false` for anonymous requests |
| `endpoint` | URL of an S3-compatible service |
| `forcePathStyle` | Put the bucket in the path rather than in the host name |
| `maxAttempts` | Including the first one. Default: 3 |
| `retryMode` | `'standard'` (default) or `'adaptive'` |
| `connections` | Maximum number of connections per host. Default: 128 |
| `connectTimeout`, `headersTimeout`, `bodyTimeout` | In milliseconds |
| `dispatcher` | A custom undici dispatcher, which you have to close yourself |
| `followRegionRedirects` | Find the region of the buckets automatically |

## Uploads

```ts
import { createReadStream } from 'node:fs'

await s3.upload(
  { Bucket: 'my-bucket', Key: 'backup.tar', Body: createReadStream('backup.tar') },
  { partSize: 16 * 1024 * 1024, queueSize: 8, signal, onProgress: ({ loaded, total }) => console.log(loaded, total) }
)
```

Content smaller than a part is sent with a single request. At most `partSize * queueSize` bytes are sent at the same time.

## Errors

```ts
import { NoSuchKey, S3ServiceError } from '@platformatic/fast-s3'

try {
  await s3.getObject({ Bucket: 'my-bucket', Key: 'missing' })
} catch (err) {
  if (err instanceof NoSuchKey) { /* ... */ }
  if (err instanceof S3ServiceError) console.log(err.name, err.$metadata.httpStatusCode, err.$metadata.requestId)
}
```

## S3-compatible services

```ts
const s3 = new S3Client({ endpoint: 'http://localhost:9000', forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } })
```

If the service does not support the default checksums, set `requestChecksumCalculation` and
`responseChecksumValidation` to `'WHEN_REQUIRED'`.
## Development

The sources run directly with the type stripping of Node.js, only the release is compiled.

```sh
npm test               # downloads and starts rustfs, or set S3_ENDPOINT, S3_ACCESS_KEY and S3_SECRET_KEY
npm run typecheck
npm run rustfs         # keeps a server running on port 9000
npm run bench
npm run build
npm run test:dist      # verifies the package that would be published
npm run codegen        # regenerates src/generated from codegen/s3.json, the official model of S3
```

`test/parity.test.ts` sends every operation with both this client and the AWS SDK, and compares the requests and the results.

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
