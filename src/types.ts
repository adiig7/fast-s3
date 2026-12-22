import type { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import type { Dispatcher } from 'undici'

/** Anything that can be sent as the content of an object. */
export type BodyInput =
  | string
  | Uint8Array
  | ArrayBuffer
  | Blob
  | Readable
  | ReadableStream
  | AsyncIterable<Uint8Array | string>

/**
 * The content of an object: a Node.js `Readable` with the `bytes()`, `text()`, `json()`,
 * `arrayBuffer()` and `blob()` shortcuts, which are faster than consuming the stream.
 *
 * It must always be consumed or destroyed, otherwise the connection can't be reused.
 */
export type ResponseBody = Dispatcher.ResponseData['body']

export interface ResponseMetadata {
  httpStatusCode: number
  /** Value of `x-amz-request-id`. */
  requestId?: string | undefined
  /** Value of `x-amz-id-2`. */
  extendedRequestId?: string | undefined
  /** Value of `x-amz-cf-id`. */
  cfId?: string | undefined
  attempts: number
  /** Time spent waiting between retries, in milliseconds. */
  totalRetryDelay: number
}

export interface RequestOptions {
  signal?: AbortSignal | undefined
  /** Time to wait for the response headers, in milliseconds. */
  headersTimeout?: number | undefined
  /** Maximum time between two chunks of the response body, in milliseconds. */
  bodyTimeout?: number | undefined
}

export interface PaginateOptions extends RequestOptions {
  /** Token to resume a previous pagination from. */
  startingToken?: string | undefined
  /** Number of items per page, unless already set in the input. */
  pageSize?: number | undefined
  /** Stop if the service returns the same token twice. */
  stopOnSameToken?: boolean | undefined
}

export interface Credentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string | undefined
  expiration?: Date | undefined
}

/** Compatible with all the providers in `@aws-sdk/credential-providers`. */
export type CredentialsProvider = (options?: any) => Promise<Credentials>

/** A request which is about to be signed. */
export interface OutgoingRequest {
  operation: string
  method: string
  origin: string
  path: string
  /** Flat list of `name, value` pairs. Names must be lowercase. */
  headers: string[]
  body: unknown
  attempt: number
}

export interface IncomingResponse {
  operation: string
  statusCode: number
  headers: Record<string, string>
  attempt: number
}

/** Incremental checksum implementation. */
export interface ChecksumImplementation {
  update: (chunk: Uint8Array) => void
  digest: () => Uint8Array | Promise<Uint8Array>
}

export type RequestChecksumCalculation = 'WHEN_SUPPORTED' | 'WHEN_REQUIRED'
export type ResponseChecksumValidation = 'WHEN_SUPPORTED' | 'WHEN_REQUIRED'

export interface S3ClientOptions {
  /** Defaults to `AWS_REGION`, then to the shared config file. */
  region?: string | undefined
  /**
   * Static credentials, a provider, or `false` to send anonymous requests.
   * Defaults to the same credential chain of the AWS SDK.
   */
  credentials?: Credentials | CredentialsProvider | false | undefined
  /** Profile to use from the shared config files. Defaults to `AWS_PROFILE`. */
  profile?: string | undefined

  /** Custom endpoint, for S3-compatible services. */
  endpoint?: string | URL | undefined
  /** Use `https://host/bucket/key` instead of `https://bucket.host/key`. */
  forcePathStyle?: boolean | undefined
  /** Treat the `Bucket` parameter as the URL of the endpoint. */
  bucketEndpoint?: boolean | undefined
  useAccelerateEndpoint?: boolean | undefined
  useDualstackEndpoint?: boolean | undefined
  useFipsEndpoint?: boolean | undefined
  useGlobalEndpoint?: boolean | undefined
  /** Use the region of the ARN passed as `Bucket` instead of the region of the client. */
  useArnRegion?: boolean | undefined
  disableMultiregionAccessPoints?: boolean | undefined
  disableS3ExpressSessionAuth?: boolean | undefined
  /** Retry in the right region when the bucket is somewhere else. */
  followRegionRedirects?: boolean | undefined
  /** Set of regions to use when signing with SigV4a. */
  sigv4aSigningRegionSet?: string[] | undefined

  /** Default: `WHEN_SUPPORTED`. */
  requestChecksumCalculation?: RequestChecksumCalculation | undefined
  /** Default: `WHEN_SUPPORTED`. */
  responseChecksumValidation?: ResponseChecksumValidation | undefined
  /** Additional, or replacement, checksum algorithms. */
  checksumAlgorithms?: Record<string, new () => ChecksumImplementation> | undefined
  /**
   * Whether to include the SHA-256 of the content in the signature.
   * `auto` does it only for unencrypted connections: with TLS the content is already
   * protected from tampering, and hashing it is by far the most expensive part of an upload.
   * With `always` the streams are sent in signed chunks, except to the Multi-Region Access Points.
   * Default: `auto`.
   */
  payloadSigning?: 'auto' | 'always' | 'never' | undefined

  /** Default: 3. */
  maxAttempts?: number | undefined
  /** Default: `standard`. */
  retryMode?: 'standard' | 'adaptive' | undefined
  /** Difference between the clock of the server and the local one, in milliseconds. It is adjusted automatically. */
  systemClockOffset?: number | undefined

  /** Any undici dispatcher, such as `Agent`, `ProxyAgent` or `MockAgent`. It is not closed with the client. */
  dispatcher?: Dispatcher | undefined
  /** Maximum number of connections per host. Default: 128. Ignored if `dispatcher` is set. */
  connections?: number | undefined
  /** Default: 10 seconds. Ignored if `dispatcher` is set. */
  connectTimeout?: number | undefined
  /** Default: 5 minutes. */
  headersTimeout?: number | undefined
  /** Default: 5 minutes. */
  bodyTimeout?: number | undefined

  /** Application identifier added to the user agent. */
  userAgentAppId?: string | undefined
  /** Added at the end of the user agent. */
  customUserAgent?: string | undefined

  /** Called before signing each attempt, it can change the headers. */
  onRequest?: ((request: OutgoingRequest) => void) | undefined
  /** Called when the headers of each response are received. */
  onResponse?: ((response: IncomingResponse) => void) | undefined
}
