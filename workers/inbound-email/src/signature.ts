/**
 * Signs machine-to-machine requests to mailflow-core. Must stay identical to
 * src/modules/mail/incoming/signature.ts in the core and pass
 * test/fixtures/inboundSignatureVectors.json at the repository root.
 *
 * signature = "v1=" + hex(HMAC-SHA256(secret, `${timestamp}.` || rawBody))
 */
export const SIGNATURE_HEADER = 'X-MailFlow-Signature'
export const TIMESTAMP_HEADER = 'X-MailFlow-Timestamp'

const encoder = new TextEncoder()

export async function signRequest(secret: string, body: Uint8Array, timestamp: string) {
  if (!secret) throw new Error('An inbound signing secret is required')
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const prefix = encoder.encode(`${timestamp}.`)
  const message = new Uint8Array(prefix.byteLength + body.byteLength)
  message.set(prefix)
  message.set(body, prefix.byteLength)
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, message))
  return `v1=${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

export async function signedJsonRequest(
  url: string,
  secret: string,
  payload: unknown,
  now = Date.now(),
): Promise<Request> {
  const body = encoder.encode(JSON.stringify(payload))
  const timestamp = String(Math.floor(now / 1000))
  return new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [TIMESTAMP_HEADER]: timestamp,
      [SIGNATURE_HEADER]: await signRequest(secret, body, timestamp),
    },
    body,
  })
}
