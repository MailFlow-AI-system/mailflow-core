import type { Pool, PoolClient } from 'pg'

export type InboundLimits = {
  maxRawBytes: number
  maxAttachmentCount: number
  maxAttachmentBytes: number
  /** UTF-8 bytes kept from each of the HTML and text bodies before any HTML work. */
  maxBodyBytes: number
}

/** Settings shared by the API and the worker service. */
export type EnabledInboundEmailConfig = {
  enabled: true
  domain: string
  limits: InboundLimits
  addressChecksPerMinute: number
  reconcileIntervalMs: number
  reconcileLookbackDays: number
}
export type InboundEmailService = 'api' | 'worker'
/** Only the API verifies webhook signatures, so only it holds the secret. */
export type InboundEmailConfig<Service extends InboundEmailService = InboundEmailService> =
  | { enabled: false }
  | (Service extends 'api'
      ? EnabledInboundEmailConfig & { webhookSecret: string }
      : EnabledInboundEmailConfig)

/** The workspace that owns an inbound address and the member that owns its stored files. */
export type InboundRecipient = { workspaceId: string; ownerId: string }
/** Resolves a validated address local part. Implemented by identityWorkspace. */
export type ResolveInboundRecipient = (localPart: string) => Promise<InboundRecipient | null>

/** Returns 0 when the request may continue, otherwise the seconds to wait. */
export type ConsumeRequestBudget = () => Promise<number>

export type InboundEnvelope = {
  envelopeFrom: string | null
  envelopeTo: string | null
  receivedAt: Date | null
  size: number | null
}

export type InboundNotification = {
  objectKey: string
  envelopeFrom: string
  envelopeTo: string
  receivedAt: string
  size: number
}

export type InboundPool = Pick<Pool, 'connect'>
export type InboundClient = PoolClient

export type StoredInboundObject = {
  bytes: Uint8Array
  size: number
  metadata: Partial<Record<'envelope-from' | 'envelope-to' | 'received-at', string>>
}

export type InboundObjectStorage = {
  /** Reads a raw message. Returns null when the object no longer exists. */
  readRaw: (key: string, maxBytes: number) => Promise<StoredInboundObject | null>
  /** Lists raw message keys below a prefix, one page at a time. */
  listRawKeys: (
    prefix: string,
    cursor?: string,
  ) => Promise<{ keys: string[]; nextCursor?: string | undefined }>
  /** Writes an immutable attachment object. */
  putAttachment: (key: string, bytes: Uint8Array, contentType: string) => Promise<void>
}

export type ParsedInboundAttachment = {
  filename: string
  contentType: string
  contentId: string | null
  bytes: Uint8Array
  sha256: string
}

export type ParsedInboundMessage = {
  internetMessageId: string | null
  references: string[]
  senderName: string
  senderEmail: string | null
  to: string[]
  cc: string[]
  subject: string
  text: string
  html: string | null
  attachments: ParsedInboundAttachment[]
  droppedAttachments: number
  /** The HTML or text body was shortened or the HTML was dropped; the text carries a marker. */
  bodyTruncated: boolean
}

export type InboundJob = {
  id: string
  objectKey: string
  envelopeFrom: string | null
  envelopeTo: string | null
  receivedAt: Date | null
  attempts: number
  firstAttemptAt: Date
  leaseToken: string
}

export type InboundOutcome = 'idle' | 'processed' | 'duplicate' | 'retry' | 'failed' | 'lost'

/** Error codes stored on failed jobs and logged. They never contain message content. */
export type InboundFailureCode =
  | 'object_missing'
  | 'raw_too_large'
  | 'recipient_invalid'
  | 'recipient_unknown'
  | 'parse_failed'
  | 'storage_error'
  | 'database_error'
  | 'unexpected_error'

export type InboundFailureKind = 'transient' | 'permanent'

/** A classified processing failure; retryPolicy decides whether its code is permanent. */
export class InboundFailureError extends Error {
  constructor(readonly code: InboundFailureCode) {
    super(code)
    this.name = 'InboundFailureError'
  }
}
