import { createHash } from 'node:crypto'
import { Parser } from 'htmlparser2'
import PostalMime, { type Address } from 'postal-mime'
import { htmlToText, sanitizeEmailHtml, stripNul } from './sanitizeHtml.js'
import {
  InboundFailureError,
  type InboundLimits,
  type ParsedInboundAttachment,
  type ParsedInboundMessage,
} from './types.js'

const maxReferences = 50
const maxRecipients = 100
const messageIdPattern = /<[^<>\s]{1,994}>/g
const maxMessageIdBytes = 998
// biome-ignore lint/suspicious/noControlCharactersInRegex: header values are stripped of them
const controlCharacters = /[\u0000-\u0008\u000a-\u001f\u007f]/g
/** Appended to a body that was shortened; trusted text added after sanitization. */
export const INBOUND_TRUNCATION_MARKER = '[Message truncated]'
/**
 * sanitize-html (behind sanitizeEmailHtml and htmlToText) runs htmlparser2, whose open-element
 * stack costs O(depth) per tag: it is shifted on every push and pop and scanned for closing
 * tags (100 000 unclosed `<b>` take about a second per pass; `<b></x>` repeated under 1 MB took
 * over 30 seconds). Past these bounds the HTML is dropped and the text is extracted by a linear
 * scan instead; real email nests a few dozen levels.
 */
const maxHtmlNesting = 10_000
const maxHtmlParserWork = 60_000_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()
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
  if (raw.byteLength > limits.maxRawBytes) throw new InboundFailureError('raw_too_large')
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
    throw new InboundFailureError('parse_failed')
  }

  const from = firstMailbox(email.from)
  const envelopeFrom = clean(fallback.envelopeFrom ?? '', 320) || null
  const senderEmail = clean(from?.address ?? '', 320) || envelopeFrom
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
  const body = boundedBody(email.html, email.text, limits.maxBodyBytes, droppedAttachments)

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
    text: body.text,
    html: body.html,
    attachments,
    droppedAttachments,
    bodyTruncated: body.truncated,
  }
}

/**
 * Bounds both bodies to `maxBytes` of UTF-8 before any HTML work, so sanitizer cost is capped.
 * A shortened or degraded body keeps its content and gains a visible marker; dropped attachments
 * add a notice after it. A blank text part counts as absent, so it never hides the HTML's text.
 */
function boundedBody(
  rawHtml: string | undefined,
  rawText: string | undefined,
  maxBytes: number,
  droppedAttachments: number,
) {
  const htmlInput = rawHtml ? truncateUtf8(stripNul(rawHtml), maxBytes) : null
  const plainText = stripNul(rawText ?? '').trim()
  const textInput = plainText ? truncateUtf8(plainText, maxBytes) : null
  let truncated = Boolean(htmlInput?.truncated || textInput?.truncated)
  let html: string | null = null
  let derivedText: string | null = null
  if (htmlInput) {
    if (htmlParserWorkExceeded(htmlInput.value)) {
      truncated = true
      derivedText = linearText(htmlInput.value)
    } else {
      html = sanitizeEmailHtml(htmlInput.value).trim() || null
      if (!textInput) derivedText = htmlToText(htmlInput.value)
    }
  }
  let text = (textInput?.value ?? derivedText ?? '').trim()
  const notices: string[] = []
  if (truncated) notices.push(INBOUND_TRUNCATION_MARKER)
  if (droppedAttachments > 0) notices.push(droppedAttachmentsNotice(droppedAttachments))
  for (const notice of notices) {
    text = text ? `${text}\n\n${notice}` : notice
    if (html) html = `${html}<p>${notice}</p>`
  }
  return { html, text, truncated }
}

/** Trusted text, like the truncation marker; covers both the size and the count limit. */
function droppedAttachmentsNotice(count: number) {
  return count === 1
    ? '[1 attachment was not included because it exceeded the attachment limits]'
    : `[${count} attachments were not included because they exceeded the attachment limits]`
}

