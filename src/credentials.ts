import type { Credentials, CredentialsProvider } from './types.ts'

const EXPIRATION_WINDOW = 5 * 60 * 1000

function validate (credentials: Credentials): Credentials {
  if (typeof credentials?.accessKeyId !== 'string' || typeof credentials.secretAccessKey !== 'string') {
    throw new TypeError('The credentials must have an "accessKeyId" and a "secretAccessKey"')
  }
  return credentials.sessionToken === '' ? { ...credentials, sessionToken: undefined } : credentials
}

/** Environment first, then everything supported by the AWS SDK, which is loaded only if needed. */
export function defaultProvider (profile: string | undefined): CredentialsProvider {
  let provider: CredentialsProvider | undefined
  return async (options) => {
    const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_CREDENTIAL_EXPIRATION } = process.env
    if (profile === undefined && AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY) {
      return {
        accessKeyId: AWS_ACCESS_KEY_ID,
        secretAccessKey: AWS_SECRET_ACCESS_KEY,
        sessionToken: AWS_SESSION_TOKEN || undefined,
        expiration: AWS_CREDENTIAL_EXPIRATION ? new Date(AWS_CREDENTIAL_EXPIRATION) : undefined
      }
    }
    if (provider === undefined) {
      const { defaultProvider } = await import('@aws-sdk/credential-provider-node')
      provider = defaultProvider(profile === undefined ? {} : { profile }) as CredentialsProvider
    }
    return await provider(options)
  }
}

/** Caches the credentials, so that they are available synchronously until they are about to expire. */
export class CredentialsCache {
  #provider: CredentialsProvider | undefined
  #current: Credentials | undefined
  #refreshAt = Infinity
  #pending: Promise<Credentials> | undefined
  #rejected = false
  #window: number

  /** `window` is how long before the expiration the credentials are refreshed, in milliseconds. */
  constructor (credentials: Credentials | CredentialsProvider, window = EXPIRATION_WINDOW) {
    this.#window = window
    if (typeof credentials === 'function') this.#provider = credentials
    else this.#current = validate(credentials)
  }

  get (): Credentials | Promise<Credentials> {
    if (this.#current !== undefined && (this.#refreshAt === Infinity || Date.now() < this.#refreshAt)) return this.#current
    return this.#refresh()
  }

  /** Drops the credentials after the service has rejected them. Returns false if there is no way to get new ones. */
  invalidate (rejected: Credentials | undefined): boolean {
    if (this.#provider === undefined) return false
    if (this.#current === rejected) {
      this.#current = undefined
      this.#rejected = true
    }
    return true
  }

  #refresh (): Promise<Credentials> {
    this.#pending ??= this.#load().finally(() => { this.#pending = undefined })
    // The old credentials are still good: do not delay the requests, and ignore the failures for now
    if (this.#current !== undefined && new Date(this.#current.expiration!).getTime() > Date.now() + this.#window / 5) {
      this.#pending.catch(() => {})
      return Promise.resolve(this.#current)
    }
    return this.#pending
  }

  async #load (): Promise<Credentials> {
    const credentials = validate(await this.#provider!(this.#rejected ? { forceRefresh: true } : undefined))
    this.#rejected = false
    this.#refreshAt = credentials.expiration === undefined ? Infinity : new Date(credentials.expiration).getTime() - this.#window
    this.#current = credentials
    return credentials
  }
}
