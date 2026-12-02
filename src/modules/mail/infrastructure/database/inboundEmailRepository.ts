import type { MailClient } from '../../inbox/listMessages/types.js'
import type {
  InboundClient,
  InboundEnvelope,
  InboundFailureCode,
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

    /** Records every key not seen before; returns how many were new. */
    enqueueMissing: (objectKeys: string[]) =>
      objectKeys.length === 0
        ? Promise.resolve(0)
        : inProcessorTransaction(async (client) => {
            const result = await client.query(
              `insert into mail.inbound_email (object_key, source)
              select key, 'reconcile' from unnest($1::text[]) as key
              on conflict (object_key) do nothing returning id`,
              [objectKeys],
            )
            return result.rowCount ?? 0
          }),

    claim: (maxAttempts: number) =>
      inProcessorTransaction(async (client) => {
        // A worker that crashed during its last attempt leaves an expired lease behind.
        await client.query(
          `update mail.inbound_email set state = 'failed',
            last_error = coalesce(last_error, 'unexpected_error'),
            lease_token = null, lease_until = null, updated_at = now()
          where id in (select id from mail.inbound_email
            where state = 'leased' and lease_until <= now() and attempts >= $1
            limit 100 for update skip locked)`,
          [maxAttempts],
        )
        const claimed = await client.query<{
          id: string
          object_key: string
          envelope_from: string | null
          envelope_to: string | null
          received_at: Date | null
          attempts: number
          lease_token: string
        }>(
          `update mail.inbound_email set state = 'leased', attempts = attempts + 1,
            lease_token = gen_random_uuid()::text,
            lease_until = now() + make_interval(secs => $2), updated_at = now()
          where id = (select id from mail.inbound_email
            where (state = 'pending' or (state = 'leased' and lease_until <= now()))
              and available_at <= now() and attempts < $1
            order by available_at, id limit 1 for update skip locked)
          returning id, object_key, envelope_from, envelope_to, received_at, attempts, lease_token`,
          [maxAttempts, leaseSeconds],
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
          leaseToken: row.lease_token,
        } satisfies InboundJob
      }),

    /**
     * Persists the message, its attachments and the job result in one workspace transaction.
     * The deterministic message id and the unique object key make a repeated delivery a no-op.
     */
    store: async (job: InboundJob, record: InboundMessageRecord) => {
      const { recipient, parsed } = record
      try {
        return await inWorkspaceTransaction(pool, recipient.workspaceId, async (client) => {
          await client.query(enableProcessor)
          const threadId = await resolveThread(client, recipient.workspaceId, parsed.references)
          const inserted = await client.query(
            `insert into mail.message (workspace_id, id, sender_name, sender_email, "to", cc, bcc,
              html, subject, body, received_at, thread_id, internet_message_id, inbound_object_key)
            values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, '[]'::jsonb, $7, $8, $9, $10, $11, $12, $13)
            on conflict do nothing returning id`,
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
              job.objectKey,
            ],
          )
          const created = inserted.rowCount === 1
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
                  record.messageId,
                  attachment.id,
                  attachment.position,
                  attachment.contentId,
                ],
              )
            }
          const finished = await client.query(
            `update mail.inbound_email set state = 'processed', workspace_id = $3, message_id = $4,
              internet_message_id = $5, dropped_attachments = $6, body_truncated = $7,
              last_error = null,
              lease_token = null, lease_until = null, updated_at = now()
            where id = $1 and lease_token = $2 and state = 'leased'`,
            [
              job.id,
              job.leaseToken,
              recipient.workspaceId,
              record.messageId,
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

    /** Schedules a retry with capped exponential backoff, or fails the job for good. */
    fail: (job: InboundJob, code: InboundFailureCode, permanent: boolean, maxAttempts: number) =>
      inProcessorTransaction(async (client) => {
        const result = await client.query<{ state: 'pending' | 'failed' }>(
          `update mail.inbound_email set
            state = case when $3 or attempts >= $4 then 'failed' else 'pending' end,
            available_at = now() + least(3600, 30 * power(2, greatest(attempts - 1, 0)))::int
              * interval '1 second',
            last_error = $5, lease_token = null, lease_until = null, updated_at = now()
          where id = $1 and lease_token = $2 and state = 'leased' returning state`,
          [job.id, job.leaseToken, permanent, maxAttempts, code],
        )
        return result.rows[0]?.state ?? 'lost'
      }),
  }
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
