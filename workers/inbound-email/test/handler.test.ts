import { describe, expect, it, vi } from 'vitest'
import { type EmailDependencies, type Env, handleEmail } from '../src/handler'
import { SIGNATURE_HEADER, signRequest, TIMESTAMP_HEADER } from '../src/signature'

const secret = 'worker-handler-test-secret-0123456789abcdef'
const apiUrl = 'https://api-dev.mailflow-ai.online'
const objectId = '0b6f2c1e-3d4a-4f5b-9c6d-7e8f9a0b1c2d'
const now = Date.parse('2026-12-01T10:01:00.000Z')
const raw = 'From: sender@example.com\r\nTo: acme@inbox-dev.mailflow-ai.online\r\n\r\nHello\r\n'

function message(
  { body = raw, rawSize, to = 'acme@inbox-dev.mailflow-ai.online' } = {} as {
    body?: string
    rawSize?: number
    to?: string
  },
) {
  const bytes = new TextEncoder().encode(body)
  return {
    from: 'sender@example.com',
    to,
    headers: new Headers(),
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10))
        controller.enqueue(bytes.slice(10))
        controller.close()
      },
    }),
    rawSize: rawSize ?? bytes.byteLength,
    canBeForwarded: true,
    setReject: vi.fn(),
    forward: vi.fn(),
    reply: vi.fn(),
  }
}

function setup({
  accept = true,
  check = async () => Response.json({ accept }),
  webhook = async () => Response.json({ status: 'queued' }, { status: 202 }),
  put = vi.fn(async () => ({}) as R2Object),
  env = {},
}: {
  accept?: boolean
  check?: () => Promise<Response>
  webhook?: () => Promise<Response>
  put?: ReturnType<typeof vi.fn>
  env?: Partial<Env>
} = {}) {
  const requests: Request[] = []
  const fetch = vi.fn(async (request: Request) => {
    requests.push(request.clone())
    if (request.url.endsWith('/internal/inbound-email/v1/address-check')) return check()
    if (request.url.endsWith('/internal/inbound-email/v1/messages')) return webhook()
    throw new Error(`unexpected ${request.url}`)
  })
  const log = vi.fn()
  const dependencies: EmailDependencies = { fetch, now: () => now, uuid: () => objectId, log }
  const bindings: Env = {
    INBOUND_BUCKET: { put } as unknown as R2Bucket,
    INBOUND_API_URL: apiUrl,
    INBOUND_WEBHOOK_SECRET: secret,
    ...env,
  }
  return { fetch, requests, put, log, dependencies, bindings }
}

async function expectSigned(request: Request | undefined) {
  if (!request) throw new Error('missing request')
  const body = new Uint8Array(await request.arrayBuffer())
  const timestamp = request.headers.get(TIMESTAMP_HEADER) ?? ''
  expect(timestamp).toBe(String(now / 1000))
  expect(request.headers.get(SIGNATURE_HEADER)).toBe(await signRequest(secret, body, timestamp))
  return JSON.parse(new TextDecoder().decode(body))
}

