import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { problemDetailsResponse } from '#shared/http/problemDetails'
import {
  type AddressCheckResponse,
  addressCheckRequestSchema,
  inboundNotificationSchema,
} from './contract.js'
import { parseInboundRecipient } from './recipient.js'
import {
  INBOUND_SIGNATURE_HEADER,
  INBOUND_TIMESTAMP_HEADER,
  verifyInboundRequest,
} from './signature.js'
import type { ConsumeRequestBudget, InboundEnvelope, ResolveInboundRecipient } from './types.js'

export const INBOUND_ROUTES = {
  addressCheck: '/internal/inbound-email/v1/address-check',
  messages: '/internal/inbound-email/v1/messages',
} as const

export type InboundEmailRouteDependencies = {
  secret: string
  domain: string
  resolveRecipient: ResolveInboundRecipient
  consumeBudget: ConsumeRequestBudget
  enqueue: (
    objectKey: string,
    envelope: InboundEnvelope,
    source: 'webhook',
  ) => Promise<'queued' | 'duplicate'>
}

type InboundEnvironment = { Variables: { inboundBody: Uint8Array } }

/**
 * Machine-to-machine routes for the Cloudflare Email Worker. They sit outside the session and
 * workspace surface: the only credential is the HMAC over the raw body and timestamp.
 */
export function createInboundEmailRoutes({
  secret,
  domain,
  resolveRecipient,
  consumeBudget,
  enqueue,
}: InboundEmailRouteDependencies) {
  const app = new Hono<InboundEnvironment>()
  const invalid = (c: Parameters<typeof problemDetailsResponse>[0]) =>
    problemDetailsResponse(c, {
      status: 400,
      title: 'Bad Request',
      code: 'invalid_inbound_request',
      detail: 'The inbound request body is invalid.',
    })

  app.use(
    '/internal/inbound-email/*',
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (c) =>
        problemDetailsResponse(c, {
          status: 413,
          title: 'Payload Too Large',
          code: 'inbound_request_too_large',
          detail: 'The inbound request body is too large.',
        }),
    }),
    async (c, next) => {
      const body = new Uint8Array(await c.req.arrayBuffer())
      const valid = verifyInboundRequest({
        secret,
        body,
        timestamp: c.req.header(INBOUND_TIMESTAMP_HEADER),
        signature: c.req.header(INBOUND_SIGNATURE_HEADER),
      })
      if (!valid)
        return problemDetailsResponse(c, {
          status: 401,
          title: 'Unauthorized',
          code: 'invalid_signature',
          detail: 'The request signature is missing, invalid or expired.',
        })
      c.set('inboundBody', body)
      await next()
    },
  )

  app.post(INBOUND_ROUTES.addressCheck, async (c) => {
    const request = addressCheckRequestSchema.safeParse(readJson(c.get('inboundBody')))
    if (!request.success) return invalid(c)
    const slug = parseInboundRecipient(request.data.recipient, domain)
    // Always one directory lookup, whatever the address looks like.
    const accept = Boolean((await resolveRecipient(slug ?? '')) && slug)
    // Only rejections spend the budget, so a burst of unknown addresses can never delay mail
    // for real recipients. The throttled answer carries no detail about the address.
    const wait = accept ? 0 : await consumeBudget()
    if (wait) {
      c.header('Retry-After', String(wait))
      return problemDetailsResponse(c, {
        status: 429,
        title: 'Too Many Requests',
        code: 'inbound_address_check_rate_limited',
        detail: 'Too many address checks. Retry later.',
      })
    }
    c.header('Cache-Control', 'no-store')
    return c.json({ accept } satisfies AddressCheckResponse, 200)
  })

  app.post(INBOUND_ROUTES.messages, async (c) => {
    const request = inboundNotificationSchema.safeParse(readJson(c.get('inboundBody')))
    if (!request.success) return invalid(c)
    const notification = request.data
    const status = await enqueue(
      notification.objectKey,
      {
        envelopeFrom: notification.envelopeFrom || null,
        envelopeTo: notification.envelopeTo,
        receivedAt: new Date(notification.receivedAt),
        size: notification.size,
      },
      'webhook',
    )
    return c.json({ status }, 202)
  })

  return app
}

function readJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    return undefined
  }
}
