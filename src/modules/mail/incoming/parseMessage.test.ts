import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { parseInboundMessage } from './parseMessage.js'
import { InboundPermanentError } from './types.js'

const limits = { maxRawBytes: 1_000_000, maxAttachmentCount: 5, maxAttachmentBytes: 1_000 }
const encode = (value: string) => new TextEncoder().encode(value.replaceAll('\n', '\r\n'))

function attachment(name: string, contentType: string, content: Buffer, extra = '') {
  return `--b1
Content-Type: ${contentType}; name="${name}"
Content-Disposition: attachment; filename="${name}"
Content-Transfer-Encoding: base64
${extra}
${content.toString('base64')}
`
}

function withAttachments(parts: string[]) {
  return encode(`From: Sender <sender@example.com>
To: acme@inbox.mailflow-ai.online
Subject: Files
Message-ID: <files@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: text/plain; charset=utf-8

See attached.
${parts.join('')}--b1--
`)
}

describe('inbound MIME parsing', () => {
  it('extracts sender, recipients, subject, identifiers and text', async () => {
    const parsed = await parseInboundMessage(
      encode(`From: "Ana Souza" <ana@example.com>
To: Acme <acme@inbox.mailflow-ai.online>, Team: one@example.com, two@example.com;
Cc: copy@example.com
Subject: =?UTF-8?B?T2zDoSBlcXVpcGU=?=
Message-ID: <abc-123@example.com>
In-Reply-To: <parent@example.com>
References: <root@example.com> <parent@example.com>
Date: Tue, 1 Dec 2026 10:00:00 +0000
Content-Type: text/plain; charset=utf-8

Hello team
`),
      limits,
    )
    expect(parsed).toEqual({
      internetMessageId: '<abc-123@example.com>',
      references: ['<parent@example.com>', '<root@example.com>'],
      senderName: 'Ana Souza',
      senderEmail: 'ana@example.com',
      to: ['acme@inbox.mailflow-ai.online', 'one@example.com', 'two@example.com'],
      cc: ['copy@example.com'],
      subject: 'Olá equipe',
      text: 'Hello team',
      html: null,
      attachments: [],
      droppedAttachments: 0,
    })
  })

  it('sanitizes HTML and derives text when the message has no text part', async () => {
    const parsed = await parseInboundMessage(
      encode(`From: sender@example.com
To: acme@inbox.mailflow-ai.online
Subject: Html
Content-Type: text/html; charset=utf-8

<p onclick="steal()">Hi <b>there</b></p><script>alert(1)</script>
`),
      limits,
    )
    expect(parsed.html).toBe('<p>Hi <b>there</b></p>')
    expect(parsed.text).toBe('Hi there')
    expect(parsed.senderName).toBe('sender@example.com')
  })

  it('falls back to the envelope sender and an empty subject when headers are missing', async () => {
    const parsed = await parseInboundMessage(encode('\nbody only\n'), limits, {
      envelopeFrom: 'bounce@example.com',
    })
    expect(parsed).toMatchObject({
      senderName: 'bounce@example.com',
      senderEmail: 'bounce@example.com',
      subject: '',
      internetMessageId: null,
      references: [],
      to: [],
    })
  })

  it('keeps attachments inside the limits with their hash, type and content id', async () => {
    const image = Buffer.from('png-bytes')
    const parsed = await parseInboundMessage(
      withAttachments([
        attachment('logo.png', 'image/png', image, 'Content-ID: <logo@example.com>'),
        attachment('../../etc/passwd', 'Text/Plain', Buffer.from('x')),
        attachment('weird', 'not a type', Buffer.from('y')),
      ]),
      limits,
    )
    expect(parsed.droppedAttachments).toBe(0)
    expect(
      parsed.attachments.map(({ bytes, ...attachment }) => ({
        ...attachment,
        bytes: Buffer.from(bytes).toString(),
      })),
    ).toEqual([
      {
        filename: 'logo.png',
        contentType: 'image/png',
        contentId: 'logo@example.com',
        sha256: createHash('sha256').update(image).digest('hex'),
        bytes: 'png-bytes',
      },
      {
        filename: 'passwd',
        contentType: 'text/plain',
        contentId: null,
        sha256: createHash('sha256').update('x').digest('hex'),
        bytes: 'x',
      },
      {
        filename: 'weird',
        contentType: 'application/octet-stream',
        contentId: null,
        sha256: createHash('sha256').update('y').digest('hex'),
        bytes: 'y',
      },
    ])
  })

  it('drops attachments above the size limit and keeps the message', async () => {
    const parsed = await parseInboundMessage(
      withAttachments([
        attachment('large.bin', 'application/octet-stream', Buffer.alloc(1_001, 1)),
        attachment('exact.bin', 'application/octet-stream', Buffer.alloc(1_000, 1)),
      ]),
      limits,
    )
    expect(parsed.attachments.map(({ filename }) => filename)).toEqual(['exact.bin'])
    expect(parsed.droppedAttachments).toBe(1)
    expect(parsed.text).toBe('See attached.')
  })

  it('drops attachments beyond the count limit in message order', async () => {
    const parsed = await parseInboundMessage(
      withAttachments(
        Array.from({ length: 4 }, (_, index) =>
          attachment(`file-${index}.txt`, 'text/plain', Buffer.from(String(index))),
        ),
      ),
      { ...limits, maxAttachmentCount: 2 },
    )
    expect(parsed.attachments.map(({ filename }) => filename)).toEqual(['file-0.txt', 'file-1.txt'])
    expect(parsed.droppedAttachments).toBe(2)
  })

  it('removes NUL characters from every stored string', async () => {
    const parsed = await parseInboundMessage(
      encode(`From: "Na\u0000me" <sender@example.com>
To: acme@inbox.mailflow-ai.online
Subject: Sub\u0000ject
Content-Type: text/plain; charset=utf-8

Bo\u0000dy
`),
      limits,
    )
    expect(parsed.senderName).toBe('Name')
    expect(parsed.subject).toBe('Subject')
    expect(parsed.text).toBe('Body')
  })

  it('bounds untrusted reference lists and ignores malformed identifiers', async () => {
    const references = Array.from({ length: 80 }, (_, index) => `<r${index}@example.com>`)
    const parsed = await parseInboundMessage(
      encode(`From: sender@example.com
Message-ID: not-an-id
In-Reply-To: <r79@example.com>
References: ${references.join(' ')} garbage <bad id@example.com>
Content-Type: text/plain

x
`),
      limits,
    )
    expect(parsed.internetMessageId).toBeNull()
    expect(parsed.references).toHaveLength(50)
    expect(parsed.references[0]).toBe('<r79@example.com>')
    expect(parsed.references).not.toContain('<r0@example.com>')
  })

  it('fails permanently on a message nested deeper than the parser allows', async () => {
    let body = 'leaf\n'
    for (let depth = 60; depth > 0; depth--)
      body = `Content-Type: multipart/mixed; boundary="d${depth}"\n\n--d${depth}\n${body}--d${depth}--\n`
    const failure = parseInboundMessage(encode(`From: sender@example.com\n${body}`), limits)
    await expect(failure).rejects.toBeInstanceOf(InboundPermanentError)
    await expect(failure).rejects.toMatchObject({ code: 'parse_failed' })
  })

  it('rejects a raw message above the raw size limit before parsing', async () => {
    await expect(
      parseInboundMessage(new Uint8Array(1_001), { ...limits, maxRawBytes: 1_000 }),
    ).rejects.toMatchObject({ code: 'raw_too_large' })
  })
})
