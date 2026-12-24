import { describe, expect, it } from 'vitest'
import { htmlToText, sanitizeEmailHtml } from './sanitizeHtml.js'

describe('email HTML sanitization', () => {
  it('keeps ordinary email formatting, tables and safe inline styles', () => {
    const html = sanitizeEmailHtml(
      '<table width="600" style="border-collapse:collapse;color:#333"><tr><td align="center">' +
        '<p style="font-size:14px;text-align:center"><b>Hello</b> <em>team</em></p>' +
        '<ul><li>One</li></ul><blockquote>Quoted</blockquote></td></tr></table>',
    )
    expect(html).toContain('<table width="600" style="border-collapse:collapse;color:#333">')
    expect(html).toContain('<td align="center">')
    expect(html).toContain(
      '<p style="font-size:14px;text-align:center"><b>Hello</b> <em>team</em></p>',
    )
    expect(html).toContain('<ul><li>One</li></ul><blockquote>Quoted</blockquote>')
  })

  it.each([
    ['script element', '<p>ok</p><script>alert(1)</script>', /script|alert/i],
    ['script in svg', '<svg><script>alert(1)</script></svg><p>ok</p>', /svg|script|alert/i],
    ['svg onload', '<svg onload="alert(1)"><circle r="1"/></svg><p>ok</p>', /svg|onload|alert/i],
    [
      'svg animate href',
      '<svg><a><animate attributeName="href" values="javascript:alert(1)"/><text>x</text></a></svg><p>ok</p>',
      /javascript|animate|svg/i,
    ],
    [
      'math element',
      '<math><mtext><img src=x onerror=alert(1)></mtext></math><p>ok</p>',
      /onerror|math/i,
    ],
    ['img onerror', '<img src="x" onerror="alert(1)"><p>ok</p>', /onerror|alert/i],
    ['body onload', '<body onload="alert(1)"><p>ok</p></body>', /onload|alert/i],
    ['javascript link', '<a href="javascript:alert(1)">ok</a>', /javascript/i],
    ['encoded javascript link', '<a href="jav&#x09;ascript:alert(1)">ok</a>', /ascript/i],
    ['uppercase javascript link', '<a href="JaVaScRiPt:alert(1)">ok</a>', /script/i],
    ['vbscript link', '<a href="vbscript:msgbox(1)">ok</a>', /vbscript/i],
    ['data html link', '<a href="data:text/html;base64,PHNjcmlwdD4=">ok</a>', /data:/i],
    ['data svg image', '<img src="data:image/svg+xml;base64,PHN2Zz4="><p>ok</p>', /data:/i],
    ['iframe', '<iframe src="https://evil.test"></iframe><p>ok</p>', /iframe|evil/i],
    [
      'form',
      '<form action="https://evil.test"><input name="password"><button>Go</button></form><p>ok</p>',
      /form|input|button|evil/i,
    ],
    [
      'object and embed',
      '<object data="x.swf"></object><embed src="x.swf"><p>ok</p>',
      /object|embed|swf/i,
    ],
    [
      'base and meta refresh',
      '<base href="https://evil.test/"><meta http-equiv="refresh" content="0;url=https://evil.test"><p>ok</p>',
      /base|meta|evil/i,
    ],
    [
      'style element',
      '<style>body{background:url(https://evil.test/t)}</style><p>ok</p>',
      /style|evil/i,
    ],
    [
      'css url in style attribute',
      '<p style="background-image:url(https://evil.test/t)">ok</p>',
      /url|evil/i,
    ],
    ['css expression', '<p style="width:expression(alert(1))">ok</p>', /expression|alert/i],
    [
      'link stylesheet',
      '<link rel="stylesheet" href="https://evil.test/x.css"><p>ok</p>',
      /link|evil/i,
    ],
    ['srcset tracking', '<img srcset="https://evil.test/a.png 1x"><p>ok</p>', /srcset|evil/i],
    ['formaction', '<p formaction="javascript:alert(1)">ok</p>', /formaction|javascript/i],
  ])('removes %s', (_, input, forbidden) => {
    const output = sanitizeEmailHtml(input)
    expect(output).not.toMatch(forbidden)
    expect(output).not.toMatch(/\son[a-z]+\s*=/i)
  })

  it('keeps safe links and forces them to open without referrer or opener', () => {
    expect(sanitizeEmailHtml('<a href="https://example.com/a?b=1">Site</a>')).toBe(
      '<a href="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer nofollow">Site</a>',
    )
    expect(sanitizeEmailHtml('<a href="mailto:team@example.com" target="_self">Mail</a>')).toBe(
      '<a href="mailto:team@example.com" target="_blank" rel="noopener noreferrer nofollow">Mail</a>',
    )
  })

  it('keeps inline cid images and small raster data images', () => {
    expect(sanitizeEmailHtml('<img src="cid:logo@example.com" alt="Logo" width="10">')).toBe(
      '<img src="cid:logo@example.com" alt="Logo" width="10" />',
    )
    const png = 'data:image/png;base64,iVBORw0KGgo='
    expect(sanitizeEmailHtml(`<img src="${png}">`)).toBe(`<img src="${png}" />`)
  })

  it('does not load remote images by default and preserves them for an explicit opt-in', () => {
    const output = sanitizeEmailHtml('<img src="https://tracker.example.com/p.gif" alt="pixel">')
    expect(output).toBe('<img alt="pixel" data-remote-src="https://tracker.example.com/p.gif" />')
    expect(sanitizeEmailHtml('<img src="http://tracker.example.com/p.gif">')).not.toContain(' src=')
  })

  it('removes NUL characters that PostgreSQL text cannot store', () => {
    expect(sanitizeEmailHtml('<p>a\u0000b</p>')).toBe('<p>ab</p>')
  })

  it('derives readable text from HTML without markup or hidden script content', () => {
    expect(
      htmlToText(
        '<p>Hello&nbsp;<b>team</b></p><script>alert(1)</script><style>p{}</style><p>Bye</p>',
      ),
    ).toBe('Hello\u00a0team\nBye')
  })

  describe('attribute values that make the sanitizer quadratic', () => {
    const cpuMs = (run: () => string) => {
      const started = process.cpuUsage()
      const output = run()
      const { user, system } = process.cpuUsage(started)
      return { output, elapsed: (user + system) / 1_000 }
    }

    it('drops an oversized style attribute before CSS parsing', () => {
      const { output, elapsed } = cpuMs(() =>
        sanitizeEmailHtml(`<b style="color: ${'x '.repeat(100_000)}important">hi</b>`),
      )
      expect(elapsed).toBeLessThan(2_000)
      expect(output).toBe('<b>hi</b>')
    }, 120_000)

    it('filters many invalid inline styles in linear time', () => {
      // Each style postcss rejects throws, costing several times a valid one.
      const { output, elapsed } = cpuMs(() => sanitizeEmailHtml('<p style=a>'.repeat(90_818)))
      expect(elapsed).toBeLessThan(2_000)
      expect(output).not.toContain('style')
    }, 120_000)

    it('checks the !important flag without backtracking over long runs of spaces', () => {
      const { output, elapsed } = cpuMs(() =>
        sanitizeEmailHtml(`<p style="color:a${' '.repeat(2_030)}b">x</p>`.repeat(487)),
      )
      expect(elapsed).toBeLessThan(500)
      expect(output).toContain('style="color:a')
    })

    it('keeps each allowed declaration and drops the rest', () => {
      expect(
        sanitizeEmailHtml(
          '<p style="color:red !important; COLOR: blue; background:url(x); font-size : 14px ;bogus; width:calc(1px); color: rgb(1, 2, 3)">x</p>',
        ),
      ).toBe('<p style="color:red !important;color:blue;font-size:14px;color:rgb(1, 2, 3)">x</p>')
      expect(sanitizeEmailHtml('<p style="FONT-SIZE: 10pt; COLOR: #000">x</p>')).toBe(
        '<p style="font-size:10pt;color:#000">x</p>',
      )
      expect(sanitizeEmailHtml('<p style="color:x{}position:fixed">x</p>')).toBe('<p>x</p>')
      expect(sanitizeEmailHtml('<p style="position:fixed;top:0">x</p>')).toBe('<p>x</p>')
      expect(sanitizeEmailHtml('<p style="color:&#40;x&#41;">x</p>')).toBe('<p>x</p>')
    })

    it('drops an oversized link before URL checks', () => {
      const { output, elapsed } = cpuMs(() =>
        sanitizeEmailHtml(`<a href="${'a<!---->'.repeat(25_000)}">x</a>`),
      )
      expect(elapsed).toBeLessThan(2_000)
      expect(output).not.toContain('href')
      expect(output).toContain('>x</a>')
    }, 120_000)

    it('drops a cid reference longer than any Content-ID', () => {
      expect(sanitizeEmailHtml(`<img src="cid:${'a'.repeat(300)}" alt="x">`)).toBe(
        '<img alt="x" />',
      )
      expect(sanitizeEmailHtml('<img src="cid:logo@example.com">')).toContain(
        'src="cid:logo@example.com"',
      )
    })

    it('keeps ordinary styles and links on tags with their own transforms', () => {
      const html = sanitizeEmailHtml(
        '<a href="https://example.com/x" style="color:#00f">l</a><img src="cid:a" style="width:10px">',
      )
      expect(html).toContain('href="https://example.com/x"')
      expect(html).toContain('style="color:#00f"')
      expect(html).toContain('style="width:10px"')
    })
  })
})
