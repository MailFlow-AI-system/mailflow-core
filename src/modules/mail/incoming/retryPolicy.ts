import type { InboundFailureCode } from './types.js'

/** Accepted mail keeps retrying transient failures for a day from its first attempt. */
export const INBOUND_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000
export const INBOUND_RETRY_BASE_DELAY_MS = 30_000
export const INBOUND_RETRY_MAX_DELAY_MS = 60 * 60 * 1000
/** A just-written object may not be listed or readable yet; after this it is really gone. */
export const INBOUND_OBJECT_MISSING_GRACE_MS = 15 * 60 * 1000

const permanentCodes = new Set<InboundFailureCode>([
  'recipient_invalid',
  'recipient_unknown',
  'parse_failed',
  'raw_too_large',
])

export function isPermanentFailure(code: InboundFailureCode, firstAttemptAt: Date, now: Date) {
  if (code === 'object_missing')
    return now.getTime() - firstAttemptAt.getTime() >= INBOUND_OBJECT_MISSING_GRACE_MS
  return permanentCodes.has(code)
}

/**
 * Next attempt after a transient failure: 30 s doubling per attempt, at most one hour apart.
 * Returns null once the retry window since the first attempt has elapsed.
 */
export function planInboundRetry({
  attempts,
  firstAttemptAt,
  now,
  windowMs = INBOUND_RETRY_WINDOW_MS,
}: {
  attempts: number
  firstAttemptAt: Date
  now: Date
  windowMs?: number
}) {
  if (now.getTime() - firstAttemptAt.getTime() >= windowMs) return null
  const exponent = Math.min(Math.max(attempts - 1, 0), 30)
  const delay = Math.min(INBOUND_RETRY_MAX_DELAY_MS, INBOUND_RETRY_BASE_DELAY_MS * 2 ** exponent)
  return new Date(now.getTime() + delay)
}
