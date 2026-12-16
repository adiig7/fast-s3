// Compiles the endpoint decision diagram from the Smithy model to plain TypeScript.
import { pathToFileURL } from 'node:url'

type Expr = string | number | boolean | Expr[] | { ref: string } | { fn: string, argv: Expr[], assign?: string }
interface Bdd {
  conditions: Array<{ fn: string, argv: Expr[], assign?: string }>
  results: Array<{ type: 'error' | 'endpoint', error?: string, endpoint?: { url: string, properties: any } }>
  root: number
  nodeCount: number
  nodes: string
}

const FUNCTIONS: Record<string, string> = {
  parseURL: 'parseUrl',
  'aws.partition': 'partition',
  'aws.parseArn': 'parseArn',
  'aws.isVirtualHostableS3Bucket': 'isVirtualHostableBucket',
  isValidHostLabel: 'isValidHostLabel',
  substring: 'substring',
  uriEncode: 'uriEncode',
  split: 'split'
}

function attr (value: string, path: string): string {
  let out = value
  for (const part of path.split('.')) {
    const m = /^(\w*)(?:\[(-?\d+)\])?$/.exec(part)
    if (!m) throw new Error('bad path ' + path)
    if (m[1]) out += '?.' + m[1]
    if (m[2] !== undefined) out += `?.at(${m[2]})`
  }
  return out
}

function template (s: string): string {
  if (!s.includes('{')) return JSON.stringify(s)
  return '`' + s.replace(/[\\`$]/g, '\\$&').replace(/\{([^}]+)\}/g, (_, expr: string) => {
    const [ref, ...rest] = expr.split('#')
    return '${' + (rest.length ? attr(`c.${ref}`, rest.join('#')) : `c.${ref}`) + '}'
  }) + '`'
}

function compile (e: Expr): string {
  if (typeof e === 'string') return template(e)
  if (typeof e !== 'object') return String(e)
  if (Array.isArray(e)) return '[' + e.map(compile).join(', ') + ']'
  if ('ref' in e) return `c.${e.ref}`
  const a = e.argv
  switch (e.fn) {
    case 'isSet': return `${compile(a[0])} != null`
    case 'not': return `!(${compile(a[0])})`
    case 'booleanEquals': case 'stringEquals': return `${compile(a[0])} === ${compile(a[1])}`
    case 'coalesce': return '(' + a.map(compile).join(' ?? ') + ')'
    case 'ite': return `(${compile(a[0])} ? ${compile(a[1])} : ${compile(a[2])})`
    case 'getAttr': return attr(compile(a[0]), a[1] as string)
    default: {
      const fn = FUNCTIONS[e.fn]
      if (!fn) throw new Error('unhandled endpoint function ' + e.fn)
      return `${fn}(${a.map(compile).join(', ')})`
    }
  }
}

export async function generateEndpointRules (bdd: Bdd, root: URL): Promise<string> {
  const raw = Buffer.from(bdd.nodes, 'base64')
  if (raw.length !== bdd.nodeCount * 12) throw new Error('unexpected node encoding')
  const nodes: number[] = []
  for (let i = 0; i < raw.length; i += 4) nodes.push(raw.readInt32BE(i))

  const partitionsFile = new URL('node_modules/@aws-sdk/core/dist-es/submodules/client/util-endpoints/lib/aws/partitions.js', root)
  const { partitionsInfo } = await import(pathToFileURL(partitionsFile.pathname).href)
  const partitions = partitionsInfo.partitions.map((p: any) => ({
    regex: p.regionRegex,
    // Only the regions which are not matched by the regular expression matter
    regions: Object.keys(p.regions).filter((r) => !new RegExp(p.regionRegex).test(r)),
    name: p.outputs.name,
    dnsSuffix: p.outputs.dnsSuffix,
    dualStackDnsSuffix: p.outputs.dualStackDnsSuffix,
    supportsFIPS: p.outputs.supportsFIPS,
    supportsDualStack: p.outputs.supportsDualStack
  }))

  const conditions = bdd.conditions.map((c) => {
    const expr = compile(c)
    return `  (c) => ${c.assign ? `(c.${c.assign} = ${expr})` : expr}`
  })
  const results = bdd.results.map((r) => {
    if (r.type === 'error') return `  (c) => { throw new EndpointError(${template(r.error!)}) }`
    const { url, properties } = r.endpoint!
    const schemes = (properties.authSchemes ?? []).map((s: any) =>
      `{ name: ${template(s.name)}, signingName: ${template(s.signingName)}, signingRegion: ${s.signingRegionSet ? JSON.stringify(s.signingRegionSet.join(',')) : template(s.signingRegion)} }`)
    return `  (c) => ({ url: ${template(url)}, express: ${properties.backend === 'S3Express'}, authSchemes: [${schemes.join(', ')}] })`
  })
  const rows: string[] = []
  for (let i = 0; i < nodes.length; i += 24) rows.push('  ' + nodes.slice(i, i + 24).join(', '))

  return `/* eslint-disable */
import { EndpointError, isValidHostLabel, isVirtualHostableBucket, parseArn, parseUrl, partition, split, substring, uriEncode } from '../endpoint-functions.ts'
import type { RuleResult } from '../endpoint-functions.ts'

export const partitions = ${JSON.stringify(partitions, null, 2)}

type Context = Record<string, any>

export const conditions: Array<(c: Context) => unknown> = [
${conditions.join(',\n')}
]

export const results: Array<(c: Context) => RuleResult> = [
${results.join(',\n')}
]

export const root = ${bdd.root}

// Triples of [condition, node when true, node when false]
export const nodes = new Int32Array([
${rows.join(',\n')}
])
`
}
