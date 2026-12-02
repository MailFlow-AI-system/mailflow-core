import { signedJsonRequest } from './signature'

/** Cloudflare Email Routing accepts at most 25 MiB per message. */
export const PLATFORM_MAX_RAW_BYTES = 25 * 1024 * 1024
const requestTimeoutMs = 10_000

export interface Env {
  INBOUND_BUCKET: R2Bucket
  /** API origin, for example https://api-dev.mailflow-ai.online. */
  INBOUND_API_URL: string
  /** Wrangler secret, unique per environment. Never a var. */
  INBOUND_WEBHOOK_SECRET: string
  /** Optional lower raw size limit in bytes; capped at 25 MiB. */
  INBOUND_MAX_RAW_BYTES?: string
}

export type EmailDependencies = {
  fetch: (request: Request) => Promise<Response>
  now: () => number
  uuid: () => string
  log: (level: 'info' | 'warn', event: string, fields: Record<string, unknown>) => void
}

class MessageTooLargeError extends Error {}

/**
 * Edge half of inbound email. It does no parsing (Worker CPU is short); it rejects unknown
 * recipients and oversized messages, stores the raw MIME in R2 and notifies the API.
 *
 * - `setReject` is a permanent 5xx: only for unknown recipients and oversized messages.
 * - A thrown error is a temporary 4xx, so the sending server retries: used when the
 *   configuration, the address check or R2 is unavailable.
 * - Once the object is in R2 the message is accepted even if the webhook fails; the API's
 *   reconcile job finds the object later.
 */
export async function handleEmail(
  message: ForwardableEmailMessage,
  env: Env,
  dependencies: EmailDependencies,
) {
  const config = loadConfig(env)
  if (message.rawSize > config.maxRawBytes) {
    message.setReject('Message exceeds the maximum size')
    return
  }

  if (!(await isAcceptedRecipient(message.to, config, dependencies))) {
    message.setReject('Recipient address rejected')
    return
  }

  let raw: Uint8Array
  try {
    raw = await readRaw(message.raw, config.maxRawBytes)
  } catch (error) {
    if (!(error instanceof MessageTooLargeError)) throw error
    message.setReject('Message exceeds the maximum size')
    return
  }

  const receivedAt = new Date(dependencies.now()).toISOString()
  const objectKey = `inbound/${receivedAt.slice(0, 10).replaceAll('-', '/')}/${dependencies.uuid()}.eml`
  await env.INBOUND_BUCKET.put(objectKey, raw, {
    httpMetadata: { contentType: 'message/rfc822' },
    // URI-encoded so internationalized addresses survive S3 metadata headers.
    customMetadata: {
      'envelope-from': encodeURIComponent(message.from),
      'envelope-to': encodeURIComponent(message.to),
      'received-at': receivedAt,
    },
  })

  try {
    const response = await dependencies.fetch(
      withTimeout(
        await signedJsonRequest(
          `${config.apiUrl}/internal/inbound-email/v1/messages`,
          config.secret,
          {
            objectKey,
            envelopeFrom: message.from,
            envelopeTo: message.to,
            receivedAt,
            size: raw.byteLength,
          },
          dependencies.now(),
        ),
      ),
    )
    if (!response.ok) throw new Error(`status ${response.status}`)
    dependencies.log('info', 'inbound_stored', { objectKey, size: raw.byteLength })
  } catch (error) {
    dependencies.log('warn', 'inbound_webhook_failed', {
      objectKey,
      reason: error instanceof Error ? error.message : 'unknown',
    })
  }
}

function loadConfig(env: Env) {
  const secret = env.INBOUND_WEBHOOK_SECRET ?? ''
  let apiUrl: URL | null = null
  try {
    apiUrl = new URL(env.INBOUND_API_URL)
  } catch {
    apiUrl = null
  }
  const limit = env.INBOUND_MAX_RAW_BYTES
  const maxRawBytes =
    limit === undefined || limit === ''
      ? PLATFORM_MAX_RAW_BYTES
      : /^[0-9]+$/.test(limit)
        ? Number(limit)
        : 0
  if (
    secret.length < 32 ||
    !apiUrl ||
    apiUrl.protocol !== 'https:' ||
    apiUrl.pathname !== '/' ||
    apiUrl.search ||
    apiUrl.username ||
    apiUrl.password ||
    maxRawBytes < 1
  )
    throw new Error('Inbound Worker is not configured')
  return {
    secret,
    apiUrl: apiUrl.origin,
    maxRawBytes: Math.min(maxRawBytes, PLATFORM_MAX_RAW_BYTES),
  }
}

async function isAcceptedRecipient(
  recipient: string,
  config: ReturnType<typeof loadConfig>,
  dependencies: EmailDependencies,
) {
  let body: unknown
  try {
    const response = await dependencies.fetch(
      withTimeout(
        await signedJsonRequest(
          `${config.apiUrl}/internal/inbound-email/v1/address-check`,
          config.secret,
          { recipient },
          dependencies.now(),
        ),
      ),
    )
    if (response.status !== 200) throw new Error(`status ${response.status}`)
    body = await response.json()
  } catch {
    throw new Error('Inbound address check unavailable')
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    !('accept' in body) ||
    typeof body.accept !== 'boolean'
  )
    throw new Error('Inbound address check unavailable')
  return body.accept
}

async function readRaw(stream: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new MessageTooLargeError()
    }
    chunks.push(value)
  }
  const raw = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    raw.set(chunk, offset)
    offset += chunk.byteLength
  }
  return raw
}

function withTimeout(request: Request) {
  return new Request(request, { signal: AbortSignal.timeout(requestTimeoutMs) })
}
