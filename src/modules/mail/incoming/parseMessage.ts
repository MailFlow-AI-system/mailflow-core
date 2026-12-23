import { createHash } from 'node:crypto'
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
// biome-ignore lint/suspicious/noControlCharactersInRegex: header values are stripped of them
const controlCharacters = /[\u0000-\u0008\u000a-\u001f\u007f]/g
/** Appended to a body that was shortened; trusted text added after sanitization. */
export const INBOUND_TRUNCATION_MARKER = '[Message truncated]'
/**
 * htmlParserWorkExceeded mirrors the open-element stack of htmlparser2, the parser behind
 * sanitize-html and html-to-text. Its cost grows with stack depth and with the stack scans it
 * runs for closing tags, which cover the whole stack when nothing matches (100 000 unclosed
 * `<b>` take about a second per pass; `<b></x>` repeated under 1 MB took over 30 seconds).
 * Past either bound the HTML is dropped and the text is extracted by a linear scan instead;
 * real email nests a few dozen levels.
 */
const maxHtmlNesting = 10_000
const maxHtmlParserWork = 20_000_000
const htmlVoidElements = new Set(
  'area base basefont br col command embed frame hr img input isindex keygen link meta param source track wbr'.split(
    ' ',
  ),
)
const pTag = new Set(['p'])
const formTags = new Set([
  'input',
  'option',
  'optgroup',
  'select',
  'button',
  'datalist',
  'textarea',
])
const ddtTags = new Set(['dd', 'dt'])
const rtpTags = new Set(['rt', 'rp'])
const tableSectionTags = new Set(['thead', 'tbody'])
/** Implied closes that htmlparser2 8 (html-to-text) and 12 (sanitize-html) both apply. */
const openImpliesClose = new Map<string, Set<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['body', new Set(['head', 'link', 'script'])],
  ['li', new Set(['li'])],
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', ddtTags],
  ['dt', ddtTags],
  ['rt', rtpTags],
  ['rp', rtpTags],
  ['tbody', tableSectionTags],
  ['tfoot', tableSectionTags],
  ...['select', 'input', 'output', 'button', 'datalist', 'textarea'].map(
    (name) => [name, formTags] as const,
  ),
  ...'p h1 h2 h3 h4 h5 h6 address article aside blockquote details div dl fieldset figcaption figure footer form header hr main nav ol pre section table ul'
    .split(' ')
    .map((name) => [name, pTag] as const),
])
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
  const body = boundedBody(email.html, email.text, limits.maxBodyBytes)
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
    text: body.text,
    html: body.html,
    attachments,
    droppedAttachments,
    bodyTruncated: body.truncated,
  }
}

/**
 * Bounds both bodies to `maxBytes` of UTF-8 before any HTML work, so sanitizer cost is capped.
 * A shortened or degraded body keeps its content and gains a visible marker.
 */
function boundedBody(rawHtml: string | undefined, rawText: string | undefined, maxBytes: number) {
  const htmlInput = rawHtml ? truncateUtf8(stripNul(rawHtml), maxBytes) : null
  const textInput = rawText ? truncateUtf8(stripNul(rawText), maxBytes) : null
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
  if (truncated) {
    text = text ? `${text}\n\n${INBOUND_TRUNCATION_MARKER}` : INBOUND_TRUNCATION_MARKER
    if (html) html = `${html}<p>${INBOUND_TRUNCATION_MARKER}</p>`
  }
  return { html, text, truncated }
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

/**
 * Replays the htmlparser2 stack in one pass. Every `<` followed by a letter counts as a tag, as
 * the parser's tokenizer reads it, so the estimate can only overcount (inside comments, raw text
 * or attribute values). `<x/>` stays open in HTML mode, so it counts as an open element.
 */
function htmlParserWorkExceeded(html: string) {
  const stack: string[] = []
  const openCounts = new Map<string, number>()
  let work = 0
  const pop = () => {
    const name = stack.pop() ?? ''
    openCounts.set(name, (openCounts.get(name) ?? 1) - 1)
    work++
    return name
  }
  for (const [, closing, rawName = ''] of html.matchAll(/<(\/?)([a-zA-Z][^\s/>]*)/g)) {
    const name = rawName.toLowerCase()
    if (closing) {
      if ((openCounts.get(name) ?? 0) > 0) while (pop() !== name);
      else work += stack.length
    } else {
      const implied = openImpliesClose.get(name)
      while (implied && stack.length > 0 && implied.has(stack.at(-1) ?? '')) pop()
      if (!htmlVoidElements.has(name)) {
        stack.push(name)
        openCounts.set(name, (openCounts.get(name) ?? 0) + 1)
        if (stack.length > maxHtmlNesting) return true
      }
    }
    if (work > maxHtmlParserWork) return true
  }
  return false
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
