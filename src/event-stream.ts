// Decoder for application/vnd.amazon.eventstream, only used by SelectObjectContent.
import { crc32 } from 'node:zlib'
import type { SelectObjectContentEventStream } from './generated/types.ts'
import { readProgress, readStats } from './generated/operations.ts'
import { S3ServiceError } from './errors.ts'
import type { ResponseMetadata } from './types.ts'
import { XmlReader } from './xml.ts'

interface Message {
  headers: Record<string, string>
  payload: Buffer
}

const HEADER_SIZES: Record<number, number> = { 0: 0, 1: 0, 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 }

function decodeMessage (message: Buffer): Message {
  const headersLength = message.readUInt32BE(4)
  if (crc32(message.subarray(0, 8)) !== message.readUInt32BE(8) ||
      crc32(message.subarray(0, -4)) !== message.readUInt32BE(message.length - 4)) {
    throw new Error('Corrupted message in the event stream')
  }
  const headers: Record<string, string> = {}
  const end = 12 + headersLength
  for (let i = 12; i < end;) {
    const nameLength = message[i++]
    const name = message.toString('utf8', i, i += nameLength)
    const type = message[i++]
    if (type === 6 || type === 7) {
      const length = message.readUInt16BE(i)
      i += 2
      if (type === 7) headers[name] = message.toString('utf8', i, i + length)
      i += length
    } else {
      const size = HEADER_SIZES[type]
      if (size === undefined) throw new Error(`Unknown header type ${type} in the event stream`)
      i += size
    }
  }
  return { headers, payload: message.subarray(end, -4) }
}

async function * decodeMessages (source: AsyncIterable<Buffer>): AsyncGenerator<Message, void, undefined> {
  let chunks: Buffer[] = []
  let size = 0
  let needed = 12
  for await (const chunk of source) {
    chunks.push(chunk)
    size += chunk.length
    if (size < needed) continue
    let buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
    needed = 12
    while (buffer.length >= 12) {
      const total = buffer.readUInt32BE(0)
      if (total < 16) throw new Error('Corrupted message in the event stream')
      if (buffer.length < total) {
        needed = total
        break
      }
      yield decodeMessage(buffer.subarray(0, total))
      buffer = buffer.subarray(total)
    }
    chunks = buffer.length > 0 ? [buffer] : []
    size = buffer.length
  }
  if (size > 0) throw new Error('The event stream was truncated')
}

function details<T> (payload: Buffer, read: (r: XmlReader, o: any) => T): T {
  const reader = new XmlReader(payload.toString())
  reader.next()
  return read(reader, {})
}

export async function * decodeEventStream (source: AsyncIterable<Buffer>, metadata: ResponseMetadata): AsyncGenerator<SelectObjectContentEventStream, void, undefined> {
  for await (const { headers, payload } of decodeMessages(source)) {
    if (headers[':message-type'] !== 'event') {
      const code = headers[':error-code'] ?? headers[':exception-type'] ?? 'UnknownError'
      throw new S3ServiceError(code, headers[':error-message'] ?? payload.toString(), metadata)
    }
    switch (headers[':event-type']) {
      case 'Records': yield { Records: { Payload: payload } }; break
      case 'Stats': yield { Stats: { Details: details(payload, readStats) } }; break
      case 'Progress': yield { Progress: { Details: details(payload, readProgress) } }; break
      case 'Cont': yield { Cont: {} }; break
      case 'End': yield { End: {} }; break
    }
  }
}
