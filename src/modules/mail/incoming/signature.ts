import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Machine-to-machine signature shared with the Cloudflare Email Worker
 * (workers/inbound-email/src/signature.ts). Both sides must keep the same scheme and pass
 * test/fixtures/inboundSignatureVectors.json.
 *
 * signature = "v1=" + hex(HMAC-SHA256(secret, `${timestamp}.` || rawBody))
 * timestamp = Unix time in whole seconds.
 */
export const INBOUND_SIGNATURE_HEADER = 'x-mailflow-signature'
export const INBOUND_TIMESTAMP_HEADER = 'x-mailflow-timestamp'
export const INBOUND_SIGNATURE_WINDOW_SECONDS = 300

const timestampPattern = /^[1-9][0-9]{0,11}$/
const signaturePattern = /^v1=[0-9a-f]{64}$/

export function signInboundRequest(secret: string, body: Uint8Array, timestamp: string) {
  if (!secret) throw new Error('An inbound signing secret is required')
  return `v1=${digest(secret, body, timestamp).toString('hex')}`
}

export function verifyInboundRequest({
  secret,
  body,
  timestamp,
  signature,
  now = Date.now(),
}: {
  secret: string
  body: Uint8Array
  timestamp: string | undefined
  signature: string | undefined
  now?: number
}) {
  if (!secret || !timestamp || !signature) return false
  if (!timestampPattern.test(timestamp) || !signaturePattern.test(signature)) return false
  if (Math.abs(now / 1000 - Number(timestamp)) > INBOUND_SIGNATURE_WINDOW_SECONDS) return false
  const expected = digest(secret, body, timestamp)
  const received = Buffer.from(signature.slice(3), 'hex')
  // The length check keeps timingSafeEqual from throwing; both are 32 bytes after the pattern.
  return received.length === expected.length && timingSafeEqual(received, expected)
}

function digest(secret: string, body: Uint8Array, timestamp: string) {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest()
}
