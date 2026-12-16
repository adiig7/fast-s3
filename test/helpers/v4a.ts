// An independent derivation of the SigV4a key, following the AWS documentation.
import { createECDH, createHmac, createPrivateKey } from 'node:crypto'
import type { KeyObject } from 'node:crypto'

const N_MINUS_2 = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc63254f')

export function deriveKeyPair (accessKeyId: string, secretAccessKey: string): KeyObject {
  for (let counter = 1; ; counter++) {
    const input = Buffer.concat([
      Buffer.from('00000001', 'hex'), Buffer.from('AWS4-ECDSA-P256-SHA256'), Buffer.from('00', 'hex'),
      Buffer.from(accessKeyId), Buffer.from([counter]), Buffer.from('00000100', 'hex')
    ])
    const c = BigInt('0x' + createHmac('sha256', 'AWS4A' + secretAccessKey).update(input).digest('hex'))
    if (c > N_MINUS_2) continue
    const d = Buffer.from((c + 1n).toString(16).padStart(64, '0'), 'hex')
    const ecdh = createECDH('prime256v1')
    ecdh.setPrivateKey(d)
    const p = ecdh.getPublicKey()
    const b64 = (b: Buffer): string => b.toString('base64url')
    return createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(d), x: b64(p.subarray(1, 33)), y: b64(p.subarray(33)) } })
  }
}
