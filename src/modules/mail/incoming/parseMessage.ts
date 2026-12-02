import { createHash } from 'node:crypto'
import PostalMime, { type Address } from 'postal-mime'
import { htmlToText, sanitizeEmailHtml, stripNul } from './sanitizeHtml.js'
import {
  type InboundLimits,
  InboundPermanentError,
  type ParsedInboundAttachment,
  type ParsedInboundMessage,
} from './types.js'

const maxReferences = 50
const maxRecipients = 100
const messageIdPattern = /<[^<>\s]{1,994}>/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: header values are stripped of them
const controlCharacters = /[\u0000-\u0008\u000a-\u001f\u007f]/g
const contentTypePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/

/**
 * Parses an untrusted raw message. Over-limit attachments are dropped (and counted) so the
 * message itself still reaches the inbox; an unparseable or oversized message fails
 * permanently. Header values are bounded and stripped of NUL before they are stored.
 */
export async function parseInboundMessage(
  raw: Uint8Array,
  limits: InboundLimits,
  fallback: { envelopeFrom?: string | null } = {},
): Promise<ParsedInboundMessage> {
  if (raw.byteLength > limits.maxRawBytes) throw new InboundPermanentError('raw_too_large')
  let email: Awaited<ReturnType<typeof PostalMime.parse>>
  try {
    email = await PostalMime.parse(raw, {
      attachmentEncoding: 'arraybuffer',
      maxNestingDepth: 50,
      maxHeadersSize: 1024 * 1024,
      maxPartCount: 1_000,
      maxRfc822NestingDepth: 3,
      maxForwardedAddresses: 1_000,
    })
  } catch {
    throw new InboundPermanentError('parse_failed')
  }

  const from = firstMailbox(email.from)
  const envelopeFrom = clean(fallback.envelopeFrom ?? '', 320) || null
  const senderEmail = clean(from?.address ?? '', 320) || envelopeFrom
  const html = email.html ? sanitizeEmailHtml(email.html).trim() || null : null
  const attachments: ParsedInboundAttachment[] = []
  let droppedAttachments = 0
  for (const part of email.attachments) {
    const bytes =
      typeof part.content === 'string'
        ? new TextEncoder().encode(part.content)
        : new Uint8Array(part.content)
    if (
      attachments.length >= limits.maxAttachmentCount ||
      bytes.byteLength > limits.maxAttachmentBytes
    ) {
      droppedAttachments++
      continue
    }
    attachments.push({
      filename: filename(part.filename, attachments.length),
      contentType: contentTypePattern.test(part.mimeType.toLowerCase())
        ? part.mimeType.toLowerCase()
        : 'application/octet-stream',
      contentId: contentId(part.contentId),
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
  }

  return {
    internetMessageId: messageIds(email.messageId ?? '')[0] ?? null,
    references: [
      ...new Set([
        ...messageIds(email.inReplyTo ?? ''),
        ...messageIds(email.references ?? '').reverse(),
      ]),
    ].slice(0, maxReferences),
    senderName: clean(from?.name ?? '', 320) || senderEmail || '',
    senderEmail,
    to: addresses(email.to),
    cc: addresses(email.cc),
    subject: clean(email.subject ?? '', 2_000),
    text: stripNul(email.text ?? (email.html ? htmlToText(email.html) : '')).trim(),
    html,
    attachments,
    droppedAttachments,
  }
}

function firstMailbox(address: Address | undefined) {
  if (!address) return undefined
  return address.group ? address.group[0] : address
}

function addresses(list: Address[] | undefined) {
  return (list ?? [])
    .flatMap((address) => (address.group ? address.group : [address]))
    .map((mailbox) => clean(mailbox.address, 320))
    .filter(Boolean)
    .slice(0, maxRecipients)
}

function messageIds(value: string) {
  return [...stripNul(value).matchAll(messageIdPattern)].map(([id]) => id)
}

function clean(value: string, maxLength: number) {
  // Control characters other than tab are never meaningful in a header value.
  return value.replace(controlCharacters, '').trim().slice(0, maxLength)
}

function filename(value: string | null, position: number) {
  const base =
    clean(value ?? '', 1_000)
      .split(/[\\/]/)
      .pop()
      ?.trim() ?? ''
  const safe = base.replace(/^\.+/, '').slice(0, 255)
  return safe || `attachment-${position + 1}`
}

function contentId(value: string | undefined) {
  const id = clean(value ?? '', 1_000)
    .replace(/^<|>$/g, '')
    .trim()
  return id && id.length <= 255 ? id : null
}
