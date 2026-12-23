import { inboundObjectKeyPattern } from './inboundIds.js'
import type { InboundObjectStorage } from './types.js'

export type ReconcileSummary = { scanned: number; queued: number; requeued: number }

/**
 * R2 is the durable record. Lists the recent `inbound/yyyy/mm/dd/` prefixes (UTC, as written
 * by the Worker) and records every raw object the queue has not seen, so mail received while
 * the API was down is still processed. Recording an already known key is a no-op, except that a
 * row which failed only for transient reasons gets a fresh retry window. With the default
 * two-day lookback an object is re-queued at most once after its first 24 hours.
 */
export async function reconcileInboundObjects({
  storage,
  enqueueMissing,
  lookbackDays,
  now = new Date(),
  maxPagesPerDay = 20,
  onPageLimit = () => {},
}: {
  storage: Pick<InboundObjectStorage, 'listRawKeys'>
  enqueueMissing: (objectKeys: string[]) => Promise<{ queued: number; requeued: number }>
  lookbackDays: number
  now?: Date
  maxPagesPerDay?: number
  /** Called with a day prefix whose listing stopped at the page budget; later keys wait. */
  onPageLimit?: (prefix: string) => void
}): Promise<ReconcileSummary> {
  const summary = { scanned: 0, queued: 0, requeued: 0 }
  for (let day = 0; day < lookbackDays; day++) {
    const prefix = `inbound/${new Date(now.getTime() - day * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '/')}/`
    let cursor: string | undefined
    for (let page = 0; page < maxPagesPerDay; page++) {
      const result = await storage.listRawKeys(prefix, cursor)
      const keys = result.keys.filter((key) => inboundObjectKeyPattern.test(key))
      summary.scanned += keys.length
      if (keys.length) {
        const recorded = await enqueueMissing(keys)
        summary.queued += recorded.queued
        summary.requeued += recorded.requeued
      }
      cursor = result.nextCursor
      if (!cursor) break
    }
    if (cursor) onPageLimit(prefix)
  }
  return summary
}
