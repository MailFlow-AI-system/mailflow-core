import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { INBOUND_TRUNCATION_MARKER, parseInboundMessage } from './parseMessage.js'
import { InboundFailureError } from './types.js'

const limits = {
  maxRawBytes: 4_000_000,
  maxAttachmentCount: 5,
  maxAttachmentBytes: 1_000,
  maxBodyBytes: 1_000_000,
}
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
      bodyTruncated: false,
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

  it('never cuts an attachment name inside a surrogate pair', async () => {
    const parsed = await parseInboundMessage(
      withAttachments([
        attachment(`${'f'.repeat(254)}\u{1F600}`, 'application/octet-stream', Buffer.from('x')),
      ]),
      limits,
    )
    expect(parsed.attachments[0]?.filename.isWellFormed()).toBe(true)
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
    expect(parsed.text).toBe(
      'See attached.\n\n[1 attachment was not included because it exceeded the attachment limits]',
    )
    expect(parsed.html).toBeNull()
    expect(parsed.bodyTruncated).toBe(false)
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
    expect(parsed.text).toBe(
      'See attached.\n\n[2 attachments were not included because they exceeded the attachment limits]',
    )
    expect(parsed.bodyTruncated).toBe(false)
  })

  describe('dropped attachment notice', () => {
    const oneDropped = '[1 attachment was not included because it exceeded the attachment limits]'
    const large = attachment('large.bin', 'application/octet-stream', Buffer.alloc(1_001, 1))
    const mixed = (contentType: string, body: string, parts: string) =>
      encode(`From: sender@example.com
Subject: Files
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="b1"

--b1
Content-Type: ${contentType}; charset=utf-8

${body}
${parts}--b1--
`)

    it('is appended to the sanitized HTML and to the derived text', async () => {
      const parsed = await parseInboundMessage(
        mixed(
          'text/html',
          '<p onclick="steal()">See attached.</p><script>alert(1)</script>',
          large,
        ),
        limits,
      )
      expect(parsed.html).toBe(`<p>See attached.</p><p>${oneDropped}</p>`)
      expect(parsed.text).toBe(`See attached.\n\n${oneDropped}`)
      expect(parsed.bodyTruncated).toBe(false)
    })

    it('is the whole text when the body is empty', async () => {
      const parsed = await parseInboundMessage(mixed('text/plain', '', large), limits)
      expect(parsed.text).toBe(oneDropped)
      expect(parsed.html).toBeNull()
      expect(parsed.bodyTruncated).toBe(false)
    })

    it('follows the truncation marker when the body was also shortened', async () => {
      const parsed = await parseInboundMessage(
        mixed('text/html', '<p>row</p>'.repeat(300), large),
        { ...limits, maxBodyBytes: 1_000 },
      )
      expect(parsed.bodyTruncated).toBe(true)
      expect(parsed.html?.startsWith('<p>row</p>')).toBe(true)
      expect(parsed.html?.endsWith(`<p>${INBOUND_TRUNCATION_MARKER}</p><p>${oneDropped}</p>`)).toBe(
        true,
      )
      expect(parsed.text.startsWith('row')).toBe(true)
      expect(parsed.text.endsWith(`\n\n${INBOUND_TRUNCATION_MARKER}\n\n${oneDropped}`)).toBe(true)
    })

    it('is absent when every attachment was kept', async () => {
      const parsed = await parseInboundMessage(
        mixed(
          'text/html',
          '<p>See attached.</p>',
          attachment('small.bin', 'application/octet-stream', Buffer.alloc(1_000, 1)),
        ),
        limits,
      )
      expect(parsed.attachments).toHaveLength(1)
      expect(parsed.html).toBe('<p>See attached.</p>')
      expect(parsed.text).toBe('See attached.')
    })
  })

  describe('blank text part', () => {
    const alternative = (text: string, html: string) =>
      encode(`From: sender@example.com
Subject: Alternative
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="a1"

--a1
Content-Type: text/plain; charset=utf-8

${text}
--a1
Content-Type: text/html; charset=utf-8

${html}
--a1--
`)
    const overBudget = `${'<span>'.repeat(20_000)}deep &amp; text`

    it.each([
      ['spaces and line breaks', ' \n'],
      ['non-breaking spaces', '\u00a0\n\u00a0'],
      ['only NUL characters', '\u0000'],
      ['whitespace above the body limit', ' '.repeat(3_000)],
    ])('counts as absent and derives the text from the HTML: %s', async (_name, blank) => {
      const parsed = await parseInboundMessage(alternative(blank, '<p>Hi <b>there</b></p>'), {
        ...limits,
        maxBodyBytes: 1_000,
      })
      expect(parsed.text).toBe('Hi there')
      expect(parsed.html).toBe('<p>Hi <b>there</b></p>')
      expect(parsed.bodyTruncated).toBe(false)
    })

    it('counts as absent when the HTML is over the parser budget', async () => {
      const parsed = await parseInboundMessage(alternative(' \n', overBudget), limits)
      expect(parsed.html).toBeNull()
      expect(parsed.text).toBe(`deep & text\n\n${INBOUND_TRUNCATION_MARKER}`)
      expect(parsed.bodyTruncated).toBe(true)
    })

    it('does not displace a text part that has content', async () => {
      const normal = await parseInboundMessage(alternative(' Plain ', '<p>Rich</p>'), limits)
      expect(normal.text).toBe('Plain')
      const degraded = await parseInboundMessage(alternative(' Plain ', overBudget), limits)
      expect(degraded.text).toBe(`Plain\n\n${INBOUND_TRUNCATION_MARKER}`)
    })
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
    await expect(failure).rejects.toBeInstanceOf(InboundFailureError)
    await expect(failure).rejects.toMatchObject({ code: 'parse_failed' })
  })

  it('rejects a raw message above the raw size limit before parsing', async () => {
    await expect(
      parseInboundMessage(new Uint8Array(1_001), { ...limits, maxRawBytes: 1_000 }),
    ).rejects.toMatchObject({ code: 'raw_too_large' })
  })

  it('never cuts a header value inside a surrogate pair, which jsonb would reject', async () => {
    const parsed = await parseInboundMessage(
      encode(`From: sender@example.com
To: =?UTF-8?B?${Buffer.from(`${'a'.repeat(319)}\u{1F600}b@example.com`).toString('base64')}?= <${'a'.repeat(319)}\u{1F600}b@example.com>
Subject: =?UTF-8?B?${Buffer.from(`${'s'.repeat(1_999)}\u{1F600}`).toString('base64')}?=
Content-Type: text/plain; charset=utf-8

x
`),
      limits,
    )
    for (const value of [...parsed.to, parsed.subject]) expect(value.isWellFormed()).toBe(true)
  })

  it('ignores Message-IDs too long for the per-workspace unique index', async () => {
    const cjk = '\u4e00'.repeat(990)
    const parsed = await parseInboundMessage(
      encode(`From: sender@example.com
Message-ID: <${cjk}>
In-Reply-To: <${cjk}>
References: <ok@example.com>
Content-Type: text/plain; charset=utf-8

x
`),
      limits,
    )
    expect(parsed.internetMessageId).toBeNull()
    expect(parsed.references).toEqual(['<ok@example.com>'])
  })

  describe('body limits', () => {
    it('guards with the same htmlparser2 copy that sanitize-html parses with', () => {
      const require = createRequire(import.meta.url)
      const fromSanitizer = createRequire(require.resolve('sanitize-html')).resolve('htmlparser2')
      expect(fromSanitizer).toBe(require.resolve('htmlparser2'))
    })

    // CPU time of this test process, so parallel test files competing for cores do not count.
    async function timed<T>(run: () => Promise<T>) {
      const started = process.cpuUsage()
      const parsed = await run()
      const { user, system } = process.cpuUsage(started)
      return { parsed, elapsed: (user + system) / 1_000 }
    }
    const htmlMessage = (html: string) =>
      encode(`From: sender@example.com
Subject: Big
Content-Type: text/html; charset=utf-8

${html}
`)
    const textMessage = (text: string) =>
      encode(`From: sender@example.com
Subject: Big
Content-Type: text/plain; charset=utf-8

${text}
`)

    it('keeps bodies within the limit untouched', async () => {
      const parsed = await parseInboundMessage(textMessage('a'.repeat(900)), {
        ...limits,
        maxBodyBytes: 1_000,
      })
      expect(parsed.text).toBe('a'.repeat(900))
      expect(parsed.bodyTruncated).toBe(false)
    })

    it('truncates a text body to the byte limit and marks it', async () => {
      const parsed = await parseInboundMessage(textMessage('é'.repeat(2_000)), {
        ...limits,
        maxBodyBytes: 1_001,
      })
      expect(parsed.bodyTruncated).toBe(true)
      expect(parsed.text).toBe(`${'é'.repeat(500)}\n\n${INBOUND_TRUNCATION_MARKER}`)
    })

    it('truncates HTML before sanitizing it and appends a trusted marker', async () => {
      const parsed = await parseInboundMessage(
        htmlMessage(`${'<p>row</p>'.repeat(300)}<script>alert(1)</script>`),
        { ...limits, maxBodyBytes: 1_000 },
      )
      expect(parsed.bodyTruncated).toBe(true)
      expect(parsed.html?.startsWith('<p>row</p>')).toBe(true)
      expect(parsed.html?.endsWith(`<p>${INBOUND_TRUNCATION_MARKER}</p>`)).toBe(true)
      expect(parsed.html?.length).toBeLessThan(1_100)
      expect(parsed.html).not.toContain('script')
      expect(parsed.text.endsWith(INBOUND_TRUNCATION_MARKER)).toBe(true)
    })

    it('drops HTML nested deeper than the sanitizer can bound and keeps linear text', async () => {
      const parsed = await parseInboundMessage(
        htmlMessage(`${'<span>'.repeat(20_000)}deep &amp; text`),
        limits,
      )
      expect(parsed.html).toBeNull()
      expect(parsed.text).toBe(`deep & text\n\n${INBOUND_TRUNCATION_MARKER}`)
      expect(parsed.bodyTruncated).toBe(true)
    })

    it('parses, sanitizes and converts pathological HTML in under two seconds', async () => {
      const unclosed = '<b>'.repeat(100_000)
      const nearLimit =
        '<p style="color:#333">Hello <b>team</b> <a href="https://x.test">l</a></p>'.repeat(
          Math.ceil(1_100_000 / 75),
        )
      const cases = [
        ['100000 unclosed <b>', htmlMessage(unclosed)],
        [
          'unclosed <b> after a large payload',
          htmlMessage(`${nearLimit.slice(0, 600_000)}${unclosed}`),
        ],
      ] as const
      for (const [name, raw] of cases) {
        const { parsed, elapsed } = await timed(() => parseInboundMessage(raw, limits))
        console.info(`[inbound body limit] ${name}: ${elapsed.toFixed(0)} ms CPU`)
        expect(elapsed).toBeLessThan(2_000)
        expect(parsed.text.length).toBeGreaterThan(0)
      }
    }, 60_000)

    it('keeps ordinary bodies around the 1 MB limit at linear sanitizer cost', async () => {
      // About 0.4 s of CPU each when the machine is idle. The bound leaves room for a loaded
      // machine (parallel test files inflate CPU time several times) and still catches any
      // super-linear regression, which costs tens of seconds at this size.
      const nearLimit =
        '<p style="color:#333">Hello <b>team</b> <a href="https://x.test">l</a></p>'.repeat(
          Math.ceil(1_100_000 / 75),
        )
      const cases = [
        ['HTML around the 1 MB limit', htmlMessage(nearLimit)],
        ['text around the 1 MB limit', textMessage('word '.repeat(220_000))],
      ] as const
      for (const [name, raw] of cases) {
        const { parsed, elapsed } = await timed(() => parseInboundMessage(raw, limits))
        console.info(`[inbound body limit] ${name}: ${elapsed.toFixed(0)} ms CPU`)
        expect(elapsed, name).toBeLessThan(5_000)
        // A false positive of the HTML guard would take the faster degraded path unnoticed.
        if (name.startsWith('HTML')) expect(parsed.html, name).not.toBeNull()
        expect(parsed.text.length).toBeGreaterThan(0)
      }
    }, 60_000)

    it('bounds htmlparser2 stack work for adversarial HTML under the body limit', async () => {
      // htmlparser2 scans its open-element stack for closing tags and moves it on every push and
      // pop; tags hidden in comments or attributes, implied closes and foreign content must all
      // be counted as the parser itself sees them.
      const cases = [
        ['<b></x> under 1 MB', '<b></x>'.repeat(140_000)],
        ['shallow stack, many unmatched closes', `${'<b>'.repeat(9_000)}${'</x>'.repeat(240_000)}`],
        ['self-closing syntax on normal elements', '<b/>'.repeat(200_000)],
        ['quoted angle bracket in an attribute', '<b x="<">'.repeat(100_000)],
        ['closing tags hidden in comments', '<b><!--</b>-->'.repeat(70_000)],
        [
          'closing tags hidden in attribute values',
          `${'<b x="</b>">'.repeat(41_666)}${'</x>'.repeat(122_500)}`,
        ],
        ['implied heading closes', `${'<i>'.repeat(9_990)}${'<h1><h2></h1>'.repeat(74_000)}`],
        [
          'self-closing tags inside MathML',
          `<math>${'<i>'.repeat(9_990)}${'<x/></x>'.repeat(120_000)}`,
        ],
        ['ignored nested forms', `<form>${'<i>'.repeat(9_990)}${'<s><form></s>'.repeat(74_000)}`],
      ] as const
      for (const [name, html] of cases) {
        const { parsed, elapsed } = await timed(() =>
          parseInboundMessage(htmlMessage(html), limits),
        )
        expect(elapsed, name).toBeLessThan(2_000)
        expect(parsed.bodyTruncated, name).toBe(true)
        expect(parsed.text.endsWith(INBOUND_TRUNCATION_MARKER), name).toBe(true)
      }
    }, 120_000)

    it('charges a stray </p> for the element it opens and closes at full depth', async () => {
      // Each one scans, pushes and pops a 9,000 deep stack: about 27M of work for 1,500 of them,
      // which with the opening tags passes the budget.
      const parsed = await parseInboundMessage(
        htmlMessage(`${'<i>'.repeat(9_000)}${'</p>'.repeat(1_500)}`),
        limits,
      )
      expect(parsed.bodyTruncated).toBe(true)
      expect(parsed.html).toBeNull()
    })

    it('does not charge a </br>, which htmlparser2 turns into a void <br>, as a pop', async () => {
      const parsed = await parseInboundMessage(
        htmlMessage(`${'<div>'.repeat(160)}${'</br>'.repeat(196_000)}`),
        limits,
      )
      expect(parsed.html).not.toBeNull()
    }, 60_000)

    it('keeps HTML that leaves thousands of elements open or nests void elements deeply', async () => {
      // Elements still open at the end are closed without moving the stack, and void elements
      // never enter it; neither may be charged as stack work.
      const unclosed = await parseInboundMessage(
        htmlMessage(`${'<font>'.repeat(9_000)}hello`),
        limits,
      )
      expect(unclosed.bodyTruncated).toBe(false)
      expect(unclosed.html).toContain('hello')
      const deepVoids = await parseInboundMessage(
        htmlMessage(
          `${'<div>'.repeat(150)}${'<p>line<br>line<img src="cid:a"></p>'.repeat(24_000)}`,
        ),
        limits,
      )
      expect(deepVoids.bodyTruncated).toBe(false)
      expect(deepVoids.html).not.toBeNull()
    }, 60_000)

    it('keeps sanitized HTML for long but well-formed mail with implied closes', async () => {
      const rows = '<tr><td>cell<td>cell</tr>'.repeat(20_000)
      const paragraphs = `${'<p>one<p>two'.repeat(10_000)}${'<ul><li>a<li>b</ul>'.repeat(10_000)}`
      const parsed = await parseInboundMessage(
        htmlMessage(`<table>${rows}</table>${paragraphs}`),
        limits,
      )
      expect(parsed.html).not.toBeNull()
      expect(parsed.bodyTruncated).toBe(false)
    }, 60_000)
  })
})