describe('inbound email Worker', () => {
  it('checks the address, stores the raw MIME with envelope metadata and notifies the API', async () => {
    const { requests, put, bindings, dependencies } = setup()
    const email = message()
    await handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies)

    expect(email.setReject).not.toHaveBeenCalled()
    expect(await expectSigned(requests[0])).toEqual({
      recipient: 'acme@inbox-dev.mailflow-ai.online',
    })
    const key = `inbound/2026/12/01/${objectId}.eml`
    expect(put).toHaveBeenCalledTimes(1)
    const [storedKey, storedBody, options] = put.mock.calls[0] as [string, Uint8Array, R2PutOptions]
    expect(storedKey).toBe(key)
    expect(new TextDecoder().decode(storedBody)).toBe(raw)
    expect(options).toEqual({
      httpMetadata: { contentType: 'message/rfc822' },
      customMetadata: {
        'envelope-from': 'sender%40example.com',
        'envelope-to': 'acme%40inbox-dev.mailflow-ai.online',
        'received-at': '2026-12-01T10:01:00.000Z',
      },
    })
    expect(await expectSigned(requests[1])).toEqual({
      objectKey: key,
      envelopeFrom: 'sender@example.com',
      envelopeTo: 'acme@inbox-dev.mailflow-ai.online',
      receivedAt: '2026-12-01T10:01:00.000Z',
      size: new TextEncoder().encode(raw).byteLength,
    })
  })

  it('rejects an unknown recipient with a generic reason and stores nothing', async () => {
    const { requests, put, bindings, dependencies } = setup({ accept: false })
    const email = message({ to: 'missing@inbox-dev.mailflow-ai.online' })
    await handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies)
    expect(email.setReject).toHaveBeenCalledWith('Recipient address rejected')
    expect(put).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
  })

  it('rejects a message above the raw size limit before any API call', async () => {
    const { fetch, put, bindings, dependencies } = setup({ env: { INBOUND_MAX_RAW_BYTES: '100' } })
    const email = message({ rawSize: 101 })
    await handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies)
    expect(email.setReject).toHaveBeenCalledWith('Message exceeds the maximum size')
    expect(fetch).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
  })

  it('rejects a stream longer than its declared size while reading', async () => {
    const { put, bindings, dependencies } = setup({ env: { INBOUND_MAX_RAW_BYTES: '100' } })
    const email = message({ body: 'x'.repeat(150), rawSize: 50 })
    await handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies)
    expect(email.setReject).toHaveBeenCalledWith('Message exceeds the maximum size')
    expect(put).not.toHaveBeenCalled()
  })

  it('never raises the size limit above the 25 MiB platform maximum', async () => {
    const { fetch, bindings, dependencies } = setup({
      env: { INBOUND_MAX_RAW_BYTES: String(100 * 1024 * 1024) },
    })
    const email = message({ rawSize: 25 * 1024 * 1024 + 1 })
    await handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies)
    expect(email.setReject).toHaveBeenCalledWith('Message exceeds the maximum size')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps the stored email and accepts it when the webhook fails', async () => {
    for (const webhook of [
      async () => new Response('down', { status: 503 }),
      async () => {
        throw new TypeError('network down')
      },
    ]) {
      const { put, log, bindings, dependencies } = setup({ webhook })
      const email = message()
      await expect(
        handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies),
      ).resolves.toBeUndefined()
      expect(email.setReject).not.toHaveBeenCalled()
      expect(put).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('warn', 'inbound_webhook_failed', expect.any(Object))
    }
  })

  it('fails temporarily, without storing, when the address check is unavailable', async () => {
    for (const check of [
      async () => new Response('busy', { status: 429 }),
      async () => new Response('down', { status: 500 }),
      async () => Response.json({ accept: 'yes' }),
      async () => {
        throw new TypeError('network down')
      },
    ]) {
      const { put, bindings, dependencies } = setup({ check })
      const email = message()
      await expect(
        handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies),
      ).rejects.toThrow('Inbound address check unavailable')
      expect(email.setReject).not.toHaveBeenCalled()
      expect(put).not.toHaveBeenCalled()
    }
  })

  it('fails temporarily when R2 cannot store the message, so the sender retries', async () => {
    const { requests, bindings, dependencies } = setup({
      put: vi.fn(async () => {
        throw new Error('R2 unavailable')
      }),
    })
    const email = message()
    await expect(
      handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies),
    ).rejects.toThrow('R2 unavailable')
    expect(email.setReject).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
  })

  it.each([
    ['missing secret', { INBOUND_WEBHOOK_SECRET: '' }],
    ['short secret', { INBOUND_WEBHOOK_SECRET: 'short' }],
    ['missing API URL', { INBOUND_API_URL: '' }],
    ['plain HTTP API URL', { INBOUND_API_URL: 'http://api-dev.mailflow-ai.online' }],
    ['API URL with a path', { INBOUND_API_URL: 'https://api-dev.mailflow-ai.online/v1' }],
    ['invalid size limit', { INBOUND_MAX_RAW_BYTES: 'big' }],
  ])('fails temporarily without side effects when configured with %s', async (_, env) => {
    const { fetch, put, bindings, dependencies } = setup({ env })
    const email = message()
    await expect(
      handleEmail(email as unknown as ForwardableEmailMessage, bindings, dependencies),
    ).rejects.toThrow('Inbound Worker is not configured')
    expect(fetch).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(email.setReject).not.toHaveBeenCalled()
  })

  it('logs object keys and outcomes but never addresses or content', async () => {
    const { log, bindings, dependencies } = setup()
    await handleEmail(message() as unknown as ForwardableEmailMessage, bindings, dependencies)
    const logged = JSON.stringify(log.mock.calls)
    expect(logged).toContain(objectId)
    expect(logged).not.toMatch(/sender@|acme@|Hello|worker-handler-test-secret/)
  })
})
