// An HTTP server that records the requests and replies with whatever the test wants.
import { once } from 'node:events'
import { createServer, Agent as HttpAgent } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Agent } from 'undici'
import { S3Client as AwsS3Client } from '@aws-sdk/client-s3'
import type { S3ClientConfig } from '@aws-sdk/client-s3'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { S3Client } from '../../src/index.ts'
import type { S3ClientOptions } from '../../src/index.ts'

export interface CapturedRequest {
  method: string
  path: string
  query: string[]
  headers: Record<string, string>
  body: Buffer
}

export type Handler = (req: CapturedRequest, res: ServerResponse, raw: IncomingMessage) => void

export const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }

// Every host name is resolved to the local server, to be able to test the virtual hosted requests too
const lookup = (_: string, options: any, cb: any): void => {
  if (options.all) cb(null, [{ address: '127.0.0.1', family: 4 }])
  else cb(null, '127.0.0.1', 4)
}

export class CaptureServer {
  requests: CapturedRequest[] = []
  handler: Handler = (_, res) => { res.end() }
  port = 0
  #server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('error', () => {})
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const [path, query = ''] = req.url!.split('?')
      const captured = {
        method: req.method!,
        path,
        query: query.split('&').filter((p) => p !== ''),
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks)
      }
      this.requests.push(captured)
      this.handler(captured, res, req)
    })
  })

  #cleanup: Array<() => unknown> = []

  async start (): Promise<this> {
    this.#server.listen(0, '127.0.0.1')
    await once(this.#server, 'listening')
    this.port = (this.#server.address() as { port: number }).port
    return this
  }

  get endpoint (): string {
    return `http://s3.test:${this.port}`
  }

  client (options: S3ClientOptions = {}): S3Client {
    const dispatcher = new Agent({ connect: { lookup } })
    this.#cleanup.push(() => dispatcher.destroy())
    return new S3Client({ endpoint: this.endpoint, region: 'us-east-1', credentials, forcePathStyle: true, maxAttempts: 1, dispatcher, ...options })
  }

  aws (options: S3ClientConfig = {}): AwsS3Client {
    const httpAgent = new HttpAgent({ keepAlive: true, lookup } as any)
    const client = new AwsS3Client({
      endpoint: this.endpoint,
      region: 'us-east-1',
      credentials,
      forcePathStyle: true,
      maxAttempts: 1,
      requestHandler: new NodeHttpHandler({ httpAgent }),
      ...options
    })
    this.#cleanup.push(() => { client.destroy(); httpAgent.destroy() })
    return client
  }

  async stop (): Promise<void> {
    for (const fn of this.#cleanup) await fn()
    this.#server.closeAllConnections()
    this.#server.close()
  }

  last (): CapturedRequest {
    return this.requests.at(-1)!
  }
}
