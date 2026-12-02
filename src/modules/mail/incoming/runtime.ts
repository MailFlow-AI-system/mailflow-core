import { createInboundEmailRepository } from '../infrastructure/database/inboundEmailRepository.js'
import { createInboundProcessor, type InboundDispatchResult } from './processor.js'
import { type ReconcileSummary, reconcileInboundObjects } from './reconcile.js'
import type {
  EnabledInboundEmailConfig,
  InboundObjectStorage,
  InboundPool,
  ResolveInboundRecipient,
} from './types.js'
import { startInboundEmailWorker } from './worker.js'

/** Wires the queue, processor and reconcile job for the worker entrypoint. */
export function startInboundEmailRuntime({
  config,
  pool,
  storage,
  resolveRecipient,
  signal,
  report,
  reportReconcile,
  reportReconcilePageLimit,
}: {
  config: EnabledInboundEmailConfig
  pool: InboundPool
  storage: InboundObjectStorage
  resolveRecipient: ResolveInboundRecipient
  signal: AbortSignal
  report: (result: InboundDispatchResult) => void
  reportReconcile: (summary: ReconcileSummary | null) => void
  reportReconcilePageLimit: (prefix: string) => void
}) {
  const repository = createInboundEmailRepository(pool)
  return startInboundEmailWorker({
    dispatch: createInboundProcessor({
      repository,
      storage,
      resolveRecipient,
      domain: config.domain,
      limits: config.limits,
    }),
    reconcile: () =>
      reconcileInboundObjects({
        storage,
        enqueueMissing: repository.enqueueMissing,
        lookbackDays: config.reconcileLookbackDays,
        onPageLimit: reportReconcilePageLimit,
      }),
    reconcileIntervalMs: config.reconcileIntervalMs,
    signal,
    report,
    reportReconcile,
  })
}
