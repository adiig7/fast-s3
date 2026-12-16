// node bench/index.ts [stub|rustfs] [filter]
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { Agent } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import * as aws from '@aws-sdk/client-s3'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { S3Client } from '../src/index.ts'
import { startRustFS } from '../scripts/rustfs.ts'

const target = process.argv[2] ?? 'stub'
const filter = process.argv[3] ?? ''
const only = process.env.CLIENT
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 50)
const DURATION = Number(process.env.DURATION ?? 3000)
const Bucket = 'bench'

let endpoint: string
let credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' }
let stop: () => unknown
if (target === 'rustfs') {
  const server = await startRustFS()
  ;({ endpoint, credentials } = server)
  stop = server.stop
} else {
  const child = fork(new URL('stub.ts', import.meta.url))
  const [port] = await once(child, 'message')
  endpoint = `http://127.0.0.1:${port}`
  stop = () => child.disconnect()
}

const fast = new S3Client({ endpoint, credentials, region: 'us-east-1', forcePathStyle: true })
const sdk = new aws.S3Client({
  endpoint,
  credentials,
  region: 'us-east-1',
  forcePathStyle: true,
  requestHandler: new NodeHttpHandler({ httpAgent: new Agent({ keepAlive: true, maxSockets: 128 }) })
})

const small = Buffer.alloc(1024, 'x')
const large = Buffer.alloc(1024 * 1024, 'x')
const huge = Buffer.alloc(64 * 1024 * 1024, 'x')
if (target === 'rustfs') {
  await fast.createBucket({ Bucket })
  await fast.putObject({ Bucket, Key: 'small', Body: small })
  await fast.putObject({ Bucket, Key: 'large', Body: large })
  for (let i = 0; i < 1000; i += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, j) => fast.putObject({ Bucket, Key: `list/object-${i + j}`, Body: small })))
  }
}

interface Case {
  name: string
  concurrency?: number
  fast: (i: number) => Promise<unknown>
  aws: (i: number) => Promise<unknown>
}
const cases: Case[] = [
  {
    name: 'headObject',
    fast: () => fast.headObject({ Bucket, Key: 'small' }),
    aws: () => sdk.send(new aws.HeadObjectCommand({ Bucket, Key: 'small' }))
  },
  {
    name: 'getObject 1 KB',
    fast: async () => await (await fast.getObject({ Bucket, Key: 'small' })).Body!.bytes(),
    aws: async () => await (await sdk.send(new aws.GetObjectCommand({ Bucket, Key: 'small' }))).Body!.transformToByteArray()
  },
  {
    name: 'putObject 1 KB',
    fast: (i) => fast.putObject({ Bucket, Key: `put-${i % 100}`, Body: small }),
    aws: (i) => sdk.send(new aws.PutObjectCommand({ Bucket, Key: `put-${i % 100}`, Body: small }))
  },
  {
    name: 'getObject 1 MB',
    concurrency: 16,
    fast: async () => await (await fast.getObject({ Bucket, Key: 'large' })).Body!.bytes(),
    aws: async () => await (await sdk.send(new aws.GetObjectCommand({ Bucket, Key: 'large' }))).Body!.transformToByteArray()
  },
  {
    name: 'putObject 1 MB',
    concurrency: 16,
    fast: (i) => fast.putObject({ Bucket, Key: `put-large-${i % 16}`, Body: large }),
    aws: (i) => sdk.send(new aws.PutObjectCommand({ Bucket, Key: `put-large-${i % 16}`, Body: large }))
  },
  {
    name: 'listObjectsV2, 1000 keys',
    concurrency: 8,
    fast: () => fast.listObjectsV2({ Bucket, Prefix: 'list/' }),
    aws: () => sdk.send(new aws.ListObjectsV2Command({ Bucket, Prefix: 'list/' }))
  },
  {
    name: 'presign getObject',
    concurrency: 1,
    fast: () => fast.presign('getObject', { Bucket, Key: 'small' }),
    aws: () => getSignedUrl(sdk as any, new aws.GetObjectCommand({ Bucket, Key: 'small' }) as any)
  }
]
if (target === 'rustfs') {
  cases.push({
    name: 'upload 64 MB',
    concurrency: 1,
    fast: () => fast.upload({ Bucket, Key: 'huge', Body: huge }),
    aws: () => new Upload({ client: sdk, params: { Bucket, Key: 'huge', Body: huge } }).done()
  })
}

async function measure (fn: (i: number) => Promise<unknown>, concurrency: number, duration: number): Promise<{ rate: number, cpu: number }> {
  let count = 0
  const start = performance.now()
  const cpu = process.cpuUsage()
  const end = start + duration
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < end) await fn(count++)
  }))
  const { user, system } = process.cpuUsage(cpu)
  return { rate: count / (performance.now() - start) * 1000, cpu: (user + system) / count }
}

const rows: any[] = []
for (const c of cases) {
  if (!c.name.includes(filter)) continue
  const row: any = { operation: c.name }
  const results: Record<string, { rate: number, cpu: number }> = {}
  for (const client of ['aws', 'fast'] as const) {
    if (only && only !== client) continue
    await measure(c[client], c.concurrency ?? CONCURRENCY, DURATION / 3)
    // Best of three, to reduce the noise
    for (let i = 0; i < 3; i++) {
      const r = await measure(c[client], c.concurrency ?? CONCURRENCY, DURATION / 3)
      if (results[client] === undefined || r.rate > results[client].rate) results[client] = r
      await sleep(50)
    }
    row[`${client} ops/s`] = Math.round(results[client].rate)
    row[`${client} CPU µs/op`] = Math.round(results[client].cpu * 10) / 10
  }
  if (!only) {
    row.speedup = (results.fast.rate / results.aws.rate).toFixed(2) + 'x'
    row['less CPU'] = (results.aws.cpu / results.fast.cpu).toFixed(2) + 'x'
  }
  rows.push(row)
}
console.log(`Node.js ${process.version}, ${target}, concurrency ${CONCURRENCY}`)
console.table(rows)
await fast.destroy()
sdk.destroy()
await stop()
