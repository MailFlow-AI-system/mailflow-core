import { serve } from '@hono/node-server'
import {
  assertInboundRecipientDatabaseRole,
  createIdentityWorkspaceRuntime,
  createInboundRecipientResolver,
  createRequestBudget,
} from '#modules/identityWorkspace'
import {
  assertMailDatabaseRole,
  cleanupAttachments,
  cleanupOrphanObjects,
  createAttachmentRepository,
  createAttachmentService,
  createDraftRepository,
  createInboundEmailRepository,
  createLabelRepository,
  createMailMessageRepository,
  createObjectStorage,
  createOutgoingRepository,
  createResendDelivery,
  loadInboundEmailConfig,
  startAttachmentCleanupScheduler,
} from '#modules/mail'
import { loadConfig } from '#shared/config/env'
import { createDatabase } from '#shared/database/client'
import { createLogger, shutdownLogger } from '#shared/logging/logger'
import { startObservability } from '#shared/observability/observability'
import { waitForShutdown } from '#shared/runtime/waitForShutdown'
import { createApp } from '../app.js'

const config = loadConfig(process.env)
// Fails before any connection when inbound email is enabled but misconfigured.
const inboundEmail = loadInboundEmailConfig(process.env, 'api')
const telemetry = await startObservability(config, 'mailflow-core-api')
const logger = createLogger(config, telemetry.serviceName)
const database = createDatabase(config.databaseUrl, logger)
const identityWorkspace = await createIdentityWorkspaceRuntime({
  environment: process.env,
  pool: database.pool,
  database: database.database,
  reportEmailDeliveryFailure: (operation) =>
    logger.error({ operation }, 'Account email delivery failed'),
})
if (identityWorkspace.workspaces || inboundEmail.enabled)
  await assertMailDatabaseRole(database.pool)
if (inboundEmail.enabled) await assertInboundRecipientDatabaseRole(database.pool)
const attachmentRepository = createAttachmentRepository(database.database)
const objectStorage = createObjectStorage(process.env)
const attachments = createAttachmentService({
  repository: attachmentRepository,
  storage: objectStorage,
})
const outgoingRepository = createOutgoingRepository(database.database)
const drafts = createDraftRepository(database.pool)
const app = createApp({
  config,
  logger,
  observability: telemetry,
  checkDatabase: database.check,
  ...identityWorkspace,
  mailRepository: createMailMessageRepository(database.pool),
  labels: createLabelRepository(database.pool),
  drafts,
  attachments,
  outgoingMail: {
    drafts,
    repository: outgoingRepository,
    deliver: createResendDelivery(process.env),
    ...(process.env.RESEND_FROM_EMAIL ? { senderEmail: process.env.RESEND_FROM_EMAIL } : {}),
    resolveAttachments: attachments.resolveReferences,
  },
  ...(inboundEmail.enabled
    ? {
        inboundEmail: {
          secret: inboundEmail.webhookSecret,
          domain: inboundEmail.domain,
          resolveRecipient: createInboundRecipientResolver(database.pool),
          consumeBudget: createRequestBudget(
            database.pool,
            'inbound-email:address-check-rejections',
            inboundEmail.addressChecksPerMinute,
          ),
          enqueue: createInboundEmailRepository(database.pool).enqueue,
        },
      }
    : {}),
})

const server = serve({
  fetch: app.fetch,
  hostname: config.host,
  port: config.port,
})

logger.info(
  { host: config.host, port: config.port, inboundEmail: inboundEmail.enabled },
  'API started',
)
const stopAttachmentCleanup = startAttachmentCleanupScheduler({
  cleanupBatch: async () => {
    await outgoingRepository.cleanupAbandoned()
    return cleanupAttachments(attachmentRepository, objectStorage)
  },
  cleanupPage: (cursor) => cleanupOrphanObjects(attachmentRepository, objectStorage, cursor),
  reportSummary: (summary) => logger.info(summary, 'Attachment cleanup completed'),
  reportFailure: (phase) => logger.error({ phase }, 'Attachment cleanup failed'),
})

const signal = await waitForShutdown()
logger.info({ signal }, 'API shutdown started')
const cleanupStopped = stopAttachmentCleanup()

const forceShutdown = setTimeout(() => {
  logger.warn('API graceful shutdown timed out')
  if ('closeAllConnections' in server) {
    server.closeAllConnections()
  }
}, 10_000)
forceShutdown.unref()

try {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error)
        return
      }

      resolve()
    })
  })
} finally {
  clearTimeout(forceShutdown)
  await cleanupStopped
  await database.pool.end()
  logger.info('API shutdown completed')
  await shutdownLogger(logger)
  await telemetry.shutdown()
}
