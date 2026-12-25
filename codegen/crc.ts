// Builds the WebAssembly module used for CRC64NVME, which Node.js does not provide,
// and for CRC32C on the versions of Node.js without zlib.crc32c().
// Both use slicing-by-16. The lookup tables are filled by src/checksums.ts on first use.
// Blocks of 2 * LANE bytes are read as two independent lanes, combined at the end of the block,
// so that the lookups of a lane do not wait for the ones of the other.
import { writeFileSync } from 'node:fs'
import wabtInit from 'wabt'

const TABLES_64 = 0
const TABLES_32 = 32768
// Tables to move a CRC forward by LANE zero bytes, after the data at 65536
const SHIFT_64 = 131072
const SHIFT_32 = 147456
const LANE = 1024

function tree (type: 'i32' | 'i64', terms: string[]): string {
  if (terms.length === 1) return terms[0]
  const half = terms.length >> 1
  return `(${type}.xor ${tree(type, terms.slice(0, half))} ${tree(type, terms.slice(half))})`
}

function lookups (type: 'i32' | 'i64', lo = '$lo', hi = '$hi'): string {
  const size = type === 'i64' ? 8 : 4
  const base = type === 'i64' ? TABLES_64 : TABLES_32
  const terms: string[] = []
  for (let i = 0; i < 16; i++) {
    const word = i < 8 ? lo : hi
    const shift = (i % 8) * 8
    const byte = `(i32.wrap_i64 (i64.and (i64.shr_u (local.get ${word}) (i64.const ${shift})) (i64.const 255)))`
    terms.push(`(${type}.load offset=${base + (15 - i) * 256 * size} (i32.mul ${byte} (i32.const ${size})))`)
  }
  // Only the first `size` bytes depend on the CRC: the lookups of the others do not wait for it
  return `(${type}.xor ${tree(type, terms.slice(size))} ${tree(type, terms.slice(0, size))})`
}

function shift (type: 'i32' | 'i64'): string {
  const size = type === 'i64' ? 8 : 4
  const base = type === 'i64' ? SHIFT_64 : SHIFT_32
  const terms: string[] = []
  for (let i = 0; i < size; i++) {
    const byte = `(i32.wrap_i64 (i64.and (i64.shr_u (local.get $lo) (i64.const ${i * 8})) (i64.const 255)))`
    terms.push(`(${type}.load offset=${base + i * 256 * size} (i32.mul ${byte} (i32.const ${size})))`)
  }
  return tree(type, terms)
}

function crc (name: string, type: 'i32' | 'i64'): string {
  const size = type === 'i64' ? 8 : 4
  const base = type === 'i64' ? TABLES_64 : TABLES_32
  const wide = type === 'i64' ? '(local.get $crc)' : '(i64.extend_i32_u (local.get $crc))'
  const low = type === 'i64' ? '(i32.wrap_i64 (local.get $crc))' : '(local.get $crc)'
  const wide2 = type === 'i64' ? '(local.get $crc2)' : '(i64.extend_i32_u (local.get $crc2))'
  return `(func (export "${name}") (param $crc ${type}) (param $p i32) (param $len i32) (result ${type})
    (local $end i32) (local $lo i64) (local $hi i64)
    (local $stop i32) (local $crc2 ${type}) (local $lo2 i64) (local $hi2 i64)
    (local.set $end (i32.add (local.get $p) (i32.and (local.get $len) (i32.const ${-2 * LANE}))))
    (block $done (loop $outer
      (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
      (local.set $crc2 (${type}.const 0))
      (local.set $stop (i32.add (local.get $p) (i32.const ${LANE})))
      (loop $lanes
        (local.set $lo (i64.xor (i64.load (local.get $p)) ${wide}))
        (local.set $hi (i64.load offset=8 (local.get $p)))
        (local.set $lo2 (i64.xor (i64.load offset=${LANE} (local.get $p)) ${wide2}))
        (local.set $hi2 (i64.load offset=${LANE + 8} (local.get $p)))
        (local.set $crc ${lookups(type)})
        (local.set $crc2 ${lookups(type, '$lo2', '$hi2')})
        (local.set $p (i32.add (local.get $p) (i32.const 16)))
        (br_if $lanes (i32.lt_u (local.get $p) (local.get $stop))))
      (local.set $lo ${wide})
      (local.set $crc (${type}.xor ${shift(type)} (local.get $crc2)))
      (local.set $p (i32.add (local.get $p) (i32.const ${LANE})))
      (br $outer)))
    (local.set $len (i32.and (local.get $len) (i32.const ${2 * LANE - 1})))
    (local.set $end (i32.add (local.get $p) (i32.and (local.get $len) (i32.const -16))))
    (block $done (loop $loop
      (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
      (local.set $lo (i64.xor (i64.load (local.get $p)) ${wide}))
      (local.set $hi (i64.load offset=8 (local.get $p)))
      (local.set $crc ${lookups(type)})
      (local.set $p (i32.add (local.get $p) (i32.const 16)))
      (br $loop)))
    (local.set $end (i32.add (local.get $p) (i32.and (local.get $len) (i32.const 15))))
    (block $done (loop $loop
      (br_if $done (i32.ge_u (local.get $p) (local.get $end)))
      (local.set $crc (${type}.xor
        (${type}.load offset=${base} (i32.mul (i32.and (i32.xor ${low} (i32.load8_u (local.get $p))) (i32.const 255)) (i32.const ${size})))
        (${type}.shr_u (local.get $crc) (${type}.const 8))))
      (local.set $p (i32.add (local.get $p) (i32.const 1)))
      (br $loop)))
    (local.get $crc))`
}

const wabt = await wabtInit()
const wat = `(module (memory (export "memory") 3) ${crc('crc32c', 'i32')} ${crc('crc64', 'i64')})`
const { buffer } = wabt.parseWat('crc.wat', wat).toBinary({})
writeFileSync(new URL('../src/generated/crc-wasm.ts', import.meta.url),
  `// Generated by codegen/crc.ts. DO NOT EDIT.\nexport const wasm = '${Buffer.from(buffer).toString('base64')}'\n`)
console.log(`src/generated/crc-wasm.ts: ${buffer.length} bytes of wasm`)
