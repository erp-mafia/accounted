import { htmlToText } from '@/lib/documents/inbox-extraction/extract-invoice-fields'
import { sanitiseFilename } from './upload-and-extract'
import { todayIsoStockholm } from '@/lib/dates/iso'

/**
 * A receipt that IS the mail body (#2751).
 *
 * App-store, SaaS and travel receipts arrive with no attachment: the body is
 * the underlag. This module turns such a mail into one archived PDF: a header
 * block (from, to, subject, received at, message id) and the body text, with
 * the received form (the HTML and/or text part, byte for byte) embedded in the
 * same PDF as file attachments. One WORM document then carries both the
 * readable rendering and the original: BFL 7 kap 2 § (material received from
 * someone else is kept in the form it had on arrival) and 7 kap 6 § (a
 * transfer to another form must not lose räkenskapsinformation) are satisfied
 * by the same SHA-256.
 *
 * Swedish-only on purpose: underlag is räkenskapsinformation, the same
 * stays-Swedish surface class as invoice PDFs and the webshop orderunderlag.
 */

/**
 * Inline images at or under this size are signature logos, tracking pixels and
 * mail-client decorations, never a receipt: a phone photo is megabytes and a
 * screenshot of a receipt is well above this. They are what turned a
 * forwarded body-receipt into "logo filed, body ignored" (#2751): Resend lists
 * them as attachments, so the mail took the attachment path.
 */
export const SIGNATURE_IMAGE_MAX_BYTES = 64 * 1024

/**
 * A mail that carries signature images is filed by its body only when the
 * body has this much text: below it the mail is a note ("Skickat från min
 * iPhone") and there is nothing worth archiving. Counted without whitespace:
 * a forwarded receipt clears it on the forward header (about 130) alone, a
 * note with a short signature does not.
 */
export const SUBSTANTIVE_BODY_MIN_CHARS = 120

/** Rendering budget; the embedded original keeps the rest. */
export const MAX_RENDERED_BODY_CHARS = 200_000

/** The fields of a Resend or mailparser attachment the classification needs. */
export interface InboundAttachmentShape {
  content_type?: string | null
  content_disposition?: string | null
  content_id?: string | null
  size?: number | null
  /**
   * The HTML body shows this part: its content id is referenced as `cid:`
   * (Resend), or it sits in the body's multipart/related (mailparser's
   * `related`). Inline whatever the disposition says.
   */
  embedded?: boolean | null
}

export function isSignatureImage(att: InboundAttachmentShape): boolean {
  const type = (att.content_type ?? '').toLowerCase().trim()
  // image/pdf is what some mail clients call a PDF.
  if (!type.startsWith('image/') || type.startsWith('image/pdf')) return false
  const disposition = (att.content_disposition ?? '').toLowerCase().trim()
  // Resend leaves the raw header value unnormalised; mailparser lowercases.
  // A missing disposition with a content id is an inline part in practice.
  // Some senders mark the images their HTML shows as attachments (Booking.com
  // via MIME::Lite::HTML): those are inline because the body embeds them.
  const inline = disposition.startsWith('inline') || (disposition === '' && !!att.content_id) || att.embedded === true
  if (!inline) return false
  // Size unknown: it may be a photo; keep it as a document.
  return typeof att.size === 'number' && att.size >= 0 && att.size <= SIGNATURE_IMAGE_MAX_BYTES
}

/**
 * A content id in the form a `cid:` reference uses: without the angle
 * brackets of the Content-ID header, URL-decoded (RFC 2392), lowercased.
 */
export function normaliseContentId(id: string | null | undefined): string {
  const bare = (id ?? '').trim().replace(/^<|>$/g, '').trim()
  let decoded = bare
  try {
    decoded = decodeURIComponent(bare)
  } catch {
    // A stray "%" is part of the id, not an escape.
  }
  return decoded.toLowerCase()
}

