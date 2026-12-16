import type { XmlReader } from './xml.ts'

// Plain numeric constants instead of enums, which type stripping does not support.
export const PATH_ROOT = 0
export const PATH_BUCKET = 1
export const PATH_KEY = 2
export const PATH_WRITE_GET_OBJECT_RESPONSE = 3

export const BODY_NONE = 0
export const BODY_XML = 1
export const BODY_STRING = 2
export const BODY_BLOB = 3

export const OUT_NONE = 0
export const OUT_XML = 1
export const OUT_STREAM = 2
export const OUT_STRING = 3
export const OUT_EVENTS = 4

export const CHECKSUM_NONE = 0
export const CHECKSUM_SUPPORTED = 1
export const CHECKSUM_REQUIRED = 2

/** Everything the client needs to know about an operation, precomputed by the code generator. */
export interface Operation<I, O> {
  name: string
  method: string
  path: number
  /** Bitmask of the static endpoint parameters */
  endpoint: number
  /** Query string with a leading `&`, sorted as required by SigV4 */
  staticQuery: string
  query: ((input: I) => string) | null
  /** Appends `name, value` pairs to the list of headers */
  headers: ((input: I, headers: string[]) => void) | null
  bodyKind: number
  body: ((input: I) => any) | null
  checksum: number
  validateResponse: boolean
  outKind: number
  outMember: string
  readHeaders: ((headers: Record<string, string>, output: any) => void) | null
  readBody: ((reader: XmlReader, output: any) => void) | null
  emptyIsError: boolean
  /** Type-level only, it is never set */
  readonly __output?: O
}

export type AnyOperation = Operation<any, any>
