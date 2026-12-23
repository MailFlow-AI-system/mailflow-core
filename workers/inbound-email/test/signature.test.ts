import { describe, expect, it } from 'vitest'
import vectors from '../../../test/fixtures/inboundSignatureVectors.json'
import {
  SIGNATURE_HEADER,
  signedJsonRequest,
  signRequest,
  TIMESTAMP_HEADER,
} from '../src/signature'

describe('Worker request signature', () => {
  it.each(vectors.cases)('matches the shared "$name" vector used by the API', async (vector) => {
    expect(
      await signRequest(vector.secret, new TextEncoder().encode(vector.body), vector.timestamp),
    ).toBe(vector.signature)
  })

  it('signs the exact JSON body it sends with a seconds timestamp', async () => {
    const request = await signedJsonRequest(
      'https://api-dev.mailflow-ai.online/internal/inbound-email/v1/address-check',
      'worker-test-secret-0123456789abcdef0123',
      { recipient: 'acme@inbox-dev.mailflow-ai.online' },
      1_796_169_600_123,
    )
    const body = new Uint8Array(await request.arrayBuffer())
    expect(new TextDecoder().decode(body)).toBe('{"recipient":"acme@inbox-dev.mailflow-ai.online"}')
    expect(request.headers.get(TIMESTAMP_HEADER)).toBe('1796169600')
    expect(request.headers.get(SIGNATURE_HEADER)).toBe(
      await signRequest('worker-test-secret-0123456789abcdef0123', body, '1796169600'),
    )
  })

  it('refuses to sign without a secret', async () => {
    await expect(signRequest('', new Uint8Array(), '1')).rejects.toThrow()
  })
})