function truncateUtf8(value: string, maxBytes: number) {
  // A UTF-16 code unit never needs more than three UTF-8 bytes.
  if (value.length * 3 <= maxBytes) return { value, truncated: false }
  const bytes = encoder.encode(value)
  if (bytes.byteLength <= maxBytes) return { value, truncated: false }
  let end = maxBytes
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  return { value: decoder.decode(bytes.subarray(0, end)), truncated: true }
}

class HtmlParserWorkExceeded extends Error {}

/**
 * Runs the same htmlparser2 parser sanitize-html uses, with the same input and options, and
 * charges the current stack depth for every tag event and every element it pops, so the total
 * is an upper bound on its stack work. Stops as soon as a bound is passed.
 */
function htmlParserWorkExceeded(html: string) {
  let work = 0
  let observed = 0
  // Implied close events move the stack only when they popped an element: void elements and
  // the elements closed at the end of input leave it as it was. An explicit close pops, even
  // the element a stray `</p>` opens and closes within one tag event; the one exception is
  // `</br>`, which the parser turns into a void `<br>` without touching the stack.
  const parser = new Parser(
    {
      onclosetag: (name, isImplied) =>
        charge((!isImplied && name !== 'br') || stack.length < observed ? stack.length + 1 : 1),
    },
    { decodeEntities: true },
  )
  const stack = (parser as unknown as { stack: string[] }).stack
  const charge = (cost = stack.length + 1) => {
    work += cost
    observed = stack.length
    if (stack.length > maxHtmlNesting || work > maxHtmlParserWork)
      throw new HtmlParserWorkExceeded()
  }
  const onOpenTagName = parser.onopentagname.bind(parser)
  const onCloseTag = parser.onclosetag.bind(parser)
  const onSelfClosingTag = parser.onselfclosingtag.bind(parser)
  parser.onopentagname = (start, end) => {
    charge()
    onOpenTagName(start, end)
  }
  parser.onclosetag = (start, end) => {
    charge()
    onCloseTag(start, end)
  }
  parser.onselfclosingtag = (end) => {
    charge()
    onSelfClosingTag(end)
  }
  try {
    // sanitize-html applies this rewrite before parsing; the probe must see the same markup.
    parser.end(html.replaceAll('<![CDATA[', '<!&#91;CDATA['))
    return false
  } catch (error) {
    if (error instanceof HtmlParserWorkExceeded) return true
    throw error
  }
}

/** Drops everything between `<` and `>` in one pass; used only when HTML is not sanitized. */
function linearText(html: string) {
  let output = ''
  let inTag = false
  for (const character of html) {
    if (inTag) inTag = character !== '>'
    else if (character === '<') inTag = true
    else output += character
  }
  return output
    .replace(/&nbsp;/g, '\u00a0')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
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
  // Longer ids (non-ASCII ones reach three bytes a character) would not fit the btree index.
  return [...stripNul(value).matchAll(messageIdPattern)]
    .map(([id]) => id)
    .filter((id) => encoder.encode(id).byteLength <= maxMessageIdBytes)
}

function clean(value: string, maxLength: number) {
  // Control characters other than tab are never meaningful in a header value.
  // A cut inside a surrogate pair leaves a lone surrogate, which jsonb rejects.
  return value.replace(controlCharacters, '').trim().slice(0, maxLength).toWellFormed()
}

function filename(value: string | null, position: number) {
  const base =
    clean(value ?? '', 1_000)
      .split(/[\\/]/)
      .pop()
      ?.trim() ?? ''
  const safe = base.replace(/^\.+/, '').slice(0, 255).toWellFormed()
  return safe || `attachment-${position + 1}`
}

function contentId(value: string | undefined) {
  const id = clean(value ?? '', 1_000)
    .replace(/^<|>$/g, '')
    .trim()
  return id && id.length <= 255 ? id : null
}
