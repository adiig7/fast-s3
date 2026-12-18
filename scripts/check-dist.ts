// Verifies the package as it would be published: installs the tarball and uses it from JavaScript and TypeScript.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRustFS } from './rustfs.ts'

const root = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(tmpdir(), 'fast-s3-dist-'))
const rustfs = await startRustFS()
try {
  const [{ filename, files, size }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--silent', '--pack-destination', dir], { cwd: root, encoding: 'utf8' }).replace(/^[^[]*/, ''))
  const target = join(dir, 'node_modules', '@platformatic', 'fast-s3')
  mkdirSync(target, { recursive: true })
  execFileSync('tar', ['-xzf', join(dir, filename), '-C', target, '--strip-components=1'])
  for (const name of ['undici', '@aws-sdk', '@smithy', '@types']) symlinkSync(join(root, 'node_modules', name), join(dir, 'node_modules', name))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  writeFileSync(join(dir, 'main.ts'), `
import { NoSuchKey, S3Client } from '@platformatic/fast-s3'
import type { GetObjectOutput } from '@platformatic/fast-s3'
const s3 = new S3Client({ endpoint: process.env.ENDPOINT!, region: 'us-east-1', forcePathStyle: true, credentials: JSON.parse(process.env.CREDENTIALS!) })
await s3.createBucket({ Bucket: 'dist' })
await s3.upload({ Bucket: 'dist', Key: 'a', Body: 'hello', ChecksumAlgorithm: 'CRC64NVME' })
const output: GetObjectOutput = await s3.getObject({ Bucket: 'dist', Key: 'a' })
if (await output.Body!.text() !== 'hello') throw new Error('wrong content')
await s3.getObject({ Bucket: 'dist', Key: 'b' }).then(() => { throw new Error('missing error') }, (err) => { if (!(err instanceof NoSuchKey)) throw err })
// @ts-expect-error Key is required
await s3.getObject({ Bucket: 'dist' }).catch(() => {})
await s3.close()
`)
  const tsc = ['--ignoreConfig', '--strict', '--module', 'nodenext', '--target', 'es2024', '--types', 'node', 'main.ts']
  execFileSync(join(root, 'node_modules', '.bin', 'tsc'), tsc, { cwd: dir, stdio: 'inherit' })
  execFileSync(process.execPath, ['main.js'], { cwd: dir, stdio: 'inherit', env: { ...process.env, ENDPOINT: rustfs.endpoint, CREDENTIALS: JSON.stringify(rustfs.credentials) } })
  console.log(`The package works: ${files.length} files, ${Math.round(size / 1024)} KB compressed`)
} finally {
  await rustfs.stop()
  rmSync(dir, { recursive: true, force: true })
}
