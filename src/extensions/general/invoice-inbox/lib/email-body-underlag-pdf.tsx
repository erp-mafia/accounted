import { Document, Link, Page, Text, View, StyleSheet, renderToBuffer } from '@react-pdf/renderer'
import { AFRelationship, PDFDocument } from 'pdf-lib'
import { FULL_WIDTH_BOX_PT, approxWidthPt, wrapFullWidthWords } from '@/lib/invoices/pdf/text-fit'
import type { EmailBodyUnderlagModel } from './email-body-underlag'

/**
 * The PDF half of email-body-underlag.tsx, split out so the extension registry
 * (imported into every route) does not load react-pdf and pdf-lib; the model
 * and the classification helpers stay there.
 */

/**
 * Every word whole. react-pdf otherwise hyphenates with English patterns and
 * prints a hyphen at each break ("exam-ple"), a character the mail never had.
 */
const keepWordsWhole = (word: string): string[] => [word]

/**
 * A token wider than the text column (a link, a long reference) cut into
 * lines of its own, where the column is full. react-pdf breaks inside a word
 * only at a hyphenation point, where it prints a hyphen; a token it may not
 * break runs off the page and its end is lost. A confirmation link that ends
 * up in either form no longer works. Spaces and every other word stay as
 * they are. The body column is about 507pt and a header value about 435pt;
 * the budget is estimated at 10pt plus 10% (text-fit.ts), and the text is
 * set at 9.5pt and 9pt, so a chunk prints at under 380pt.
 */
export function fitToTextColumn(text: string): string {
  return text
    .split(' ')
    .map((token) => {
      if (approxWidthPt(token) <= FULL_WIDTH_BOX_PT) return token
      const lines: string[] = []
      let line = ''
      for (const part of wrapFullWidthWords(token)) {
        if (line.length > 0 && approxWidthPt(line + part) > FULL_WIDTH_BOX_PT) {
          lines.push(line)
          line = ''
        }
        line += part
      }
      if (line.length > 0) lines.push(line)
      return lines.join('\n')
    })
    .join(' ')
}

