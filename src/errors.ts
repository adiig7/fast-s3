import type { ResponseMetadata } from './types.ts'

export interface ErrorResponse {
  statusCode: number
  headers: Record<string, string>
  /** Raw body of the response. */
  body: string
}

/**
 * An error returned by the service. `name` and `Code` are the S3 error code, all the
 * other elements of the response (`Key`, `BucketName`, `HostId`...) are copied as they are.
 */
export class S3ServiceError extends Error {
  Code: string
  $fault: 'client' | 'server'
  $metadata: ResponseMetadata;
  [key: string]: unknown

  constructor (code: string, message: string, metadata: ResponseMetadata, response?: ErrorResponse) {
    super(message)
    this.name = code
    this.Code = code
    this.$fault = metadata.httpStatusCode >= 500 ? 'server' : 'client'
    this.$metadata = metadata
    if (response !== undefined) Object.defineProperty(this, '$response', { value: response, enumerable: false })
  }

  /** The raw response. */
  declare readonly $response?: ErrorResponse
}

/** The content received does not match its checksum. */
export class ChecksumMismatchError extends Error {
  override name = 'ChecksumMismatchError'
  expected: string
  received: string

  constructor (header: string, expected: string, received: string) {
    super(`Checksum mismatch: expected "${expected}" but received "${received}" in response header "${header}"`)
    this.expected = expected
    this.received = received
  }
}
