import {
  assertInboundRecipientDatabaseRole,
  createInboundRecipientResolver,
  startIdentityWorkspaceWorker,
} from '#modules/identityWorkspace'
import {
  assertMailDatabaseRole,
  createInboundObjectStorage,
  loadInboundEmailConfig,
  startInboundEmailRuntime,
} from '#modules/mail'
import { loadConfig } from '#shared/config/env'
import { createDatabase } from '#shared/database/client'
import { createLogger, shutdownLogger } from '#shared/logging/logger'
import { startObservability } from '#shared/observability/observability'
import { createWorkerLifecycleMetrics } from '#shared/observability/workerMetrics'
import { waitForShutdown } from '#shared/runtime/waitForShutdown'

const config = loadConfig(process.env)
// Fails before any connection when inbound email is enabled but misconfigured.
const inboundEmail = loadInboundEmailConfig(process.env, 'worker')
const telemetry = await startObservability(config, 'mailflow-core-worker')
const logger = createLogger(config, telemetry.serviceName)
const database = createDatabase(config.databaseUrl, logger)
const workerMetrics = createWorkerLifecycleMetrics(telemetry.meter)
const controller = new AbortController()
const delivery = await startIdentityWorkspaceWorker({
  environment: process.env,
  pool: database.pool,
  signal: controller.signal,
  report: (outcome) => {
    if (outcome === 'failed')
      logger.error({ operation: 'onboarding-email' }, 'Onboarding delivery failed')
    else if (outcome !== 'idle')
      logger.info({ outcome, operation: 'onboarding-email' }, 'Onboarding delivery processed')
  },
})

let inbound: { completion: Promise<void> } | undefined
if (inboundEmail.enabled) {
  await assertMailDatabaseRole(database.pool)
  await assertInboundRecipientDatabaseRole(database.pool)
  inbound = startInboundEmailRuntime({
    config: inboundEmail,
    pool: database.pool,
    storage: createInboundObjectStorage(process.env),
    resolveRecipient: createInboundRecipientResolver(database.pool),
    signal: controller.signal,
    // Logs carry ids, outcomes and failure codes only; never addresses, subjects or bodies.
    report: ({ outcome, jobId, attempt, failure }) => {
      if (outcome === 'idle') return
      const fields = { operation: 'inbound-email', outcome, inboundId: jobId, attempt, failure }
      if (outcome === 'failed') logger.error(fields, 'Inbound email failed')
      else if (outcome === 'retry' || outcome === 'lost')
        logger.warn(fields, 'Inbound email will be retried')
      else logger.info(fields, 'Inbound email processed')
    },
    reportReconcile: (summary) => {
      if (summary) logger.info({ operation: 'inbound-reconcile', ...summary }, 'Inbound reconcile')
      else logger.error({ operation: 'inbound-reconcile' }, 'Inbound reconcile failed')
    },
    reportReconcilePageLimit: (prefix) =>
      logger.warn(
        { operation: 'inbound-reconcile', prefix },
        'Inbound reconcile stopped at its page limit; later keys under this prefix are not checked',
      ),
  })
}

workerMetrics.started()
logger.info(
  { onboardingDelivery: delivery.enabled, inboundEmail: inboundEmail.enabled },
  'Worker started',
)

const signal = await waitForShutdown()
logger.info({ signal }, 'Worker shutdown started')

try {
  controller.abort()
  await delivery.completion
  await inbound?.completion
  await database.pool.end()
} finally {
  workerMetrics.stopped()
  logger.info('Worker shutdown completed')
  await shutdownLogger(logger)
  await telemetry.shutdown()
}