/** The content ids an HTML body embeds (`<img src="cid:...">`, CSS `url(cid:...)`), normalised. */
export function contentIdsReferencedByHtml(html: string | null | undefined): Set<string> {
  const ids = new Set<string>()
  for (const match of (html ?? '').matchAll(/\bcid:([^'"\s>)]+)/gi)) {
    const id = normaliseContentId(match[1])
    if (id) ids.add(id)
  }
  return ids
}

/**
 * Named character references a mail's HTML uses that the flattening
 * (htmlToText) leaves as they are: the Swedish letters, the marks receipts
 * print, and the invisible joiners that pad a preheader ("&zwnj; &zwnj;").
 * Numeric references and &amp; &lt; &gt; &quot; &apos; &nbsp; it decodes
 * itself.
 */
const NAMED_REFERENCES: Record<string, string> = {
  aring: '\u00e5', auml: '\u00e4', ouml: '\u00f6', Aring: '\u00c5', Auml: '\u00c4', Ouml: '\u00d6',
  eacute: '\u00e9', Eacute: '\u00c9', egrave: '\u00e8', uuml: '\u00fc', Uuml: '\u00dc', oslash: '\u00f8', Oslash: '\u00d8', aelig: '\u00e6', AElig: '\u00c6',
  euro: '\u20ac', pound: '\u00a3', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0', times: '\u00d7', middot: '\u00b7', bull: '\u2022',
  ndash: '-', mdash: '-', hellip: '...', laquo: '\u00ab', raquo: '\u00bb', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', sect: '\u00a7',
  zwnj: '', zwj: '', shy: '', lrm: '', rlm: '', ensp: ' ', emsp: ' ', thinsp: ' ',
}

/** The named references above decoded in HTML, before it is flattened; any other is left for the flattening. */
function decodeNamedReferences(html: string): string {
  return html.replace(/&([A-Za-z]+);/g, (whole, name: string) => (name in NAMED_REFERENCES ? NAMED_REFERENCES[name] : whole))
}

/**
 * The words of a link that leads to the document itself ("ladda ned denna
 * PDF", "View receipt", "Visa fakturan"): its address is kept beside the
 * words, so the rendering still says where the receipt is. Every other link
 * (a logo, "Mitt konto", an unsubscribe) keeps only its words.
 */
const DOCUMENT_LINK_WORDS =
  /(?<!\p{L})pdf(?!\p{L})|(?<!\p{L})(?:view|download|get|show|open|visa|se|ladda ned|ladda ner|h\u00e4mta|\u00f6ppna)(?!\p{L})[^.?!]{0,30}(?<!\p{L})(?:receipt|invoice|kvitto|kvittot|faktura|fakturan|underlag)(?!\p{L})/iu

function keepDocumentLinks(html: string): string {
  // Every part bounded, so a tag the mail never closes costs a bounded scan, not one to the end of the body.
  return html.replace(/<a\b[^>]{0,2000}?\bhref\s{0,20}=\s{0,20}(["'])(https?:\/\/[^"'<>]{1,4000})\1[^>]{0,2000}>([\s\S]{0,400}?)<\/a\s{0,20}>/gi, (whole, _q: string, href: string, inner: string) => {
    const words = inner.replace(/<[^>]+>/g, ' ')
    return DOCUMENT_LINK_WORDS.test(words) ? `${inner} ${href.replace(/&amp;/gi, '&')} ` : whole
  })
}

/** A line that only frames a heading or rules the page: "=====", "-----", "* * *". */
const RULE_LINE = /^[\s=*_~#-]{3,}$/

/**
 * A line without the equals signs the sender's text part frames a heading
 * in: "== Kunduppgifter ==" and "= Tack! =" (both ends), "= Tack" and
 * "kvitto. =" (one end, set off by a space). Read character by character,
 * so a line of the mail's own making costs its length, never more.
 */
function withoutFrame(line: string): string {
  let start = 0
  let end = line.length
  while (start < end && line[start] === '=') start++
  while (end > start && line[end - 1] === '=') end--
  const inner = line.slice(start, end)
  const lead = start > 0
  const trail = end < line.length
  if (lead && trail) return inner.trim()
  if (lead && inner.startsWith(' ')) return inner.trim()
  if (trail && inner.endsWith(' ')) return inner.trim()
  return line
}

/**
 * The text as a person reads a receipt: no frames, rules or invisible
 * characters, and a block a mail prints twice (a mobile and a desktop copy
 * of the same lines) only once. The words and the amounts are never changed.
 */
export function tidyBodyText(text: string): string {
  const lines = text
    .replace(/[\u200b-\u200d\u2060\ufeff\u034f\u00ad]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .map((line) => (RULE_LINE.test(line) ? '' : withoutFrame(line)))
  const out: string[] = []
  for (const line of lines) {
    if (line === '' && (out.length === 0 || out[out.length - 1] === '')) continue
    out.push(line)
    // A block of up to eight lines printed twice in a row is kept once.
    for (let size = 1; size <= 8 && size * 2 <= out.length; size++) {
      const tail = out.slice(-size)
      const before = out.slice(-size * 2, -size)
      if (tail.some((l) => l !== '') && tail.every((l, i) => l === before[i])) {
        out.splice(out.length - size, size)
        break
      }
    }
  }
  return out.join('\n').trim()
}

/**
 * The readable text of a mail body. The HTML part is what the sender
 * designed and every mail client shows, so its flattening is the rendering:
 * a receipt's rows keep their amounts beside their names, and the sender's
 * text part, which often frames headings in equals signs and spells out every
 * tracking link, is used only when the HTML part is a stub of it ("view this
 * mail in a browser") or the mail has no HTML. Line endings normalised,
 * tidied (tidyBodyText), outer whitespace trimmed.
 */
export function emailBodyToText(html: string | null | undefined, text: string | null | undefined): string {
  const fromHtml = html?.trim() ? tidyBodyText(htmlToText(keepDocumentLinks(decodeNamedReferences(html)), MAX_RENDERED_BODY_CHARS)) : ''
  const fromText = tidyBodyText((text ?? '').replace(/\r\n?/g, '\n').slice(0, MAX_RENDERED_BODY_CHARS))
  if (!fromHtml) return fromText
  if (!fromText) return fromHtml
  // What a person reads, links left out: a text part that spells out every tracking link is no longer for it.
  const readable = (s: string) => s.replace(/<?\[?https?:\/\/[^\s\]>]+\]?>?/g, '').replace(/\s+/g, '').length
  return readable(fromHtml) * 2 >= readable(fromText) ? fromHtml : fromText
}

export function isSubstantiveBody(text: string): boolean {
  return text.replace(/\s+/g, '').length >= SUBSTANTIVE_BODY_MIN_CHARS
}

/**
 * Whether the mail says enough to be filed by its body: either of its parts,
 * read on its own. The rendering prefers the HTML part (emailBodyToText); a
 * forward whose header only the text part carries is no note for that.
 */
export function isSubstantiveMail(html: string | null | undefined, text: string | null | undefined): boolean {
  return isSubstantiveBody(emailBodyToText(html, text)) || isSubstantiveBody(emailBodyToText(null, text)) || isSubstantiveBody(emailBodyToText(html, null))
}

// ── Text made safe for a standard PDF font ─────────────────────
//
// The rendering uses Helvetica (WinAnsi): a code point outside its table is
// emitted as an unmapped byte and the viewer draws nothing (see
// lib/pdf/number-text.ts). Mail bodies carry all of Unicode, so the text is
// mapped before it reaches a <Text>: spaces and dashes to their ASCII
// equivalents, invisible characters dropped, emoji and dingbats dropped
// (decoration), anything else unrepresentable shown as '?' so a lost glyph is
// visible instead of silent. The embedded original keeps the exact text.

const WINANSI_EXTRA = new Set<number>([
  0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152,
  0x017d, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
  0x0153, 0x017e, 0x0178,
])

function isWinAnsi(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true
  if (code >= 0xa0 && code <= 0xff) return true
  return WINANSI_EXTRA.has(code)
}

function isDroppedSymbol(code: number): boolean {
  return (
    (code >= 0x1f000 && code <= 0x1faff) || // emoji blocks
    (code >= 0x2600 && code <= 0x27bf) || // misc symbols, dingbats
    (code >= 0x2b00 && code <= 0x2bff) || // misc symbols and arrows
    code === 0xfe0f || code === 0xfe0e || // variation selectors
    (code >= 0x1f3fb && code <= 0x1f3ff) || // skin tone modifiers
    code === 0x200d // zero width joiner (emoji sequences)
  )
}

export function pdfSafeText(text: string): string {
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\n' || ch === '\t') {
      out += ch === '\t' ? '    ' : ch
    } else if (code === 0x200b || code === 0x200c || code === 0x200e || code === 0x200f || code === 0x2060 || code === 0xfeff || code === 0xad) {
      // zero-width characters and soft hyphens (U+00AD sits inside Latin-1,
      // so this runs before the WinAnsi check)
    } else if (isWinAnsi(code)) {
      out += ch
    } else if ((code >= 0x2000 && code <= 0x200a) || code === 0x202f || code === 0x205f || code === 0x3000) {
      out += ' '
    } else if (code === 0x2212 || code === 0x2010 || code === 0x2011 || code === 0x2015) {
      out += '-'
    } else if (isDroppedSymbol(code)) {
      // decoration
    } else if (code < 0x20) {
      // control characters (CR already folded into LF by the caller)
    } else {
      out += '?'
    }
  }
  return out
}

// ── Model ───────────────────────────────────────────────────────

export interface EmailBodyUnderlagInput {
  from: string | null | undefined
  to: string[] | string | null | undefined
  subject: string | null | undefined
  /** ISO timestamp of receipt. */
  receivedAt: string | null | undefined
  messageId: string | null | undefined
  html: string | null | undefined
  text: string | null | undefined
}

/** Everything the PDF renders, precomputed so it is testable without react-pdf. */
export interface EmailBodyUnderlagModel {
  from: string
  to: string
  subject: string
  receivedAt: string
  messageId: string
  /** One entry per line of the body; '' is a blank line. */
  lines: string[]
  truncated: boolean
  /** The original parts the PDF embeds. */
  originals: Array<{ name: string; mimeType: string; bytes: Uint8Array }>
}

const HEADER_VALUE_MAX = 500

function formatReceivedAt(iso: string | null | undefined): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, HEADER_VALUE_MAX)
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}

function headerValue(value: string | null | undefined): string {
  return pdfSafeText((value ?? '').replace(/\s+/g, ' ').trim()).slice(0, HEADER_VALUE_MAX)
}

/**
 * Build the render model, or null when the mail has no body worth archiving.
 * `requireSubstantive` is the signature-image rule: set when the mail carried
 * inline images that were classified as decoration, so a trivial note does
 * not become a PDF underlag on their account.
 */
export function buildEmailBodyUnderlagModel(
  input: EmailBodyUnderlagInput,
  opts: { requireSubstantive?: boolean } = {},
): EmailBodyUnderlagModel | null {
  const text = emailBodyToText(input.html, input.text)
  if (!text) return null
  if (opts.requireSubstantive && !isSubstantiveMail(input.html, input.text)) return null

  const safe = pdfSafeText(text)
  const truncated =
    (input.html?.trim().length ?? 0) > MAX_RENDERED_BODY_CHARS ||
    (input.text?.trim().length ?? 0) > MAX_RENDERED_BODY_CHARS
  const lines = safe.split('\n').map((line) => line.trimEnd())
  // Collapse runs of blank lines: the text is rendered line by line.
  const collapsed: string[] = []
  for (const line of lines) {
    if (line === '' && collapsed[collapsed.length - 1] === '') continue
    collapsed.push(line)
  }

  const encoder = new TextEncoder()
  const originals: EmailBodyUnderlagModel['originals'] = []
  if (input.html?.trim()) {
    originals.push({ name: 'original.html', mimeType: 'text/html', bytes: encoder.encode(input.html) })
  }
  if (input.text?.trim()) {
    originals.push({ name: 'original.txt', mimeType: 'text/plain', bytes: encoder.encode(input.text) })
  }

  const to = Array.isArray(input.to) ? input.to.join(', ') : (input.to ?? '')
  return {
    from: headerValue(input.from),
    to: headerValue(to),
    subject: headerValue(input.subject) || '(inget ämne)',
    receivedAt: formatReceivedAt(input.receivedAt),
    messageId: headerValue(input.messageId),
    lines: collapsed,
    truncated,
    originals,
  }
}

/**
 * Sanitised-enough name; uploadDocument sanitises the storage key itself.
 * Slashes are folded first: sanitiseFilename takes the basename, which would
 * keep only what follows the last "/" of a subject.
 */
export function emailBodyUnderlagFilename(subject: string | null | undefined): string {
  const flat = (subject ?? '').replace(/[\\/]+/g, ' ')
  return `mail-${sanitiseFilename(flat, 'meddelande')}.pdf`
}

export interface RenderedEmailBodyUnderlag {
  name: string
  buffer: ArrayBuffer
  type: 'application/pdf'
}

/**
 * Render the body as a PDF and embed the received parts inside it. Returns
 * null when there is no body to archive (the caller keeps its error row).
 */
export async function renderEmailBodyUnderlag(
  input: EmailBodyUnderlagInput,
  opts: { requireSubstantive?: boolean; generatedAt?: string } = {},
): Promise<RenderedEmailBodyUnderlag | null> {
  const model = buildEmailBodyUnderlagModel(input, opts)
  if (!model) return null

  const generatedAt = opts.generatedAt ?? todayIsoStockholm()
  // react-pdf and pdf-lib load here, for a mail that becomes a body underlag,
  // not with every route that loads the extension registry.
  const { renderEmailBodyUnderlagPdf } = await import('./email-body-underlag-pdf')
  const bytes = await renderEmailBodyUnderlagPdf(model, generatedAt, input.receivedAt)
  // Copy into a fresh ArrayBuffer: Uint8Array.buffer is ArrayBufferLike
  // (possibly SharedArrayBuffer-backed) and may span more than the view.
  const out = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(out).set(bytes)
  return { name: emailBodyUnderlagFilename(input.subject), buffer: out, type: 'application/pdf' }
}
