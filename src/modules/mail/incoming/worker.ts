import { setTimeout as pause } from 'node:timers/promises'
import type { InboundDispatchResult } from './processor.js'
import type { ReconcileSummary } from './reconcile.js'

/**
 * Runs the inbound processor loop and the periodic R2 reconcile until the signal aborts.
 * Work is drained back to back; the loop pauses only when idle or after an unexpected error.
 */
export function startInboundEmailWorker({
  dispatch,
  reconcile,
  reconcileIntervalMs,
  signal,
  report,
  reportReconcile,
  idleDelayMs = 1_000,
}: {
  dispatch: () => Promise<InboundDispatchResult>
  reconcile: () => Promise<ReconcileSummary>
  reconcileIntervalMs: number
  signal: AbortSignal
  report: (result: InboundDispatchResult) => void
  /** Receives null when a reconcile run failed. */
  reportReconcile: (summary: ReconcileSummary | null) => void
  idleDelayMs?: number
}) {
  let reconciling: Promise<void> | undefined
  const tick = () => {
    if (signal.aborted || reconciling) return
    reconciling = reconcile()
      .then(reportReconcile, () => reportReconcile(null))
      .finally(() => {
        reconciling = undefined
      })
  }
  const interval = setInterval(tick, reconcileIntervalMs)
  interval.unref()
  queueMicrotask(tick)

  const loop = async () => {
    while (!signal.aborted) {
      let result: InboundDispatchResult
      try {
        result = await dispatch()
      } catch {
        result = { outcome: 'failed', failure: 'unexpected_error' }
      }
      report(result)
      if (result.outcome === 'idle' || (result.outcome === 'failed' && !result.jobId))
        await pause(idleDelayMs, undefined, { signal }).catch(() => {})
    }
    clearInterval(interval)
    await reconciling
  }

  return { completion: loop() }
}
