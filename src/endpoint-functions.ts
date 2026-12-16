// Runtime support for the generated endpoint rules.
// See https://smithy.io/2.0/additional-specs/rules-engine/standard-library.html
import { isIPv4 } from 'node:net'
import { partitions } from './generated/endpoint-rules.ts'
import { encode } from './serde.ts'

export class EndpointError extends Error {
  override name = 'EndpointError'
}

export interface AuthScheme {
  name: string
  signingName: string
  signingRegion: string
}

export interface RuleResult {
  url: string
  express: boolean
  authSchemes: AuthScheme[]
}

export type Partition = (typeof partitions)[number]

export function partition (region: string): Partition {
  return partitions.find((p) => (p.regions as string[]).includes(region)) ??
    partitions.find((p) => new RegExp(p.regex).test(region)) ??
    partitions[0]
}

export function substring (value: string | undefined, start: number, stop: number, reverse: boolean): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (value == null || start >= stop || value.length < stop || /[^\u0000-\u007f]/.test(value)) return undefined
  return reverse ? value.slice(value.length - stop, value.length - start) : value.slice(start, stop)
}

export function split (value: string, delimiter: string, limit: number): string[] {
  const parts = value.split(delimiter)
  return limit === 0 || parts.length <= limit ? parts : [...parts.slice(0, limit - 1), parts.slice(limit - 1).join(delimiter)]
}

export const uriEncode = encode

const HOST_LABEL = /^(?!-)[a-zA-Z0-9-]{1,63}(?<!-)$/

export function isValidHostLabel (value: string | undefined, allowSubDomains: boolean): boolean {
  if (value == null) return false
  return allowSubDomains ? value.split('.').every((l) => HOST_LABEL.test(l)) : HOST_LABEL.test(value)
}

export function isVirtualHostableBucket (value: string | undefined, allowSubDomains: boolean): boolean {
  if (value == null) return false
  if (allowSubDomains) return value.split('.').every((l) => isVirtualHostableBucket(l, false))
  return value.length >= 3 && HOST_LABEL.test(value) && value === value.toLowerCase()
}

export interface Arn {
  partition: string
  service: string
  region: string
  accountId: string
  resourceId: string[]
}

export function parseArn (value: string): Arn | undefined {
  const [arn, partition, service, region, accountId, ...resource] = value.split(':')
  if (arn !== 'arn' || !partition || !service || resource.join(':') === '') return undefined
  return { partition, service, region, accountId, resourceId: resource.flatMap((r) => r.split('/')) }
}

export interface ParsedUrl {
  scheme: string
  authority: string
  path: string
  normalizedPath: string
  isIp: boolean
}

export function parseUrl (value: string): ParsedUrl | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search !== '') return undefined
  return {
    scheme: url.protocol.slice(0, -1),
    // The default ports never end up in the `host` header, so they are omitted here too
    authority: url.host,
    path: url.pathname === '/' ? '' : url.pathname.replace(/\/$/, ''),
    normalizedPath: url.pathname.endsWith('/') ? url.pathname : url.pathname + '/',
    isIp: url.hostname.startsWith('[') || isIPv4(url.hostname)
  }
}
