import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgPolicy,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { mailSchema } from './messages.js'

export type InboundEmailState = 'pending' | 'leased' | 'processed' | 'failed'
export type InboundEmailSource = 'webhook' | 'reconcile'

/**
 * Durable queue of received raw messages. The R2 object key is the dedupe key, so the webhook
 * and the reconcile job can both deliver the same object and only one row exists. Only the
 * inbound processor (transaction setting `mailflow.inbound_email`) can read or write it.
 */
export const inboundEmails = mailSchema
  .table(
    'inbound_email',
    {
      id: uuid('id').defaultRandom().primaryKey(),
      objectKey: text('object_key').notNull(),
      source: text('source').$type<InboundEmailSource>().notNull(),
      envelopeFrom: text('envelope_from'),
      envelopeTo: text('envelope_to'),
      receivedAt: timestamp('received_at', { withTimezone: true, precision: 3 }),
      size: bigint('size', { mode: 'number' }),
      state: text('state').$type<InboundEmailState>().default('pending').notNull(),
      attempts: integer('attempts').default(0).notNull(),
      // Start of the 24 hour retry window; reset when reconcile re-queues a transient failure.
      firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true, precision: 3 }),
      availableAt: timestamp('available_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      leaseToken: text('lease_token'),
      leaseUntil: timestamp('lease_until', { withTimezone: true, precision: 3 }),
      // A failure code only; never message content.
      lastError: text('last_error'),
      failureKind: text('failure_kind').$type<'transient' | 'permanent'>(),
      workspaceId: text('workspace_id'),
      messageId: uuid('message_id'),
      internetMessageId: text('internet_message_id'),
      droppedAttachments: integer('dropped_attachments').default(0).notNull(),
      // The stored body was shortened to INBOUND_MAX_BODY_BYTES or its HTML was dropped.
      bodyTruncated: boolean('body_truncated').default(false).notNull(),
      createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
      updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
        .defaultNow()
        .notNull(),
    },
    (table) => [
      uniqueIndex('inbound_email_object_key_idx').on(table.objectKey),
      index('inbound_email_ready_idx')
        .on(table.availableAt, table.id)
        .where(sql`${table.state} in ('pending', 'leased')`),
      check(
        'inbound_email_state_check',
        sql`${table.state} in ('pending', 'leased', 'processed', 'failed')`,
      ),
      check('inbound_email_source_check', sql`${table.source} in ('webhook', 'reconcile')`),
      check(
        'inbound_email_object_key_check',
        sql`${table.objectKey} ~ '^inbound/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]eml$'`,
      ),
      check('inbound_email_attempts_check', sql`${table.attempts} >= 0`),
      check(
        'inbound_email_failure_kind_check',
        sql`${table.failureKind} is null or ${table.failureKind} in ('transient', 'permanent')`,
      ),
      check(
        'inbound_email_lease_check',
        sql`(${table.state} = 'leased') = (${table.leaseToken} is not null and ${table.leaseUntil} is not null)`,
      ),
      pgPolicy('inbound_email_processor', {
        using: sql`current_setting('mailflow.inbound_email', true) = 'enabled'`,
        withCheck: sql`current_setting('mailflow.inbound_email', true) = 'enabled'`,
      }),
    ],
  )
  .enableRLS()
