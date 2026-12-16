// Generates inputs and responses for every operation from the Smithy model.
import { readFileSync } from 'node:fs'

const NS = 'com.amazonaws.s3#'
const model = JSON.parse(readFileSync(new URL('../../codegen/s3.json', import.meta.url), 'utf8'))
export const shapes: Record<string, any> = model.shapes
export const service = shapes[NS + 'AmazonS3']
export const operationNames: string[] = service.operations.map((o: any) => o.target.slice(NS.length)).sort()

const trait = (m: any, name: string): any => m.traits?.['smithy.api#' + name]
const shape = (m: any): any => shapes[m.target] ?? { type: m.target.slice(11).toLowerCase() }
const DATE = new Date('2026-12-16T10:20:30.000Z')
const DATE_MS = new Date('2026-12-16T10:20:30.123Z')

export const inputShape = (op: string): any => shapes[shapes[NS + op].input.target]
export const outputShape = (op: string): any => shapes[shapes[NS + op].output.target] ?? { members: {} }

function value (name: string, m: any, text: string, requiredOnly: boolean, depth = 0): any {
  const s = shape(m)
  if (m.target === NS + 'Expires') return DATE
  if (/SSECustomerKey$/.test(m.target)) return 'k'.repeat(32)
  switch (s.type) {
    case 'string': return text.replace('$', name)
    case 'enum': return Object.values<any>(s.members)[0].traits['smithy.api#enumValue']
    case 'boolean': return true
    case 'integer': case 'long': return 42
    case 'timestamp': return trait(m, 'httpHeader') || trait(m, 'httpQuery') ? DATE : DATE_MS
    case 'list': return [value(name + '1', s.member, text, requiredOnly, depth + 1), value(name + '2', s.member, text, requiredOnly, depth + 1)]
    case 'map': return { Some: 'value', 'other-key': 'another value' }
    case 'blob': return Buffer.from('the content')
    case 'union': {
      // Alternate between the members
      const entries = Object.entries<any>(s.members)
      const [mn, mm] = entries[(depth + name.length) % entries.length]
      return { [mn]: value(mn, mm, text, requiredOnly, depth + 1) }
    }
    case 'structure': {
      const out: any = {}
      for (const [mn, mm] of Object.entries<any>(s.members)) {
        if (requiredOnly && trait(mm, 'required') === undefined) continue
        out[mn] = value(mn, mm, text, requiredOnly, depth + 1)
      }
      return out
    }
    default: throw new Error('unhandled type ' + s.type)
  }
}

export function makeInput (op: string, requiredOnly: boolean): any {
  const out: any = {}
  for (const [mn, m] of Object.entries<any>(inputShape(op).members)) {
    if (requiredOnly && trait(m, 'required') === undefined) continue
    // Tested separately
    if (/^Checksum(CRC|SHA|MD5|XX)/.test(mn) || mn === 'ContentMD5' || /KeyMD5$/.test(mn)) continue
    if (mn === 'Bucket') out[mn] = 'my-bucket'
    else if (mn === 'RequestRoute') out[mn] = 'route'
    else if (mn === 'ContentLength') out[mn] = 'the content'.length
    else if (trait(m, 'httpLabel') !== undefined) out[mn] = "some/folder/a b+c&d=é!'()*~"
    else if (trait(m, 'httpHeader') !== undefined) out[mn] = value(mn, m, 'header  $', requiredOnly)
    else if (trait(m, 'httpQuery') !== undefined) out[mn] = value(mn, m, "q$ +&=/é!'()*", requiredOnly)
    else if (trait(m, 'httpPayload') !== undefined && shape(m).type === 'string') out[mn] = '{"some":"policy"}'
    else out[mn] = value(mn, m, '$ <&> "é"', requiredOnly)
  }
  return out
}

const esc = (s: unknown): string => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function scalar (m: any, v: any): string {
  return v instanceof Date ? v.toISOString() : esc(v)
}

function toXml (tag: string, m: any, v: any, attrs = ''): string {
  const s = shape(m)
  if (s.type === 'structure' || s.type === 'union') {
    let body = ''
    for (const [mn, mm] of Object.entries<any>(s.members)) {
      if (v[mn] === undefined) continue
      const name = trait(mm, 'xmlName') ?? mn
      if (trait(mm, 'xmlAttribute') !== undefined) {
        attrs += ` xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ${name}="${v[mn]}"`
        continue
      }
      const t = shape(mm)
      if (t.type === 'list') {
        const flat = trait(mm, 'xmlFlattened') !== undefined
        const items = v[mn].map((e: any) => toXml(flat ? name : trait(t.member, 'xmlName') ?? 'member', t.member, e)).join('')
        body += flat ? items : `<${name}>${items}</${name}>`
      } else {
        body += toXml(name, mm, v[mn])
      }
    }
    return `<${tag}${attrs}>${body}</${tag}>`
  }
  return `<${tag}${attrs}>${scalar(m, v)}</${tag}>`
}

export interface GeneratedResponse {
  headers: Record<string, string>
  body: string
}

/** A response with all the headers and all the elements defined by the model. */
export function makeResponse (op: string): GeneratedResponse {
  const output = outputShape(op)
  const headers: Record<string, string> = {}
  const XMLNS = ' xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'
  let body = ''
  const rest: Record<string, any> = {}
  for (const [mn, m] of Object.entries<any>(output.members)) {
    const header = trait(m, 'httpHeader')
    if (header) {
      if (/^x-amz-checksum-(?!type)/.test(header) || header === 'Content-Length') continue
      const v = value(mn, m, 'header $', false)
      headers[header.toLowerCase()] = v instanceof Date
        ? (trait(shape(m), 'timestampFormat') === 'date-time' ? v.toISOString() : v.toUTCString())
        : String(v)
    } else if (trait(m, 'httpPrefixHeaders') !== undefined) {
      headers['x-amz-meta-some'] = 'value'
    } else if (trait(m, 'httpPayload') !== undefined) {
      const t = shape(m)
      if (t.type === 'blob') body = 'the content'
      else if (t.type === 'string') body = '{"some":"policy"}'
      else if (trait(t, 'streaming') === undefined) body = toXml(trait(m, 'xmlName') ?? m.target.slice(NS.length), m, value(mn, m, '$ <&>é', false), XMLNS)
    } else {
      rest[mn] = m
    }
  }
  if (op === 'GetBucketLocation') {
    body = `<LocationConstraint${XMLNS}>eu-west-1</LocationConstraint>`
  } else if (Object.keys(rest).length > 0) {
    const id = NS + op + 'SyntheticOutput'
    shapes[id] = { type: 'structure', members: rest }
    const m = { target: id }
    body = '<?xml version="1.0" encoding="UTF-8"?>\n' + toXml(trait(output, 'xmlName') ?? op + 'Result', m, value('', m, '$ <&>é', false), XMLNS)
    delete shapes[id]
  }
  return { headers, body }
}