const WEB_ADDRESS = /https?:\/\/[^\s<>"]+/gi
const AFTER_SCHEME = /^https?:\/\/[^/\s]/i

/** Count of one character in a string. */
const count = (text: string, ch: string): number => text.split(ch).length - 1

/**
 * The end of a sentence is not part of the address it follows: a trailing
 * full stop, comma, colon or quote, and a closing bracket the address did
 * not open. The brackets are counted once: trimming never removes an opening
 * one, and recounting at each trimmed bracket made a long run of them take
 * seconds.
 */
function trimSentenceEnd(address: string): string {
  const opened = { ')': count(address, '('), ']': count(address, '[') }
  const closed = { ')': count(address, ')'), ']': count(address, ']') }
  let end = address.length
  for (;;) {
    const last = address[end - 1]
    if ('.,;:!?\'"'.includes(last)) end--
    else if ((last === ')' || last === ']') && closed[last] > opened[last]) {
      closed[last]--
      end--
    } else return address.slice(0, end)
  }
}

const utf8 = new TextEncoder()

/**
 * A PDF link holds its address in 7-bit ASCII (ISO 32000-1, 12.6.4.7), and
 * react-pdf writes one with any other character as UTF-16, which a viewer
 * cannot open. Every other character is percent-encoded as UTF-8, as a
 * browser does with the address it is given.
 */
const asciiHref = (address: string): string =>
  address.replace(/[^\x21-\x7e]+/g, (run) =>
    Array.from(utf8.encode(run), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join(''),
  )

/**
 * A body line as its text and its web addresses, in order; joined, the
 * segments are the line. A PDF has no links of its own in its text: a viewer
 * guesses them, and Chrome's joins two lines only where the first ends in a
 * hyphen, so an address fitToTextColumn spreads over several lines opened
 * cut (a mail's confirmation link then fails at the sender). Each address
 * is printed as a link to the whole of it, which every line it covers opens.
 */
export function linkSegments(line: string): Array<{ text: string; href?: string }> {
  const segments: Array<{ text: string; href?: string }> = []
  let last = 0
  for (const match of line.matchAll(WEB_ADDRESS)) {
    const address = trimSentenceEnd(match[0])
    if (!AFTER_SCHEME.test(address)) continue
    if (match.index > last) segments.push({ text: line.slice(last, match.index) })
    segments.push({ text: address, href: asciiHref(address) })
    last = match.index + address.length
  }
  if (last < line.length) segments.push({ text: line.slice(last) })
  return segments
}

/**
 * The line as fitToTextColumn prints it, cut into the segments of
 * linkSegments. The line is fitted whole, so text glued to an address wraps
 * with it inside the column and prints as it did before addresses became
 * links; fitted segment by segment, react-pdf broke the run between them and
 * printed a hyphen the mail never had. A break that fitting adds stays with
 * the segment before it.
 */
export function fittedLinkSegments(line: string): Array<{ text: string; href?: string }> {
  const fitted = fitToTextColumn(line)
  let at = 0
  return linkSegments(line).map((segment) => {
    let text = ''
    for (let i = 0; i < segment.text.length; i++) {
      while (fitted[at] === '\n') text += fitted[at++]
      text += fitted[at++]
    }
    while (fitted[at] === '\n') text += fitted[at++]
    return { ...segment, text }
  })
}

// Built on first render, not at import: many route tests mock
// '@react-pdf/renderer' with renderToBuffer only, and a top-level
// StyleSheet.create made those files fail to load.
function buildStyles() {
  return StyleSheet.create({
    page: {
      paddingTop: 40,
      paddingHorizontal: 44,
      paddingBottom: 56,
      fontSize: 9.5,
      fontFamily: 'Helvetica',
      color: '#1a1a1a',
    },
    title: {
      fontSize: 14,
      fontWeight: 'bold',
      marginBottom: 10,
    },
    headerBlock: {
      borderBottomWidth: 1,
      borderBottomColor: '#d4d4d4',
      paddingBottom: 10,
      marginBottom: 14,
    },
    headerRow: {
      flexDirection: 'row',
      marginBottom: 2,
    },
    headerLabel: {
      width: 72,
      fontSize: 7.5,
      fontWeight: 'bold',
      color: '#666',
      textTransform: 'uppercase',
      paddingTop: 1,
    },
    headerValue: {
      flex: 1,
      fontSize: 9,
    },
    // Tight on purpose: a long receipt should not spill onto more pages than
    // the extraction page budget reads (maxPagesForAutoExtract).
    line: {
      lineHeight: 1.1,
    },
    blank: {
      height: 5,
    },
    footer: {
      position: 'absolute',
      bottom: 24,
      left: 44,
      right: 44,
      flexDirection: 'row',
      justifyContent: 'space-between',
      fontSize: 7.5,
      color: '#888',
    },
  })
}

let cachedStyles: ReturnType<typeof buildStyles> | null = null
function getStyles(): ReturnType<typeof buildStyles> {
  return (cachedStyles ??= buildStyles())
}

function HeaderRow({ label, value }: { label: string; value: string }) {
  if (!value) return null
  const styles = getStyles()
  return (
    <View style={styles.headerRow}>
      <Text style={styles.headerLabel}>{label}</Text>
      <Text style={styles.headerValue} hyphenationCallback={keepWordsWhole}>
        {fitToTextColumn(value)}
      </Text>
    </View>
  )
}

export function EmailBodyUnderlagPDF({ model, generatedAt }: { model: EmailBodyUnderlagModel; generatedAt: string }) {
  const styles = getStyles()
  return (
    <Document
      title={model.subject}
      subject="E-postmeddelande sparat som underlag"
      keywords={model.messageId}
      creator="Accounted"
      producer="Accounted"
      creationDate={new Date(generatedAt)}
    >
      <Page size="A4" style={styles.page}>
        <Text style={styles.title}>E-postmeddelande sparat som underlag</Text>
        <View style={styles.headerBlock}>
          <HeaderRow label="Från" value={model.from} />
          <HeaderRow label="Till" value={model.to} />
          <HeaderRow label="Ämne" value={model.subject} />
          <HeaderRow label="Mottaget" value={model.receivedAt} />
          <HeaderRow label="Message-ID" value={model.messageId} />
        </View>
        <View>
          {model.lines.map((line, i) =>
            line === '' ? (
              <View key={i} style={styles.blank} />
            ) : (
              <Text key={i} style={styles.line} hyphenationCallback={keepWordsWhole}>
                {fittedLinkSegments(line).map((segment, j) =>
                  segment.href ? (
                    <Link key={j} src={segment.href}>
                      {segment.text}
                    </Link>
                  ) : (
                    segment.text
                  ),
                )}
              </Text>
            ),
          )}
          {model.truncated && (
            <Text style={styles.line}>[Texten är förkortad. Hela meddelandet finns inbäddat i denna PDF.]</Text>
          )}
        </View>
        <View style={styles.footer} fixed>
          <Text>Återgivning av mejltexten. Originalet i mottagen form ligger inbäddat i denna PDF.</Text>
          <Text render={({ pageNumber, totalPages }) => `Skapad ${generatedAt} · Sida ${pageNumber} av ${totalPages}`} />
        </View>
      </Page>
    </Document>
  )
}

/**
 * Render the model and embed the received parts inside the PDF. Returns the
 * saved PDF bytes, which are the same for the same mail all of the day they
 * say they were made (`generatedAt`): a mail delivered again because it could
 * not be filed joins the document already archived, by its content.
 */
export async function renderEmailBodyUnderlagPdf(
  model: EmailBodyUnderlagModel,
  generatedAt: string,
  receivedAt: string | null | undefined,
): Promise<Uint8Array> {
  const rendered = await renderToBuffer(<EmailBodyUnderlagPDF model={model} generatedAt={generatedAt} />)

  const pdf = await PDFDocument.load(rendered, { updateMetadata: false })
  const received = new Date(receivedAt ?? generatedAt)
  const stamp = Number.isNaN(received.getTime()) ? new Date(generatedAt) : received
  for (const original of model.originals) {
    await pdf.attach(original.bytes, original.name, {
      mimeType: original.mimeType,
      description: `Mottaget e-postmeddelande i ursprunglig form (Message-ID: ${model.messageId || 'saknas'})`,
      creationDate: stamp,
      modificationDate: stamp,
      afRelationship: AFRelationship.Source,
    })
  }
  return pdf.save()
}
