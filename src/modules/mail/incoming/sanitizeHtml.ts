import sanitizeHtml, { type IOptions } from 'sanitize-html'

/**
 * Email HTML is untrusted. It is reduced to an allowlist before it is stored, so every reader
 * serves the same safe markup. Policy:
 * - No scripts, event handlers, forms, frames, objects, SVG, MathML, `<style>`, `<base>`,
 *   `<meta>` or `<link>`. Content of script-like elements is dropped, not shown as text.
 * - Links allow only http, https and mailto, and always open in a new context without
 *   opener or referrer.
 * - Images allow `cid:` (inline parts) and raster base64 `data:` URLs. Remote images are not
 *   loaded by default: their URL moves to `data-remote-src`, which a client may restore only
 *   after an explicit user opt-in.
 * - Inline styles are limited to layout and typography properties; values cannot contain
 *   CSS functions other than colors, escapes or angle brackets, which removes `url()` and
 *   `expression()` tracking and injection.
 */
const blockTags = [
  'p',
  'div',
  'li',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'table',
]
const droppedContentTags = [
  'script',
  'style',
  'textarea',
  'option',
  'noscript',
  'title',
  'template',
  'svg',
  'math',
  'iframe',
  'object',
  'xmp',
  'noembed',
  'noframes',
]
/**
 * postcss (style) and launder (href, src) are quadratic in some long values: a 200 KB style took
 * 17 s. Longer values are dropped before either runs; real mail stays far below these sizes, and
 * a Content-ID is at most 255 characters.
 */
const maxStyleLength = 2_048
const maxHrefLength = 8_192
const maxCidSrcLength = 4 + 255
const safeDataImage = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i
const maxDataImageLength = 512 * 1024
const cssValue = [/^(?:[^\\()<>]|(?:rgba?|hsla?)\([^\\()<>]*\))*$/i]
const styleProperties = [
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'text-transform',
  'vertical-align',
  'white-space',
  'direction',
  'display',
  'width',
  'height',
  'max-width',
  'min-width',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-style',
  'border-width',
  'border-radius',
  'border-collapse',
  'border-spacing',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
]

const options: IOptions = {
  allowedTags: [
    ...blockTags,
    'a',
    'abbr',
    'address',
    'b',
    'bdi',
    'bdo',
    'big',
    'br',
    'caption',
    'center',
    'cite',
    'code',
    'col',
    'colgroup',
    'dd',
    'del',
    'dfn',
    'dl',
    'dt',
    'em',
    'font',
    'hr',
    'i',
    'img',
    'ins',
    'kbd',
    'mark',
    'ol',
    'pre',
    'q',
    's',
    'samp',
    'small',
    'span',
    'strike',
    'strong',
    'sub',
    'sup',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tt',
    'u',
    'ul',
    'wbr',
  ],
  allowedAttributes: {
    '*': ['style', 'align', 'valign', 'dir', 'lang', 'title', 'width', 'height', 'bgcolor'],
    a: ['href', 'name', 'target', 'rel'],
    img: ['src', 'alt', 'border', 'data-remote-src'],
    font: ['face', 'size', 'color'],
    table: ['border', 'cellpadding', 'cellspacing'],
    td: ['colspan', 'rowspan', 'nowrap'],
    th: ['colspan', 'rowspan', 'nowrap', 'scope'],
    col: ['span'],
    colgroup: ['span'],
    ol: ['start', 'type'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['cid', 'data'] },
  allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
  allowProtocolRelative: false,
  allowedStyles: { '*': Object.fromEntries(styleProperties.map((name) => [name, cssValue])) },
  nonTextTags: droppedContentTags,
  disallowedTagsMode: 'discard',
  transformTags: {
    '*': (tagName, attribs) => ({ tagName, attribs: withoutLongStyle(attribs) }),
    a: (tagName, attribs) => {
      const bounded = withoutLongStyle(attribs)
      const { href: _dropped, ...withoutHref } = bounded
      const kept = (bounded.href?.length ?? 0) <= maxHrefLength ? bounded : withoutHref
      return {
        tagName,
        attribs: { ...kept, target: '_blank', rel: 'noopener noreferrer nofollow' },
      }
    },
    img: (tagName, attribs) => {
      const { src, 'data-remote-src': _ignored, ...rest } = withoutLongStyle(attribs)
      const value = src?.trim() ?? ''
      if (/^cid:/i.test(value))
        return {
          tagName,
          attribs: value.length <= maxCidSrcLength ? { src: value, ...rest } : rest,
        }
      if (value.length <= maxDataImageLength && safeDataImage.test(value))
        return { tagName, attribs: { src: value, ...rest } }
      if (/^https?:\/\//i.test(value))
        return { tagName, attribs: { ...rest, 'data-remote-src': value } }
      return { tagName, attribs: rest }
    },
  },
}

/** transformTags['*'] does not run for tags with their own transform, so each one calls this. */
function withoutLongStyle(attribs: Record<string, string>) {
  if ((attribs.style?.length ?? 0) <= maxStyleLength) return attribs
  const { style: _dropped, ...rest } = attribs
  return rest
}

export function sanitizeEmailHtml(html: string) {
  return stripNul(sanitizeHtml(stripNul(html), options))
}

export function htmlToText(html: string) {
  const reduced = sanitizeHtml(stripNul(html), {
    allowedTags: ['br', ...blockTags],
    allowedAttributes: {},
    nonTextTags: droppedContentTags,
  })
  return reduced
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(new RegExp(`</(?:${blockTags.join('|')})>`, 'gi'), '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function stripNul(value: string) {
  return value.replaceAll('\0', '')
}
