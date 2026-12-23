import { z } from 'zod'
import type { EnabledInboundEmailConfig, InboundEmailConfig, InboundEmailService } from './types.js'

/** Cloudflare Email Routing accepts at most 25 MiB per message. */
export const MAX_INBOUND_RAW_BYTES = 25 * 1024 * 1024
/** Bounded by the mail.attachment size check. */
export const MAX_INBOUND_ATTACHMENT_BYTES = 10_000_000
/** Hostile but linear markup costs about a second per MB to sanitize; this keeps it near two. */
export const MAX_INBOUND_BODY_BYTES = 2_000_000

const flag = z.enum(['true', 'false']).default('false')
const integer = (minimum: number, maximum: number, fallback: number) =>
  z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.number().int().min(minimum).max(maximum))
    .optional()
    .transform((value) => value ?? fallback)

const hostname =
  /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

const secretSchema = z.object({
  INBOUND_WEBHOOK_SECRET: z
    .string()
    .min(32)
    .refine((value) => !/replace|change-?me|example/i.test(value)),
})

const enabledSchema = z.object({
  INBOUND_EMAIL_DOMAIN: z
    .string()
    .transform((value) => value.toLowerCase())
    .pipe(z.string().regex(hostname)),
  INBOUND_MAX_RAW_BYTES: integer(1024, MAX_INBOUND_RAW_BYTES, MAX_INBOUND_RAW_BYTES),
  INBOUND_MAX_ATTACHMENTS: integer(0, 100, 20),
  INBOUND_MAX_ATTACHMENT_BYTES: integer(1, MAX_INBOUND_ATTACHMENT_BYTES, 10_000_000),
  INBOUND_MAX_BODY_BYTES: integer(1024, MAX_INBOUND_BODY_BYTES, 1_000_000),
  INBOUND_ADDRESS_CHECKS_PER_MINUTE: integer(1, 100_000, 600),
  INBOUND_RECONCILE_INTERVAL_SECONDS: integer(60, 86_400, 600),
  INBOUND_RECONCILE_LOOKBACK_DAYS: integer(1, 31, 2),
})

/**
 * Inbound email is dark by default. Once enabled, the API and the worker refuse to start
 * unless every variable they use is present and valid; there are no default secrets. The
 * worker never receives the webhook secret: it only reads R2 and the database.
 */
export function loadInboundEmailConfig<Service extends InboundEmailService>(
  environment: Record<string, string | undefined>,
  service: Service,
): InboundEmailConfig<Service>
export function loadInboundEmailConfig(
  environment: Record<string, string | undefined>,
  service: InboundEmailService,
): InboundEmailConfig {
  const enabled = flag.safeParse(environment.INBOUND_EMAIL_ENABLED)
  if (!enabled.success) throw new Error('INBOUND_EMAIL_ENABLED must be true or false')
  if (enabled.data !== 'true') return { enabled: false }
  const schema = service === 'api' ? enabledSchema.extend(secretSchema.shape) : enabledSchema
  const parsed = schema.safeParse(environment)
  if (!parsed.success) {
    // Only variable names are reported; values (including the secret) never reach logs.
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))]
    throw new Error(`Invalid inbound email configuration: ${names.sort().join(', ')}`)
  }
  const config = parsed.data
  const shared: EnabledInboundEmailConfig = {
    enabled: true,
    domain: config.INBOUND_EMAIL_DOMAIN,
    limits: {
      maxRawBytes: config.INBOUND_MAX_RAW_BYTES,
      maxAttachmentCount: config.INBOUND_MAX_ATTACHMENTS,
      maxAttachmentBytes: config.INBOUND_MAX_ATTACHMENT_BYTES,
      maxBodyBytes: config.INBOUND_MAX_BODY_BYTES,
    },
    addressChecksPerMinute: config.INBOUND_ADDRESS_CHECKS_PER_MINUTE,
    reconcileIntervalMs: config.INBOUND_RECONCILE_INTERVAL_SECONDS * 1000,
    reconcileLookbackDays: config.INBOUND_RECONCILE_LOOKBACK_DAYS,
  }
  if (service === 'worker') return shared
  return { ...shared, webhookSecret: secretSchema.parse(environment).INBOUND_WEBHOOK_SECRET }
}
