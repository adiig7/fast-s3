import type { BaseClient } from './base-client.ts'
import { buildPath, buildQuery, routeHost, validateInput } from './base-client.ts'
import { PutObject } from './generated/operations.ts'
import type { AnyOperation } from './operation.ts'
import { encode } from './serde.ts'
import { amzDate, ALGORITHM, SignerV4a, UNSIGNED_PAYLOAD } from './signer.ts'

export interface PresignOptions {
  /** Validity of the URL in seconds, up to 7 days. Default: 900. */
  expiresIn?: number | undefined
  /** Default: now. */
  signingDate?: Date | undefined
  /** Headers to sign and send as such, instead of moving them to the query string. */
  unhoistableHeaders?: Iterable<string> | undefined
  /** Headers to move to the query string, in addition to the `x-amz-*` ones. */
  hoistableHeaders?: Iterable<string> | undefined
  /** Headers to leave out of the signature. */
  unsignableHeaders?: Iterable<string> | undefined
  /** Headers to include in the signature that are excluded by default, such as `content-type`. */
  signableHeaders?: Iterable<string> | undefined
}

const MAX_EXPIRATION = 7 * 24 * 60 * 60

export async function presign (client: BaseClient, op: AnyOperation, input: any, options: PresignOptions = {}): Promise<string> {
  const { expiresIn = 900 } = options
  if (!(expiresIn > 0) || expiresIn > MAX_EXPIRATION) throw new TypeError('expiresIn must be between 1 second and 7 days')
  validateInput(op, input)
  const endpoint = client.endpoint(op, input)
  const credentials = await client.credentialsFor(endpoint, input)
  if (credentials === null) throw new TypeError('Presigning requires credentials')

  const unhoistable = new Set(options.unhoistableHeaders)
  const hoistable = new Set(options.hoistableHeaders)
  const unsignable = new Set(options.unsignableHeaders)
  const signable = new Set(options.signableHeaders)

  const prefix = routeHost(op, input)
  const all: string[] = []
  if (op.headers !== null) op.headers(input, all)
  if (op.validateResponse && input.ChecksumMode == null && client.config.responseChecksumValidation === 'WHEN_SUPPORTED') {
    all.push('x-amz-checksum-mode', 'ENABLED')
  }
  if (input.ContentLength != null) all.push('content-length', '' + input.ContentLength)
  if (endpoint.session) all.push('x-amz-s3session-token', credentials.sessionToken!)

  const query = buildQuery(op, input)
  const params = query === '' ? [] : [query]
  const headers = ['host', prefix + endpoint.host]
  for (let i = 0; i < all.length; i += 2) {
    const name = all[i]
    const value = all[i + 1]
    const hoist = hoistable.has(name) ||
      (name.startsWith('x-amz-') && !unhoistable.has(name) && !name.startsWith('x-amz-server-side-encryption'))
    if (hoist) {
      params.push((name === 'x-amz-s3session-token' ? 'X-Amz-S3session-Token' : name) + '=' + encode(value))
    } else if (signable.has(name) || (!unsignable.has(name) && name !== 'content-type' && name !== 'cache-control')) {
      headers.push(name, value)
    }
  }

  const path = buildPath(op, endpoint, input)
  const signed = endpoint.signer.presign({
    method: op.method,
    path,
    query: params.join('&'),
    headers,
    payloadHash: UNSIGNED_PAYLOAD,
    credentials: endpoint.session ? { ...credentials, sessionToken: undefined } : credentials,
    time: options.signingDate?.getTime() ?? Date.now() + client.clockOffset,
    expiresIn
  })
  return `${endpoint.origin.replace('://', '://' + prefix)}${path}?${signed}`
}

export type PostPolicyCondition =
  | Record<string, string>
  | ['eq' | 'starts-with', string, string]
  | ['content-length-range', number, number]

export interface PresignedPostInput {
  Bucket: string
  /** It can end with `${filename}`, which is replaced with the name of the uploaded file. */
  Key: string
  Conditions?: PostPolicyCondition[] | undefined
  Fields?: Record<string, string> | undefined
  /** Validity in seconds. Default: 3600. */
  Expires?: number | undefined
}

export interface PresignedPost {
  url: string
  /** Fields to include in the form, before the file. */
  fields: Record<string, string>
}

export async function createPresignedPost (client: BaseClient, input: PresignedPostInput): Promise<PresignedPost> {
  const { Bucket, Key, Conditions = [], Fields = {}, Expires = 3600 } = input
  validateInput(PutObject, input)
  if (!Key) throw new TypeError('The "Key" parameter is required')
  const endpoint = client.endpoint(PutObject, input)
  if (endpoint.signer instanceof SignerV4a || endpoint.session) throw new TypeError('This bucket does not support POST policies')
  const credentials = await client.credentialsFor(endpoint, input)
  if (credentials === null) throw new TypeError('Presigning requires credentials')

  const now = Date.now() + client.clockOffset
  const date = amzDate(now)
  const fields: Record<string, string> = {
    ...Fields,
    bucket: Bucket,
    'X-Amz-Algorithm': ALGORITHM,
    'X-Amz-Credential': `${credentials.accessKeyId}/${endpoint.signer.scope(date)}`,
    'X-Amz-Date': date
  }
  if (credentials.sessionToken !== undefined) fields['X-Amz-Security-Token'] = credentials.sessionToken

  const placeholder = '${filename}' // eslint-disable-line no-template-curly-in-string
  const conditions = new Map<string, unknown>()
  const all = [
    ...Conditions,
    ...Object.entries(fields).map(([k, v]) => ({ [k]: v })),
    Key.endsWith(placeholder) ? ['starts-with', '$key', Key.slice(0, -placeholder.length)] : { key: Key }
  ]
  for (const condition of all) conditions.set(JSON.stringify(condition), condition)

  const policy = Buffer.from(JSON.stringify({
    expiration: new Date(now + Expires * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    conditions: [...conditions.values()]
  })).toString('base64')

  return {
    url: endpoint.origin + (endpoint.basePath === '' ? '/' : endpoint.basePath),
    fields: {
      ...fields,
      key: Key,
      Policy: policy,
      'X-Amz-Signature': endpoint.signer.signString(policy, credentials, date)
    }
  }
}

