import { finalAttachmentKey, temporaryAttachmentKey } from '../attachments/attachmentKeys.js'
import type {
  InboundEmailRepository,
  StoredInboundAttachment,
} from '../infrastructure/database/inboundEmailRepository.js'
import { inboundUuid } from './inboundIds.js'
import { parseInboundMessage } from './parseMessage.js'
import { parseInboundRecipient } from './recipient.js'
import {
  type InboundFailureCode,
  type InboundLimits,
  type InboundObjectStorage,
  type InboundOutcome,
  InboundPermanentError,
  type ResolveInboundRecipient,
} from './types.js'

export const INBOUND_MAX_ATTEMPTS = 8

export type InboundDispatchResult = {
  outcome: InboundOutcome
  jobId?: string
  attempt?: number
  failure?: InboundFailureCode
}

export type InboundProcessorDependencies = {
  repository: Pick<InboundEmailRepository, 'claim' | 'store' | 'fail'>
  storage: Pick<InboundObjectStorage, 'readRaw' | 'putAttachment'>
  resolveRecipient: ResolveInboundRecipient
  domain: string
  limits: InboundLimits
  maxAttempts?: number
}

/**
 * Processes one queued raw message: R2 → parse → recipient workspace → attachments → message.
 * No database transaction is held while reading or writing objects. Attachment keys and the
 * message id derive from the object key, so retries overwrite instead of duplicating.
 */
export function createInboundProcessor({
  repository,
  storage,
  resolveRecipient,
  domain,
  limits,
  maxAttempts = INBOUND_MAX_ATTEMPTS,
}: InboundProcessorDependencies) {
  return async (): Promise<InboundDispatchResult> => {
    const job = await repository.claim(maxAttempts)
    if (!job) return { outcome: 'idle' }
    const base = { jobId: job.id, attempt: job.attempts }
    try {
      const stored = await storage.readRaw(job.objectKey, limits.maxRawBytes)
      if (!stored) throw new InboundPermanentError('object_missing')
      const envelopeTo = job.envelopeTo ?? stored.metadata['envelope-to'] ?? ''
      const slug = parseInboundRecipient(envelopeTo, domain)
      if (!slug) throw new InboundPermanentError('recipient_invalid')
      const recipient = await resolveRecipient(slug)
      if (!recipient) throw new InboundPermanentError('recipient_unknown')
      const parsed = await parseInboundMessage(stored.bytes, limits, {
        envelopeFrom: job.envelopeFrom ?? stored.metadata['envelope-from'] ?? null,
      })
      const context = { workspaceId: recipient.workspaceId, userId: recipient.ownerId }
      const attachments: StoredInboundAttachment[] = []
      for (const [position, attachment] of parsed.attachments.entries()) {
        const id = inboundUuid('attachment', job.objectKey, position)
        const version = inboundUuid(
          'attachment-version',
          job.objectKey,
          position,
          attachment.sha256,
        )
        const finalKey = finalAttachmentKey(context, id, version)
        await storage.putAttachment(finalKey, attachment.bytes, attachment.contentType)
        attachments.push({
          id,
          position,
          filename: attachment.filename,
          contentType: attachment.contentType,
          contentId: attachment.contentId,
          size: attachment.bytes.byteLength,
          sha256: attachment.sha256,
          temporaryKey: temporaryAttachmentKey(context, id),
          finalKey,
        })
      }
      const { attachments: _bytes, ...message } = parsed
      const outcome = await repository.store(job, {
        recipient,
        messageId: inboundUuid('message', job.objectKey),
        receivedAt: job.receivedAt ?? receivedAt(stored.metadata['received-at']) ?? new Date(),
        parsed: message,
        attachments,
      })
      return { outcome, ...base }
    } catch (error) {
      const permanent = error instanceof InboundPermanentError
      const failure: InboundFailureCode = permanent ? error.code : classify(error)
      const state = await repository.fail(job, failure, permanent, maxAttempts)
      return {
        outcome: state === 'failed' ? 'failed' : state === 'pending' ? 'retry' : 'lost',
        failure,
        ...base,
      }
    }
  }
}

function receivedAt(value: string | undefined) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function classify(error: unknown): InboundFailureCode {
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string')
    if (/^[0-9A-Z]{5}$/.test(error.code))
      // PostgreSQL SQLSTATE codes are five characters.
      return 'database_error'
  if (typeof error === 'object' && error && '$metadata' in error) return 'storage_error'
  return 'unexpected_error'
}
