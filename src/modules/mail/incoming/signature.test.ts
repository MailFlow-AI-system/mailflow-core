import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  INBOUND_SIGNATURE_HEADER,
  INBOUND_SIGNATURE_WINDOW_SECONDS,
  INBOUND_TIMESTAMP_HEADER,
  signInboundRequest,
  verifyInboundRequest,
} from './signature.js'

type Vector = { name: string; secret: string; timestamp: string; body: string; signature: string }
const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../test/fixtures/inboundSignatureVectors.json', import.meta.url),
    'utf8',
  ),
) as { cases: Vector[] }

const secret = 'core-signature-test-secret-0123456789abcdef'
const body = new TextEncoder().encode('{"recipient":"acme@inbox.mailflow-ai.online"}')
const now = 1_796_169_600_000

describe('inbound request signature', () => {
  it.each(vectors.cases)('signs the shared "$name" vector exactly like the Worker', (vector) => {
    const bytes = new TextEncoder().encode(vector.body)
    expect(signInboundRequest(vector.secret, bytes, vector.timestamp)).toBe(vector.signature)
    expect(
      verifyInboundRequest({
        secret: vector.secret,
        body: bytes,
        timestamp: vector.timestamp,
        signature: vector.signature,
        now: Number(vector.timestamp) * 1000,
      }),
    ).toBe(true)
  })

  it('uses dedicated header names', () => {
    expect(INBOUND_SIGNATURE_HEADER).toBe('x-mailflow-signature')
    expect(INBOUND_TIMESTAMP_HEADER).toBe('x-mailflow-timestamp')
    expect(INBOUND_SIGNATURE_WINDOW_SECONDS).toBe(300)
  })

  it('accepts a timestamp inside the five minute window in both directions', () => {
    for (const offset of [-300, -1, 0, 1, 300]) {
      const timestamp = String(now / 1000 + offset)
      const signature = signInboundRequest(secret, body, timestamp)
      expect(verifyInboundRequest({ secret, body, timestamp, signature, now })).toBe(true)
    }
  })

  it('rejects a timestamp outside the window', () => {
    for (const offset of [-301, 301, -86_400]) {
      const timestamp = String(now / 1000 + offset)
      const signature = signInboundRequest(secret, body, timestamp)
      expect(verifyInboundRequest({ secret, body, timestamp, signature, now })).toBe(false)
    }
  })

  it('rejects a body changed after signing, even by one byte', () => {
    const timestamp = String(now / 1000)
    const signature = signInboundRequest(secret, body, timestamp)
    const changed = new Uint8Array(body)
    changed[2] = (changed[2] ?? 0) ^ 1
    expect(verifyInboundRequest({ secret, body: changed, timestamp, signature, now })).toBe(false)
  })

  it('binds the timestamp into the signature', () => {
    const signature = signInboundRequest(secret, body, String(now / 1000))
    expect(
      verifyInboundRequest({ secret, body, timestamp: String(now / 1000 + 1), signature, now }),
    ).toBe(false)
  })

  it('rejects another secret', () => {
    const timestamp = String(now / 1000)
    const signature = signInboundRequest(`${secret}-other`, body, timestamp)
    expect(verifyInboundRequest({ secret, body, timestamp, signature, now })).toBe(false)
  })

  it.each([
    ['missing signature', undefined],
    ['empty signature', ''],
    ['unknown version', `v2=${'a'.repeat(64)}`],
    ['short digest', `v1=${'a'.repeat(63)}`],
    ['long digest', `v1=${'a'.repeat(65)}`],
    ['non hex digest', `v1=${'z'.repeat(64)}`],
    ['uppercase digest', 'v1=AAAA'],
  ])('rejects a malformed signature: %s', (_, signature) => {
    expect(
      verifyInboundRequest({ secret, body, timestamp: String(now / 1000), signature, now }),
    ).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['milliseconds', String(now)],
    ['fractional', `${now / 1000}.5`],
    ['signed', `+${now / 1000}`],
    ['text', 'yesterday'],
  ])('rejects a malformed timestamp: %s', (_, timestamp) => {
    const signature = signInboundRequest(secret, body, String(now / 1000))
    expect(verifyInboundRequest({ secret, body, timestamp, signature, now })).toBe(false)
  })

  it('refuses to sign or verify without a secret', () => {
    expect(() => signInboundRequest('', body, '1')).toThrow()
    expect(
      verifyInboundRequest({
        secret: '',
        body,
        timestamp: String(now / 1000),
        signature: `v1=${'0'.repeat(64)}`,
        now,
      }),
    ).toBe(false)
  })
})
