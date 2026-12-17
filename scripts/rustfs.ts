// Downloads and starts rustfs, used by the tests and by the benchmarks.
// Run it directly to keep a server running: node scripts/rustfs.ts
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const VERSION = '1.0.7'
const CACHE = join(import.meta.dirname, '..', '.rustfs')
export const ACCESS_KEY = 'rustfsadmin'
export const SECRET_KEY = 'rustfssecret'

const ASSETS: Record<string, string> = {
  'darwin-arm64': 'macos-aarch64',
  'linux-x64': 'linux-x86_64-gnu',
  'linux-arm64': 'linux-aarch64-gnu'
}

async function download (): Promise<string> {
  if (process.env.RUSTFS_BINARY) return process.env.RUSTFS_BINARY
  const binary = join(CACHE, 'bin', 'rustfs')
  if (existsSync(binary)) return binary
  const platform = ASSETS[`${process.platform}-${process.arch}`]
  if (platform === undefined) throw new Error('There is no rustfs binary for this platform: start it yourself and set S3_ENDPOINT')

  const base = `https://github.com/rustfs/rustfs/releases/download/${VERSION}`
  const name = `rustfs-${platform}-v${VERSION}.zip`
  console.error(`Downloading ${name}`)
  const get = async (file: string): Promise<Buffer> => {
    const res = await fetch(`${base}/${file}`)
    if (!res.ok) throw new Error(`Could not download ${file}: ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  }
  const [sums, archive] = await Promise.all([get('SHA256SUMS'), get(name)])
  const expected = sums.toString().split('\n').find((l) => l.endsWith(name))?.split(/\s+/)[0]
  const received = createHash('sha256').update(archive).digest('hex')
  if (received !== expected) throw new Error(`Wrong checksum for ${name}: ${received}`)
  mkdirSync(join(CACHE, 'bin'), { recursive: true })
  writeFileSync(join(CACHE, name), archive)
  execFileSync('unzip', ['-o', '-q', join(CACHE, name), '-d', join(CACHE, 'bin')])
  return binary
}

async function freePort (): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  await new Promise((resolve) => server.close(resolve))
  return port
}

export interface RustFS {
  endpoint: string
  credentials: { accessKeyId: string, secretAccessKey: string }
  stop: () => Promise<void>
}

/** Starts a server on a random port, or uses the one in S3_ENDPOINT. */
export async function startRustFS (port?: number): Promise<RustFS> {
  if (process.env.S3_ENDPOINT) {
    return {
      endpoint: process.env.S3_ENDPOINT,
      credentials: {
        accessKeyId: process.env.S3_ACCESS_KEY ?? ACCESS_KEY,
        secretAccessKey: process.env.S3_SECRET_KEY ?? SECRET_KEY
      },
      stop: async () => {}
    }
  }
  const binary = await download()
  port ??= await freePort()
  const data = mkdtempSync(join(tmpdir(), 'fast-s3-rustfs-'))
  const logFile = join(data, 'rustfs.log')
  const log = openSync(logFile, 'a')
  mkdirSync(join(data, 'volume'))
  const child = spawn(binary, ['server', '--address', `127.0.0.1:${port}`, join(data, 'volume')], {
    env: {
      ...process.env,
      RUSTFS_ACCESS_KEY: ACCESS_KEY,
      RUSTFS_SECRET_KEY: SECRET_KEY,
      RUSTFS_CONSOLE_ENABLE: 'false',
      RUST_LOG: 'error'
    },
    stdio: ['ignore', log, log]
  })
  const exited = new Promise<void>((resolve) => child.once('exit', () => { resolve() }))
  const kill = (): void => { child.kill('SIGKILL') }
  process.once('exit', kill)

  const endpoint = `http://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 300) {
      kill()
      throw new Error(`rustfs did not start:\n${readFileSync(logFile, 'utf8')}`)
    }
    // Any HTTP response below 500 means that the API is ready
    const ready = await fetch(endpoint).then((res) => res.status < 500, () => false)
    if (ready) break
    await sleep(100)
  }

  return {
    endpoint,
    credentials: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY },
    stop: async () => {
      process.off('exit', kill)
      child.kill('SIGTERM')
      const timer = setTimeout(kill, 5000)
      await exited
      clearTimeout(timer)
      rmSync(data, { recursive: true, force: true })
    }
  }
}

// import.meta.main is not available in Node.js 22
if (process.argv[1] === import.meta.filename) {
  const server = await startRustFS(Number(process.env.PORT ?? 9000))
  console.log(`rustfs is listening on ${server.endpoint} (${ACCESS_KEY} / ${SECRET_KEY})`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void server.stop().then(() => process.exit()) })
}
