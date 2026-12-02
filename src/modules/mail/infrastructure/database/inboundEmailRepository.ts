import type { MailClient } from '../../inbox/listMessages/types.js'
import { INBOUND_RETRY_WINDOW_MS } from '../../incoming/retryPolicy.js'
import type {
  InboundClient,
  InboundEnvelope,
  InboundFailureCode,
  InboundFailureKind,
  InboundJob,
  InboundPool,
  InboundRecipient,
  ParsedInboundMessage,
} from '../../incoming/types.js'
import { inWorkspaceTransaction } from './workspaceTransaction.js'

export type StoredInboundAttachment = {
  id: string
  position: number
  filename: string
  contentType: string
  contentId: string | null
  size: number
  sha256: string
  temporaryKey: string
  finalKey: string
}

export type InboundMessageRecord = {
  recipient: InboundRecipient
  messageId: string
  receivedAt: Date
  parsed: Omit<ParsedInboundMessage, 'attachments'>
  attachments: StoredInboundAttachment[]
}

export type InboundEmailRepository = ReturnType<typeof createInboundEmailRepository>

const leaseSeconds = 300
const enableProcessor = "select set_config('mailflow.inbound_email', 'enabled', true)"

class LeaseLostError extends Error {}

export function createInboundEmailRepository(pool: InboundPool) {
  async function inProcessorTransaction<T>(operation: (client: InboundClient) => Promise<T>) {
    const client = await pool.connect()
    let releaseError: Error | undefined
    try {
      await client.query('BEGIN')
      await client.query(enableProcessor)
      const result = await operation(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch (cleanupError) {
        releaseError = cleanupError instanceof Error ? cleanupError : new Error('Rollback failed')
      }
      throw error
    } finally {
      client.release(releaseError)
    }
  }

  return {
    /** Records a raw object once. A second delivery of the same key is a no-op. */
    enqueue: (objectKey: string, envelope: InboundEnvelope, source: 'webhook' | 'reconcile') =>
      inProcessorTransaction(async (client) => {
        const result = await client.query(
          `insert into mail.inbound_email
            (object_key, source, envelope_from, envelope_to, received_at, size)
          values ($1, $2, $3, $4, $5, $6)
          on conflict (object_key) do nothing returning id`,
          [
            objectKey,
            source,
            envelope.envelopeFrom,
            envelope.envelopeTo,
            envelope.receivedAt,
            envelope.size,
          ],
        )
        return result.rowCount === 1 ? ('queued' as const) : ('duplicate' as const)
      }),

    /**
     * Records every key not seen before and re-queues rows that failed only for transient
     * reasons (with a fresh retry window). Permanent failures stay failed.
     */
    enqueueMissing: async (objectKeys: string[]) => {
      if (objectKeys.length === 0) return { queued: 0, requeued: 0 }
      return inProcessorTransaction(async (client) => {
        const result = await client.query<{ inserted: boolean }>(
          `insert into mail.inbound_email (object_key, source)
          select key, 'reconcile' from unnest($1::text[]) as key
          on conflict (object_key) do update set state = 'pending', attempts = 0,
            first_attempt_at = null, available_at = now(), failure_kind = null,
            last_error = null, updated_at = now()
          where mail.inbound_email.state = 'failed'
            and mail.inbound_email.failure_kind = 'transient'
          returning (xmax = 0) as inserted`,
          [objectKeys],
        )
        const queued = result.rows.filter((row) => row.inserted).length
        return { queued, requeued: result.rows.length - queued }
      })
    },

    claim: () =>
      inProcessorTransaction(async (client) => {
        // A message that crashes its worker never reaches fail(); stop it after the window.
        await client.query(
          `update mail.inbound_email set state = 'failed', failure_kind = 'transient',
            last_error = coalesce(last_error, 'unexpected_error'),
            lease_token = null, lease_until = null, updated_at = now()
          where id in (select id from mail.inbound_email
            where state = 'leased' and lease_until <= now()
              and first_attempt_at <= now() - make_interval(secs => $1)
            limit 100 for update skip locked)`,
          [INBOUND_RETRY_WINDOW_MS / 1000],
        )
        const claimed = await client.query<{
          id: string
          object_key: string
          envelope_from: string | null
          envelope_to: string | null
          received_at: Date | null
          attempts: number
          first_attempt_at: Date
          lease_token: string
        }>(
          `update mail.inbound_email set state = 'leased', attempts = attempts + 1,
            first_attempt_at = coalesce(first_attempt_at, now()),
            lease_token = gen_random_uuid()::text,
            lease_until = now() + make_interval(secs => $1), updated_at = now()
          where id = (select id from mail.inbound_email
            where (state = 'pending' or (state = 'leased' and lease_until <= now()))
              and available_at <= now()
            order by available_at, id limit 1 for update skip locked)
          returning id, object_key, envelope_from, envelope_to, received_at, attempts,
            first_attempt_at, lease_token`,
          [leaseSeconds],
        )
        const row = claimed.rows[0]
        if (!row) return null
        return {
          id: row.id,
          objectKey: row.object_key,
          envelopeFrom: row.envelope_from,
          envelopeTo: row.envelope_to,
          receivedAt: row.received_at,
          attempts: row.attempts,
          firstAttemptAt: row.first_attempt_at,
          leaseToken: row.lease_token,
        } satisfies InboundJob
      }),

    /**
     * Persists the message, its attachments and the job result in one workspace transaction.
     * A repeated object or a Message-ID already stored in the workspace is a no-op that points
     * the job at the existing message.
     */
    store: async (job: InboundJob, record: InboundMessageRecord) => {
      const { recipient, parsed } = record
      try {
        return await inWorkspaceTransaction(pool, recipient.workspaceId, async (client) => {
          await client.query(enableProcessor)
          const { id: messageId, created } = await insertMessage(client, job.objectKey, record)
          if (created)
            for (const attachment of record.attachments) {
              await client.query(
                `insert into mail.attachment (id, user_id, workspace_id, filename, content_type,
                  size, sha256, status, temporary_key, final_key)
                values ($1, $2, $3, $4, $5, $6, $7, 'clean', $8, $9)`,
                [
                  attachment.id,
                  recipient.ownerId,
                  recipient.workspaceId,
                  attachment.filename,
                  attachment.contentType,
                  attachment.size,
                  attachment.sha256,
                  attachment.temporaryKey,
                  attachment.finalKey,
                ],
              )
              await client.query(
                `insert into mail.inbox_message_attachment
                  (workspace_id, user_id, message_id, attachment_id, position, content_id)
                values ($1, $2, $3, $4, $5, $6)`,
                [
                  recipient.workspaceId,
                  recipient.ownerId,
                  messageId,
                  attachment.id,
                  attachment.position,
                  attachment.contentId,
                ],
              )
            }
          const finished = await client.query(
            `update mail.inbound_email set state = 'processed', workspace_id = $3, message_id = $4,
              internet_message_id = $5, dropped_attachments = $6, body_truncated = $7,
              last_error = null, failure_kind = null,
              lease_token = null, lease_until = null, updated_at = now()
            where id = $1 and lease_token = $2 and state = 'leased'`,
            [
              job.id,
              job.leaseToken,
              recipient.workspaceId,
              messageId,
              parsed.internetMessageId,
              parsed.droppedAttachments,
              parsed.bodyTruncated,
            ],
          )
          if (finished.rowCount !== 1) throw new LeaseLostError()
          return created ? ('processed' as const) : ('duplicate' as const)
        })
      } catch (error) {
        if (error instanceof LeaseLostError) return 'lost' as const
        throw error
      }
    },

    /** Schedules the retry chosen by the retry policy, or fails the job when there is none. */
    fail: (
      job: InboundJob,
      code: InboundFailureCode,
      kind: InboundFailureKind,
      retryAt: Date | null,
    ) =>
      inProcessorTransaction(async (client) => {
        const result = await client.query<{ state: 'pending' | 'failed' }>(
          `update mail.inbound_email set
            state = case when $3::timestamptz is null then 'failed' else 'pending' end,
            available_at = coalesce($3::timestamptz, available_at),
            last_error = $4, failure_kind = $5,
            lease_token = null, lease_until = null, updated_at = now()
          where id = $1 and lease_token = $2 and state = 'leased' returning state`,
          [job.id, job.leaseToken, retryAt, code, kind],
        )
        return result.rows[0]?.state ?? 'lost'
      }),
  }
}

/**
 * Returns the stored message id and whether this call created it. The raw object key and the per-workspace Message-ID are both
 * unique: the same email delivered to two addresses of a workspace is stored once, and a later
 * message reusing a stored Message-ID is dropped instead of replacing or re-threading it.
 */
async function insertMessage(client: MailClient, objectKey: string, record: InboundMessageRecord) {
  const { recipient, parsed } = record
  const previous = await client.query<{ id: string }>(
    'select id from mail.message where workspace_id = $1 and inbound_object_key = $2',
    [recipient.workspaceId, objectKey],
  )
  if (previous.rows[0]) return { id: previous.rows[0].id, created: false }
  const threadId = await resolveThread(client, recipient.workspaceId, parsed.references)
  const inserted = await client.query<{ id: string }>(
    `insert into mail.message (workspace_id, id, sender_name, sender_email, "to", cc, bcc,
      html, subject, body, received_at, thread_id, internet_message_id, inbound_object_key)
    values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, '[]'::jsonb, $7, $8, $9, $10, $11, $12, $13)
    on conflict (workspace_id, internet_message_id) where internet_message_id is not null
    do nothing returning id`,
    [
      recipient.workspaceId,
      record.messageId,
      parsed.senderName,
      parsed.senderEmail,
      JSON.stringify(parsed.to),
      JSON.stringify(parsed.cc),
      parsed.html,
      parsed.subject,
      parsed.text,
      record.receivedAt,
      threadId ?? record.messageId,
      parsed.internetMessageId,
      objectKey,
    ],
  )
  if (inserted.rows[0]) return { id: inserted.rows[0].id, created: true }
  const existing = await client.query<{ id: string }>(
    'select id from mail.message where workspace_id = $1 and internet_message_id = $2',
    [recipient.workspaceId, parsed.internetMessageId],
  )
  if (!existing.rows[0]) throw new Error('Conflicting inbound message is not visible')
  return { id: existing.rows[0].id, created: false }
}

/**
 * In-Reply-To and References are untrusted. The lookup is always limited to the recipient's
 * workspace (explicit filter plus RLS), so a forged reference to another tenant's message
 * starts a new thread instead of joining it.
 */
async function resolveThread(client: MailClient, workspaceId: string, references: string[]) {
  if (!references.length) return null
  const result = await client.query<{ thread_id: string }>(
    `select coalesce(thread_id, id) as thread_id from mail.message
    where workspace_id = $1 and internet_message_id = any($2::text[])
    order by received_at desc, id desc limit 1`,
    [workspaceId, references],
  )
  return result.rows[0]?.thread_id ?? null
}
