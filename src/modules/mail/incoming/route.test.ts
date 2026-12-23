import { describe, expect, it, vi } from 'vitest'
import { createInboundEmailRoutes, INBOUND_ROUTES } from './route.js'
import { signInboundRequest } from './signature.js'
import type { InboundEnvelope } from './types.js'

const secret = 'route-test-inbound-secret-0123456789abcdef'
const domain = 'inbox-dev.mailflow-ai.online'
const objectKey = 'inbound/2026/12/01/0b6f2c1e-3d4a-4f5b-9c6d-7e8f9a0b1c2d.eml'

function setup({ budget = 0 } = {}) {
  const resolveRecipient = vi.fn(async (slug: string) =>
    slug === 'acme' ? { workspaceId: 'workspace-a', ownerId: 'owner-a' } : null,
  )
  const consumeBudget = vi.fn(async () => budget)
  const enqueue = vi.fn(
    async (
      _key: string,
      _envelope: InboundEnvelope,
      _source: 'webhook',
    ): Promise<'queued' | 'duplicate'> => 'queued',
  )
  const app = createInboundEmailRoutes({ secret, domain, resolveRecipient, consumeBudget, enqueue })
  return { app, resolveRecipient, consumeBudget, enqueue }
}

function signed(
  path: string,
  body: string,
  { timestamp = String(Math.floor(Date.now() / 1000)), key = secret } = {},
) {
  const bytes = new TextEncoder().encode(body)
  return new Request(`http://core.test${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-MailFlow-Timestamp': timestamp,
      'X-MailFlow-Signature': signInboundRequest(key, bytes, timestamp),
    },
    body,
  })
}

const check = (recipient: string) => JSON.stringify({ recipient })
const notification = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    objectKey,
    envelopeFrom: 'sender@example.com',
    envelopeTo: `acme@${domain}`,
    receivedAt: '2026-12-01T10:00:00.000Z',
    size: 2048,
    ...overrides,
  })

describe('inbound email machine-to-machine routes', () => {
  it('serves both routes under the internal prefix', () => {
    expect(INBOUND_ROUTES).toEqual({
      addressCheck: '/internal/inbound-email/v1/address-check',
      messages: '/internal/inbound-email/v1/messages',
    })
  })

  describe.each([
    ['address check', INBOUND_ROUTES.addressCheck, check(`acme@${domain}`)],
    ['webhook', INBOUND_ROUTES.messages, notification()],
  ])('%s authentication', (_, path, body) => {
    it('rejects a request without a signature before any lookup or budget use', async () => {
      const { app, resolveRecipient, consumeBudget, enqueue } = setup()
      const response = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ code: 'invalid_signature' })
      expect(resolveRecipient).not.toHaveBeenCalled()
      expect(consumeBudget).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('rejects a signature made with another secret', async () => {
      const { app } = setup()
      const response = await app.request(signed(path, body, { key: `${secret}-other` }))
      expect(response.status).toBe(401)
    })

    it('rejects a replayed request outside the time window', async () => {
      const { app } = setup()
      const stale = String(Math.floor(Date.now() / 1000) - 301)
      expect((await app.request(signed(path, body, { timestamp: stale }))).status).toBe(401)
    })

    it('rejects a body changed after signing', async () => {
      const { app } = setup()
      const request = signed(path, body)
      const tampered = new Request(request, { body: body.replace('acme', 'acmf') })
      expect((await app.request(tampered)).status).toBe(401)
    })

    it('rejects an oversized body before verifying it', async () => {
      const { app } = setup()
      const response = await app.request(signed(path, 'x'.repeat(17 * 1024)))
      expect(response.status).toBe(413)
    })
  })

  describe('address check', () => {
    it('answers only accept true for an existing workspace address', async () => {
      const { app } = setup()
      const response = await app.request(
        signed(INBOUND_ROUTES.addressCheck, check(`ACME+x@${domain}`)),
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ accept: true })
    })

    it('answers the same shape for unknown, malformed and foreign-domain addresses after a lookup', async () => {
      for (const recipient of [`missing@${domain}`, 'not-an-address', `acme@other.example.com`]) {
        const { app, resolveRecipient } = setup()
        const response = await app.request(signed(INBOUND_ROUTES.addressCheck, check(recipient)))
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({ accept: false })
        // Every outcome performs one directory lookup, keeping both answers in one timing class.
        expect(resolveRecipient).toHaveBeenCalledTimes(1)
      }
    })

    it('charges the budget only for rejected recipients', async () => {
      const { app, consumeBudget } = setup()
      await app.request(signed(INBOUND_ROUTES.addressCheck, check(`acme@${domain}`)))
      expect(consumeBudget).not.toHaveBeenCalled()
      await app.request(signed(INBOUND_ROUTES.addressCheck, check(`missing@${domain}`)))
      expect(consumeBudget).toHaveBeenCalledTimes(1)
    })

    it('keeps accepting valid recipients after rejections exhaust the budget', async () => {
      const remaining = { value: 2 }
      const budgeted = createInboundEmailRoutes({
        secret,
        domain,
        resolveRecipient: async (slug) =>
          slug === 'acme' ? { workspaceId: 'workspace-a', ownerId: 'owner-a' } : null,
        consumeBudget: async () => (remaining.value-- > 0 ? 0 : 12),
        enqueue: async () => 'queued',
      })
      const ask = (recipient: string) =>
        budgeted.request(signed(INBOUND_ROUTES.addressCheck, check(recipient)))

      for (const recipient of [`gone-1@${domain}`, `gone-2@${domain}`]) {
        const response = await ask(recipient)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ accept: false })
      }

      const valid = await ask(`acme@${domain}`)
      expect(valid.status).toBe(200)
      expect(await valid.json()).toEqual({ accept: true })

      const throttled = await ask(`gone-3@${domain}`)
      expect(throttled.status).toBe(429)
      expect(throttled.headers.get('retry-after')).toBe('12')
      expect(await throttled.json()).toMatchObject({ code: 'inbound_address_check_rate_limited' })
      expect(JSON.stringify(await (await ask(`gone-4@${domain}`)).json())).not.toMatch(/gone|acme/)

      const stillValid = await ask(`acme+x@${domain}`)
      expect(stillValid.status).toBe(200)
      expect(await stillValid.json()).toEqual({ accept: true })
    })

    it.each([
      ['malformed JSON', '{'],
      ['missing recipient', '{}'],
      ['extra fields', JSON.stringify({ recipient: `acme@${domain}`, workspace: 'x' })],
      ['NUL', check(`acme\u0000@${domain}`)],
      ['long recipient', check(`${'a'.repeat(400)}@${domain}`)],
    ])('rejects %s', async (_, body) => {
      const { app } = setup()
      expect((await app.request(signed(INBOUND_ROUTES.addressCheck, body))).status).toBe(400)
    })
  })

  describe('webhook', () => {
    it('enqueues the object and answers quickly with 202', async () => {
      const { app, enqueue } = setup()
      const response = await app.request(signed(INBOUND_ROUTES.messages, notification()))
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ status: 'queued' })
      expect(enqueue).toHaveBeenCalledWith(
        objectKey,
        {
          envelopeFrom: 'sender@example.com',
          envelopeTo: `acme@${domain}`,
          receivedAt: new Date('2026-12-01T10:00:00.000Z'),
          size: 2048,
        },
        'webhook',
      )
    })

    it('treats a repeated delivery as accepted', async () => {
      const { app, enqueue } = setup()
      enqueue.mockResolvedValueOnce('duplicate')
      const response = await app.request(signed(INBOUND_ROUTES.messages, notification()))
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ status: 'duplicate' })
    })

    it('accepts a null reverse path from bounces', async () => {
      const { app, enqueue } = setup()
      await app.request(signed(INBOUND_ROUTES.messages, notification({ envelopeFrom: '' })))
      expect(enqueue.mock.calls[0]?.[1]).toMatchObject({ envelopeFrom: null })
    })

    it.each([
      ['object outside inbound/', { objectKey: 'workspaces/a/mail/attachments/x' }],
      ['path traversal', { objectKey: 'inbound/2026/12/01/../../secret.eml' }],
      ['bad date', { receivedAt: 'yesterday' }],
      ['negative size', { size: -1 }],
      ['oversized message', { size: 25 * 1024 * 1024 + 1 }],
      ['missing recipient', { envelopeTo: undefined }],
      ['extra field', { workspaceId: 'workspace-b' }],
    ])('rejects %s', async (_, overrides) => {
      const { app, enqueue } = setup()
      const response = await app.request(signed(INBOUND_ROUTES.messages, notification(overrides)))
      expect(response.status).toBe(400)
      expect(enqueue).not.toHaveBeenCalled()
    })
  })
})
