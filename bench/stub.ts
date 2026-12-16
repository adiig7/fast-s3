// The fastest possible fake S3, to measure the overhead of the clients rather than the one of the server.
import { createServer } from 'node:net'
import type { Socket } from 'node:net'

const KB = 1024
const content = (size: number): string => 'x'.repeat(size)
const OBJECT = (size: number): Buffer => Buffer.from(
  'HTTP/1.1 200 OK\r\nx-amz-id-2: abc\r\nx-amz-request-id: 4442587FB7D0A2F9\r\nDate: Wed, 16 Dec 2026 10:00:00 GMT\r\n' +
  'Last-Modified: Wed, 16 Dec 2026 10:00:00 GMT\r\nETag: "fba9dede5f27731c9771645a39863328"\r\naccept-ranges: bytes\r\n' +
  `Content-Type: application/octet-stream\r\nContent-Length: ${size}\r\nServer: AmazonS3\r\n\r\n`)
const EMPTY = Buffer.from('HTTP/1.1 200 OK\r\nx-amz-request-id: 4442587FB7D0A2F9\r\nETag: "fba9dede5f27731c9771645a39863328"\r\nContent-Length: 0\r\nServer: AmazonS3\r\n\r\n')
const list = '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bench</Name><Prefix></Prefix><KeyCount>1000</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>' +
  Array.from({ length: 1000 }, (_, i) => `<Contents><Key>some/prefix/object-${i}.json</Key><LastModified>2026-12-16T10:00:00.000Z</LastModified><ETag>&quot;fba9dede5f27731c9771645a39863328&quot;</ETag><ChecksumAlgorithm>CRC32</ChecksumAlgorithm><Size>${i * 1000}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('') + '</ListBucketResult>'
const LIST = Buffer.from(`HTTP/1.1 200 OK\r\nx-amz-request-id: 4442587FB7D0A2F9\r\nContent-Type: application/xml\r\nContent-Length: ${list.length}\r\n\r\n${list}`)
const SMALL = Buffer.concat([OBJECT(KB), Buffer.from(content(KB))])
const LARGE = Buffer.concat([OBJECT(KB * KB), Buffer.from(content(KB * KB))])

const server = createServer((socket: Socket) => {
  socket.setNoDelay(true)
  socket.on('error', () => {})
  let head: Buffer = Buffer.alloc(0)
  let remaining = 0
  let chunked = false
  let expectContinue = false
  let response: Buffer = EMPTY
  let tail = ''
  socket.on('data', (data: Buffer) => {
    if (chunked) {
      tail = (tail + data.toString('latin1')).slice(-5)
      if (tail === '0\r\n\r\n') { chunked = false; tail = ''; socket.write(response) }
      return
    }
    if (remaining > 0) {
      remaining -= data.length
      if (remaining === 0) socket.write(response)
      return
    }
    head = head.length === 0 ? data : Buffer.concat([head, data])
    const end = head.indexOf('\r\n\r\n')
    if (end === -1) return
    const text = head.toString('latin1', 0, end)
    const body = head.length - end - 4
    if (text.startsWith('GET')) response = text.includes('list-type=2') ? LIST : text.includes('/large') ? LARGE : SMALL
    else if (text.startsWith('HEAD')) response = OBJECT(KB)
    else response = EMPTY
    chunked = /transfer-encoding: chunked/i.test(text)
    expectContinue = /expect: 100-continue/i.test(text)
    if (expectContinue) socket.write('HTTP/1.1 100 Continue\r\n\r\n')
    if (chunked) {
      tail = head.toString('latin1').slice(-5)
      if (tail === '0\r\n\r\n') { chunked = false; tail = ''; socket.write(response) }
    } else {
      remaining = Number(/content-length: (\d+)/i.exec(text)?.[1] ?? 0) - body
      if (remaining === 0) socket.write(response)
    }
    head = Buffer.alloc(0)
  })
})
server.listen(0, '127.0.0.1', () => { process.send!((server.address() as any).port) })
process.on('disconnect', () => process.exit())
