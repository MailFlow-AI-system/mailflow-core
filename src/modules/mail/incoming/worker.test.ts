import { describe, expect, it, vi } from 'vitest'
import type { InboundDispatchResult } from './processor.js'
import { startInboundEmailWorker } from './worker.js'

describe('inbound email worker', () => {
  it('drains work without pausing, reports failures and stops on abort', async () => {
    const controller = new AbortController()
    const results: (InboundDispatchResult | Error)[] = [
      { outcome: 'processed', jobId: 'a' },
      new Error('database unavailable'),
      { outcome: 'retry', jobId: 'b', failure: 'storage_error' },
    ]
    const dispatch = vi.fn(async () => {
      const next = results.shift()
      if (!next) {
        controller.abort()
        return { outcome: 'idle' as const }
      }
      if (next instanceof Error) throw next
      return next
    })
    const report = vi.fn()
    const worker = startInboundEmailWorker({
      dispatch,
      reconcile: async () => ({ scanned: 0, queued: 0, requeued: 0 }),
      reconcileIntervalMs: 60_000,
      signal: controller.signal,
      report,
      reportReconcile: () => {},
      idleDelayMs: 1,
    })
    await worker.completion
    expect(report.mock.calls.map(([result]) => result)).toEqual([
      { outcome: 'processed', jobId: 'a' },
      { outcome: 'failed', failure: 'unexpected_error' },
      { outcome: 'retry', jobId: 'b', failure: 'storage_error' },
      { outcome: 'idle' },
    ])
  })

  it('reconciles at start and on its interval without overlapping runs', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      let release: (() => void) | undefined
      const reconcile = vi.fn(
        () =>
          new Promise<{ scanned: number; queued: number; requeued: number }>((resolve) => {
            release = () => resolve({ scanned: 2, queued: 1, requeued: 0 })
          }),
      )
      const reportReconcile = vi.fn()
      const worker = startInboundEmailWorker({
        dispatch: async () => ({ outcome: 'idle' }),
        reconcile,
        reconcileIntervalMs: 1_000,
        signal: controller.signal,
        report: () => {},
        reportReconcile,
        idleDelayMs: 10_000,
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(reconcile).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(reconcile).toHaveBeenCalledTimes(1)
      release?.()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reportReconcile).toHaveBeenCalledWith({ scanned: 2, queued: 1, requeued: 0 })
      expect(reconcile).toHaveBeenCalledTimes(2)
      release?.()
      controller.abort()
      await vi.advanceTimersByTimeAsync(20_000)
      await worker.completion
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reconcile).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a failed reconcile without stopping the worker', async () => {
    const controller = new AbortController()
    const reportReconcile = vi.fn()
    const worker = startInboundEmailWorker({
      dispatch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        controller.abort()
        return { outcome: 'idle' }
      },
      reconcile: async () => {
        throw new Error('listing failed')
      },
      reconcileIntervalMs: 60_000,
      signal: controller.signal,
      report: () => {},
      reportReconcile,
      idleDelayMs: 1,
    })
    await worker.completion
    expect(reportReconcile).toHaveBeenCalledWith(null)
  })
})
