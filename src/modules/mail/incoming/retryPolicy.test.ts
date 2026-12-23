import { describe, expect, it } from 'vitest'
import {
  INBOUND_OBJECT_MISSING_GRACE_MS,
  INBOUND_RETRY_WINDOW_MS,
  isPermanentFailure,
  planInboundRetry,
} from './retryPolicy.js'

const first = new Date('2026-12-01T10:00:00.000Z')
const at = (ms: number) => new Date(first.getTime() + ms)
const minute = 60_000
const hour = 60 * minute

describe('inbound retry policy', () => {
  it('backs off exponentially from 30 seconds and caps the delay at one hour', () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8, 20].map((attempts) => {
      const retryAt = planInboundRetry({ attempts, firstAttemptAt: first, now: first })
      return retryAt ? (retryAt.getTime() - first.getTime()) / 1000 : null
    })
    expect(delays).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600])
  })

  it('keeps retrying until 24 hours after the first attempt, then gives up', () => {
    expect(INBOUND_RETRY_WINDOW_MS).toBe(24 * hour)
    expect(
      planInboundRetry({ attempts: 30, firstAttemptAt: first, now: at(24 * hour - 1) }),
    ).toEqual(at(24 * hour - 1 + hour))
    expect(planInboundRetry({ attempts: 30, firstAttemptAt: first, now: at(24 * hour) })).toBeNull()
  })

  it('schedules a failing message for at least 24 hours with at most one hour between tries', () => {
    let now = first
    let attempts = 1
    const gaps: number[] = []
    for (;;) {
      const retryAt = planInboundRetry({ attempts, firstAttemptAt: first, now })
      if (!retryAt) break
      gaps.push(retryAt.getTime() - now.getTime())
      now = retryAt
      attempts++
    }
    expect(now.getTime() - first.getTime()).toBeGreaterThanOrEqual(24 * hour)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(hour)
    expect(attempts).toBeGreaterThan(20)
  })

  it('classifies permanent and transient failures', () => {
    for (const code of [
      'recipient_invalid',
      'recipient_unknown',
      'parse_failed',
      'raw_too_large',
    ] as const)
      expect(isPermanentFailure(code, first, at(1))).toBe(true)
    for (const code of ['storage_error', 'database_error', 'unexpected_error'] as const)
      expect(isPermanentFailure(code, first, at(23 * hour))).toBe(false)
  })

  it('treats a missing object as transient only during the first minutes', () => {
    expect(INBOUND_OBJECT_MISSING_GRACE_MS).toBe(15 * minute)
    expect(isPermanentFailure('object_missing', first, at(15 * minute - 1))).toBe(false)
    expect(isPermanentFailure('object_missing', first, at(15 * minute))).toBe(true)
  })
})
