import { describe, it, expect, vi } from 'vitest'
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFStream, PDFString, decodePDFRawStream } from 'pdf-lib'
import {
  SIGNATURE_IMAGE_MAX_BYTES,
  SUBSTANTIVE_BODY_MIN_CHARS,
  isSignatureImage,
  contentIdsReferencedByHtml,
  normaliseContentId,
  emailBodyToText,
  tidyBodyText,
  isSubstantiveBody,
  pdfSafeText,
  buildEmailBodyUnderlagModel,
  emailBodyUnderlagFilename,
  renderEmailBodyUnderlag,
} from '@/extensions/general/invoice-inbox/lib/email-body-underlag'
import { validateDocumentMagicBytes } from '@/lib/core/documents/document-service'
import { readPdfTextLayer } from '@/lib/documents/read/pdf'
import { FULL_WIDTH_BOX_PT, approxWidthPt } from '@/lib/invoices/pdf/text-fit'
import { fitToTextColumn, fittedLinkSegments, linkSegments } from '@/extensions/general/invoice-inbox/lib/email-body-underlag-pdf'

const RECEIPT_HTML = `
<html><body>
<table>
<tr><td>Spotify Premium</td><td>119,00 kr</td></tr>
<tr><td>Moms 25%</td><td>23,80 kr</td></tr>
<tr><td><b>Totalt</b></td><td><b>119,00 kr</b></td></tr>
</table>
<p>Ordernummer: 4711-2026 &amp; tack för ditt köp!</p>
<img src="cid:logo@x" alt="">
</body></html>`

const forwardedText = (body: string) =>
  `---------- Forwarded message ---------\nFrån: Spotify <no-reply@spotify.com>\nDate: tors 18 sep. 2026 kl 14:03\nSubject: Ditt kvitto\nTo: <anna@example.se>\n\n${body}`

describe('isSignatureImage', () => {
  const base = { content_type: 'image/png', content_disposition: 'inline', content_id: 'logo@x', size: 12_000 }

  it('classifies a small inline image as a signature image', () => {
    expect(isSignatureImage(base)).toBe(true)
    expect(isSignatureImage({ ...base, content_type: 'image/gif', size: 43 })).toBe(true)
    expect(isSignatureImage({ ...base, content_disposition: 'INLINE; filename="image001.png"' })).toBe(true)
    // Resend can leave the header unnormalised or missing; a content id
    // means the part is referenced from the body.
    expect(isSignatureImage({ ...base, content_disposition: null })).toBe(true)
  })

  it('keeps everything that may be a receipt', () => {
    // A regular attachment, whatever its size.
    expect(isSignatureImage({ ...base, content_disposition: 'attachment' })).toBe(false)
    // Inline photos from a phone are far above the cut.
    expect(isSignatureImage({ ...base, content_type: 'image/jpeg', size: SIGNATURE_IMAGE_MAX_BYTES + 1 })).toBe(false)
    // Size unknown: keep.
    expect(isSignatureImage({ ...base, size: null })).toBe(false)
    expect(isSignatureImage({ ...base, size: undefined })).toBe(false)
    // Not an image.
    expect(isSignatureImage({ ...base, content_type: 'application/pdf', size: 900 })).toBe(false)
    // A PDF by the name some mail clients give it: set aside as a picture, it was gone without a row.
    expect(isSignatureImage({ ...base, content_type: 'image/pdf', size: 900 })).toBe(false)
    // No disposition and no content id: not an inline part.
    expect(isSignatureImage({ ...base, content_disposition: null, content_id: null })).toBe(false)
  })

  it('classifies an image the body embeds as inline whatever its disposition says', () => {
    // Booking.com (MIME::Lite::HTML) marks the logos its HTML shows as
    // attachments; the prod mail of 2026-10-28 had three such parts.
    const booking = { content_type: 'image/png', content_disposition: 'attachment', content_id: '<dc40@MIME-Lite-HTML-1.25>', size: 2_969 }
    expect(isSignatureImage(booking)).toBe(false)
    expect(isSignatureImage({ ...booking, embedded: true })).toBe(true)
    expect(isSignatureImage({ ...booking, embedded: false })).toBe(false)
    // Embedded is not a size exemption: a receipt screenshot pasted into the
    // body stays a document.
    expect(isSignatureImage({ ...booking, size: SIGNATURE_IMAGE_MAX_BYTES + 1, embedded: true })).toBe(false)
    expect(isSignatureImage({ ...booking, content_type: 'application/pdf', embedded: true })).toBe(false)
  })
})

describe('contentIdsReferencedByHtml', () => {
  it('reads the cid references of img tags and CSS, in the form normaliseContentId gives a Content-ID', () => {
    const ids = contentIdsReferencedByHtml(
      `<img src="cid:DC40@MIME-Lite-HTML-1.25"><img src='cid:pixel%40x'><td style="background:url(cid:bg@x)">`,
    )
    expect(ids).toEqual(new Set(['dc40@mime-lite-html-1.25', 'pixel@x', 'bg@x']))
    expect(ids.has(normaliseContentId('<dc40@MIME-Lite-HTML-1.25>'))).toBe(true)
    expect(ids.has(normaliseContentId('pixel@x'))).toBe(true)
  })

  it('finds nothing in HTML without cid references', () => {
    expect(contentIdsReferencedByHtml('<img src="data:image/png;base64,iVBORw0KGgo=">').size).toBe(0)
    expect(contentIdsReferencedByHtml(null).size).toBe(0)
    // An empty reference never matches a part without a content id.
    expect(contentIdsReferencedByHtml('<img src="cid:<>">').has(normaliseContentId(null))).toBe(false)
  })

  it('keeps an id with a stray percent sign as it is', () => {
    expect(normaliseContentId('<50%off@x>')).toBe('50%off@x')
  })
})

describe('emailBodyToText', () => {
  it('flattens the HTML part when there is no text part', () => {
    const text = emailBodyToText(RECEIPT_HTML, null)
    expect(text).toContain('Spotify Premium 119,00 kr')
    expect(text).toContain('Ordernummer: 4711-2026 & tack för ditt köp!')
    expect(text).not.toContain('<')
  })

  it('prefers the HTML part over a complete text part: a row keeps its amount beside its name', () => {
    const text = emailBodyToText(RECEIPT_HTML, 'Spotify Premium\r\n119,00 kr\r\nMoms 25%\r\n23,80 kr\r\nTotalt\r\n119,00 kr\r\nOrdernummer: 4711-2026')
    expect(text).toContain('Spotify Premium 119,00 kr')
    expect(text).not.toContain('\r')
  })

  it("reads the sender's text part when the mail has no HTML, or its HTML is a stub", () => {
    expect(emailBodyToText(null, 'Kvitto\r\nTotalt 119,00 kr')).toBe('Kvitto\nTotalt 119,00 kr')
    const full = 'Spotify Premium 119,00 kr\nMoms 25% 23,80 kr\nTotalt 119,00 kr\nOrdernummer: 4711-2026\nTack för ditt köp hos oss i Stockholm!'
    expect(emailBodyToText('<p>Visa i webbläsaren</p>', full)).toBe(full)
  })

  it('counts no tracking link as text: a text part that spells them out does not win over the HTML', () => {
    const tracked = Array.from({ length: 12 }, (_, i) => `[https://click.example.se/c/${'x'.repeat(300)}${i}]`).join('\n')
    const text = emailBodyToText(RECEIPT_HTML, `Spotify Premium\n119,00 kr\n${tracked}`)
    expect(text).toContain('Spotify Premium 119,00 kr')
    expect(text).not.toContain('click.example.se')
  })

  it('decodes the Swedish letters and drops the invisible joiners of a preheader', () => {
    const text = emailBodyToText('<p>Tack f&ouml;r din best&auml;llning!</p><p>&zwnj; &zwnj; &zwnj;</p><p>&Aring;terk&ouml;p &euro;12</p>', null)
    expect(text).toBe('Tack för din beställning!\nÅterköp €12')
  })

  it('keeps the address of a link that leads to the document, and only the words of any other', () => {
    const html =
      '<p>Kvittot finns i appen. <a href="https://kvitto.example.se/k/123?a=1&amp;b=2">Ladda ned kvittot</a></p>' +
      '<p><a href="https://example.se/konto">Mitt konto</a> <a href="https://example.se/x">Inte ditt kvitto?</a></p>'
    const text = emailBodyToText(html, null)
    expect(text).toContain('Ladda ned kvittot https://kvitto.example.se/k/123?a=1&b=2')
    expect(text).toContain('Mitt konto Inte ditt kvitto?')
    expect(text).not.toContain('https://example.se')
  })

  it('falls back to the HTML part when the text part is a stub', () => {
    const text = emailBodyToText(RECEIPT_HTML, 'Din e-postklient stöder inte HTML.')
    expect(text).toContain('Spotify Premium 119,00 kr')
  })

  it('returns an empty string for a mail without a body', () => {
    expect(emailBodyToText(null, null)).toBe('')
    expect(emailBodyToText('  ', ' \n ')).toBe('')
    expect(emailBodyToText('<div><br></div>', null)).toBe('')
  })
})

describe('tidyBodyText', () => {
  it('drops the frames and rules a text part draws around headings', () => {
    // A rule becomes the paragraph break it drew.
    expect(tidyBodyText('== Kunduppgifter ==\nAnna Exempel\n=====\n= Tack för din beställning!\nHär är ditt kvitto. =')).toBe(
      'Kunduppgifter\nAnna Exempel\n\nTack för din beställning!\nHär är ditt kvitto.',
    )
  })

  it('keeps once a block the mail prints twice in a row, and never changes a word or an amount', () => {
    const block = '14:59 Avhämtning\nExempelgatan 1, Stockholm\n15:20 Leverans\nProvvägen 2, Stockholm'
    expect(tidyBodyText(`Totalt 183,60 kr\n${block}\n${block}\nTack!`)).toBe(`Totalt 183,60 kr\n${block}\nTack!`)
    // Two rows that only look alike are different rows.
    expect(tidyBodyText('Kaffe 35,00 kr\nKaffe 35,00 kr\nTotalt 70,00 kr')).toBe('Kaffe 35,00 kr\nTotalt 70,00 kr')
  })

  it('reads a hostile line in time that grows with its length, not faster', () => {
    const hostile = `${'='.repeat(50_000)}x\n${' '.repeat(50_000)}=x\n${'= '.repeat(25_000)}y`
    const started = performance.now()
    tidyBodyText(hostile)
    emailBodyToText(`${'<a '.repeat(20_000)}href="https://x.example/${'a'.repeat(5_000)}`, hostile)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('leaves equals signs that frame nothing, and a sum written with one', () => {
    expect(tidyBodyText('a=b\n==x\nTotalt = 10 kr')).toBe('a=b\n==x\nTotalt = 10 kr')
  })

  it('collapses runs of blank lines and invisible characters', () => {
    expect(tidyBodyText('\u200c \u200c\n\n\nKvitto\n\n\n\nTotalt 10 kr\n')).toBe('Kvitto\n\nTotalt 10 kr')
  })
})

describe('isSubstantiveBody', () => {
  it('rejects mail-client notes and accepts a forwarded receipt', () => {
    expect(isSubstantiveBody('Skickat från min iPhone')).toBe(false)
    expect(isSubstantiveBody('x'.repeat(SUBSTANTIVE_BODY_MIN_CHARS - 1))).toBe(false)
    expect(isSubstantiveBody(forwardedText('Spotify Premium 119,00 kr\nTotalt 119,00 kr'))).toBe(true)
  })
})

describe('pdfSafeText', () => {
  it('keeps Swedish text and the WinAnsi punctuation set', () => {
    // U+2013 and U+2014 are in WinAnsi and must survive; built from code
    // points so the source carries no literal dash.
    const enDash = String.fromCharCode(0x2013)
    const emDash = String.fromCharCode(0x2014)
    const text = `Räksmörgås 45,50 kr ${enDash} “citat” ${emDash} • 10 € … ©`
    expect(pdfSafeText(text)).toBe(text)
  })

  it('maps spaces and dashes the standard fonts lack, drops invisibles and emoji, marks the rest', () => {
    const minus = String.fromCharCode(0x2212)
    const nnbsp = String.fromCharCode(0x202f)
    const zwsp = String.fromCharCode(0x200b)
    const softHyphen = String.fromCharCode(0xad)
    const nbHyphen = String.fromCharCode(0x2011)
    expect(pdfSafeText(`${minus}1${nnbsp}250 kr`)).toBe('-1 250 kr')
    expect(pdfSafeText(`Tack${zwsp} för${softHyphen} köpet 🎉 ✓`)).toBe('Tack för köpet  ')
    expect(pdfSafeText(`2026${nbHyphen}09`)).toBe('2026-09')
    expect(pdfSafeText('Спасибо')).toBe('???????')
    expect(pdfSafeText('a\tb\nc')).toBe('a    b\nc')
  })
})

describe('buildEmailBodyUnderlagModel', () => {
  const input = {
    from: 'Anna Andersson <anna@example.se>',
    to: ['acme-ab-x7f2@arcim.io'],
    subject: 'Fwd: Ditt kvitto',
    receivedAt: '2026-09-18T12:03:00Z',
    messageId: '<msg-1@example.se>',
    html: RECEIPT_HTML,
    text: null,
  }

  it('builds the header block and the body lines, and keeps the received parts', () => {
    const model = buildEmailBodyUnderlagModel(input)!
    expect(model.from).toBe('Anna Andersson <anna@example.se>')
    expect(model.to).toBe('acme-ab-x7f2@arcim.io')
    expect(model.subject).toBe('Fwd: Ditt kvitto')
    // Europe/Stockholm, CEST in September.
    expect(model.receivedAt).toBe('2026-09-18 14:03')
    expect(model.messageId).toBe('<msg-1@example.se>')
    expect(model.lines).toContain('Spotify Premium 119,00 kr')
    expect(model.truncated).toBe(false)
    expect(model.originals.map((o) => o.name)).toEqual(['original.html'])
    expect(new TextDecoder().decode(model.originals[0].bytes)).toBe(RECEIPT_HTML)
  })

  it('embeds both parts when the mail had both', () => {
    const model = buildEmailBodyUnderlagModel({ ...input, text: 'Ett textalternativ till samma kvitto' })!
    expect(model.originals.map((o) => o.name)).toEqual(['original.html', 'original.txt'])
  })

  it('collapses runs of blank lines', () => {
    const model = buildEmailBodyUnderlagModel({ ...input, html: null, text: 'Spotify Premium 119,00 kr\n\n\n\nTotalt 119,00 kr' })!
    expect(model.lines).toEqual(['Spotify Premium 119,00 kr', '', 'Totalt 119,00 kr'])
    expect(model.originals.map((o) => o.name)).toEqual(['original.txt'])
  })

  it('returns null for a mail without a body', () => {
    expect(buildEmailBodyUnderlagModel({ ...input, html: null, text: '  ' })).toBeNull()
  })

  it('applies the signature-image rule only when asked', () => {
    const note = { ...input, html: null, text: 'Skickat från min iPhone' }
    expect(buildEmailBodyUnderlagModel(note)).not.toBeNull()
    expect(buildEmailBodyUnderlagModel(note, { requireSubstantive: true })).toBeNull()
    expect(buildEmailBodyUnderlagModel({ ...input, text: forwardedText('Totalt 119,00 kr') }, { requireSubstantive: true })).not.toBeNull()
  })

  it('names the file after the subject with a safe fallback', () => {
    expect(emailBodyUnderlagFilename('Fwd: Ditt kvitto / september')).toBe('mail-Fwd__Ditt_kvitto___september.pdf')
    expect(emailBodyUnderlagFilename(null)).toBe('mail-meddelande.pdf')
  })
})

/** Every link annotation in the PDF: its address and the bottom of its box. */
async function linkAnnotations(buffer: ArrayBuffer): Promise<Array<{ uri: string; row: number }>> {
  const pdf = await PDFDocument.load(buffer)
  const links: Array<{ uri: string; row: number }> = []
  for (const page of pdf.getPages()) {
    const annots = page.node.Annots()
    for (let i = 0; i < (annots?.size() ?? 0); i++) {
      const annot = annots!.lookup(i, PDFDict)
      if (annot.lookup(PDFName.of('Subtype')) !== PDFName.of('Link')) continue
      const uri = annot.lookup(PDFName.of('A'), PDFDict).lookup(PDFName.of('URI')) as PDFString | PDFHexString
      const bottom = annot.lookup(PDFName.of('Rect'), PDFArray).lookup(1, PDFNumber).asNumber()
      links.push({ uri: uri.decodeText(), row: Math.round(bottom) })
    }
  }
  return links
}

describe('renderEmailBodyUnderlag', () => {
  const input = {
    from: 'Anna Andersson <anna@example.se>',
    to: ['acme-ab-x7f2@arcim.io'],
    subject: 'Fwd: Ditt kvitto',
    receivedAt: '2026-09-18T12:03:00Z',
    messageId: '<msg-1@example.se>',
    html: RECEIPT_HTML,
    text: forwardedText('Spotify Premium 119,00 kr\nMoms 25% 23,80 kr\nTotalt 119,00 kr\nOrdernummer: 4711-2026'),
  }

  it('produces a PDF that passes the archive magic check, with the original parts embedded', async () => {
    const out = await renderEmailBodyUnderlag(input, { generatedAt: '2026-09-20' })
    expect(out).not.toBeNull()
    expect(out!.type).toBe('application/pdf')
    expect(out!.name).toBe('mail-Fwd__Ditt_kvitto.pdf')
    expect(validateDocumentMagicBytes(out!.buffer, 'application/pdf')).toBeNull()

    const pdf = await PDFDocument.load(out!.buffer, { updateMetadata: false })
    expect(pdf.getPageCount()).toBe(1)
    expect(pdf.getTitle()).toBe('Fwd: Ditt kvitto')
    expect(pdf.getKeywords()).toBe('<msg-1@example.se>')

    // The received parts sit in the catalog's EmbeddedFiles name tree,
    // byte for byte: the archive holds the form the mail arrived in.
    const names = pdf.catalog.lookup(PDFName.of('Names'), PDFDict)
    const embedded = names.lookup(PDFName.of('EmbeddedFiles'), PDFDict)
    const entries = embedded.lookup(PDFName.of('Names'), PDFArray)
    const files = new Map<string, string>()
    for (let i = 0; i < entries.size(); i += 2) {
      const name = (entries.lookup(i) as PDFString | PDFHexString).decodeText()
      const spec = entries.lookup(i + 1, PDFDict)
      const stream = spec.lookup(PDFName.of('EF'), PDFDict).lookup(PDFName.of('F'), PDFStream) as PDFRawStream
      files.set(name, new TextDecoder().decode(decodePDFRawStream(stream).decode()))
    }
    expect([...files.keys()]).toEqual(['original.html', 'original.txt'])
    expect(files.get('original.html')).toBe(RECEIPT_HTML)
    expect(files.get('original.txt')).toBe(input.text)
  })

  it.each([
    ['', input.receivedAt],
    [' with no time of its own', null],
  ])('gives the same bytes all day for a mail%s, so one delivered again joins the document already archived', async (_case, receivedAt) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-20T08:00:00Z') })
    try {
      const first = await renderEmailBodyUnderlag({ ...input, receivedAt })
      vi.setSystemTime(new Date('2026-09-20T13:30:05Z'))
      const second = await renderEmailBodyUnderlag({ ...input, receivedAt })
      expect(Buffer.from(second!.buffer).equals(Buffer.from(first!.buffer))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders long bodies and unbroken tokens without failing', async () => {
    const longToken = 'https://example.se/receipt/' + 'a'.repeat(600)
    const body = Array.from({ length: 400 }, (_, i) => `Rad ${i + 1}: artikel ${i + 1} 12,50 kr`).join('\n')
    const out = await renderEmailBodyUnderlag(
      { ...input, html: null, text: `${longToken}\n${body}` },
      { generatedAt: '2026-09-20' },
    )
    const pdf = await PDFDocument.load(out!.buffer, { updateMetadata: false })
    expect(pdf.getPageCount()).toBeGreaterThan(1)
  })

  it('keeps every character of a line wider than the page, on the page', async () => {
    // A confirmation mail whose only content is a link longer than a line
    // (Gmail's forwarding confirmation): a token react-pdf was given no break
    // opportunity in ran off the page edge and the end of the link was lost.
    const link = `https://mail.example.com/mail/vf-%5B${'Ab3_x-Yz9'.repeat(20)}%5D-${'q'.repeat(30)}`
    const subject = `Bekräftelse ${'Lång-ämnesrad_'.repeat(8)}`
    const out = await renderEmailBodyUnderlag(
      { ...input, subject, html: null, text: `Klicka på länken nedan för att godkänna:\n\n${link}\n\nTack.` },
      { generatedAt: '2026-09-20' },
    )
    const { pages } = await readPdfTextLayer(Buffer.from(out!.buffer))
    const flat = pages.map((p) => p.text).join('').replace(/\s/g, '')
    expect(flat).toContain(link)
    expect(flat).toContain(subject.replace(/\s/g, ''))
    for (const page of pages) {
      for (const word of page.words ?? []) expect(word.x1).toBeLessThanOrEqual(page.pageWidth!)
    }
  })

  it('makes a link printed over several lines open the whole address from each of them', async () => {
    // Text alone is no link in a PDF: a viewer guesses one from the text, and
    // Chrome's joins two lines only where the first ends in a hyphen, so a
    // wrapped confirmation link opened cut and Gmail refused it.
    const link = `https://mail.example.com/mail/vf-%5B${'Ab3x9Yz'.repeat(20)}_${'Qr7'.repeat(20)}%5D-${'q'.repeat(30)}`
    const help = 'http://support.example.com/mail/bin/answer.py?answer=184973'
    const out = await renderEmailBodyUnderlag(
      { ...input, html: null, text: `Klicka på länken nedan för att godkänna:\n\n${link}\n\nLäs mer på: ${help}.` },
      { generatedAt: '2026-09-20' },
    )
    const links = await linkAnnotations(out!.buffer)
    const uris = links.map((l) => l.uri)
    const { pages } = await readPdfTextLayer(Buffer.from(out!.buffer))
    const printedLines = pages.flatMap((p) => p.text.split('\n')).filter((l) => l.trim() && link.includes(l.trim()))
    expect(printedLines.length).toBeGreaterThan(1)
    // Every printed line of the link opens the whole address (a line may be
    // covered by more than one annotation, one per text run).
    expect(new Set(links.filter((l) => l.uri === link).map((l) => l.row)).size).toBe(printedLines.length)
    // The full stop after an address ends the sentence, not the address.
    expect(uris).toContain(help)
    expect(uris.every((u) => u === link || u === help)).toBe(true)
  })

  it('prints text glued to a link as the mail has it, and opens an address with letters outside ASCII', async () => {
    // Fitted apart, the text before the address and the address did not fit
    // the column together, and react-pdf broke between them with a hyphen.
    const glued = `Ref:${'X'.repeat(45)}https://example.com/${'abcdefgh/'.repeat(20)}`
    const out = await renderEmailBodyUnderlag(
      { ...input, html: null, text: `${glued}\n\nSe https://example.se/räkning/€ här` },
      { generatedAt: '2026-09-20' },
    )
    const { pages } = await readPdfTextLayer(Buffer.from(out!.buffer))
    const printed = pages.map((p) => p.text).join('\n')
    expect(printed.replace(/\s+/g, '')).toContain(glued)
    expect(printed).not.toContain('X-')
    // A PDF link's address is ASCII; written as UTF-16 a viewer cannot open it.
    const uris = (await linkAnnotations(out!.buffer)).map((l) => l.uri)
    expect(uris).toContain('https://example.se/r%C3%A4kning/%E2%82%AC')
    expect(uris.every((u) => /^[\x21-\x7e]+$/.test(u))).toBe(true)
  })

  it('returns null when there is nothing to render', async () => {
    expect(await renderEmailBodyUnderlag({ ...input, html: null, text: null })).toBeNull()
    expect(
      await renderEmailBodyUnderlag({ ...input, html: null, text: 'Skickat från min iPhone' }, { requireSubstantive: true }),
    ).toBeNull()
  })
})

describe('linkSegments', () => {
  it('splits a line into its text and its web addresses, and joins back to the line', () => {
    const line = 'Se (https://example.com/a?b=1&c=2), eller http://x.example.se/v-1_2. Klart'
    const segments = linkSegments(line)
    expect(segments.map((s) => s.text).join('')).toBe(line)
    expect(segments.filter((s) => s.href).map((s) => s.href)).toEqual(['https://example.com/a?b=1&c=2', 'http://x.example.se/v-1_2'])
  })

  it('keeps a closing bracket that belongs to the address', () => {
    expect(linkSegments('https://sv.example.org/wiki/Moms_(Sverige).').filter((s) => s.href)).toEqual([
      { text: 'https://sv.example.org/wiki/Moms_(Sverige)', href: 'https://sv.example.org/wiki/Moms_(Sverige)' },
    ])
  })

  it('leaves a line without an address, or with a bare scheme, as one text', () => {
    expect(linkSegments('Ordernummer: 4711-2026')).toEqual([{ text: 'Ordernummer: 4711-2026' }])
    expect(linkSegments('Skriv http://. här')).toEqual([{ text: 'Skriv http://. här' }])
  })

  it('links an address with letters outside ASCII to it percent-encoded, and prints it as it is', () => {
    expect(linkSegments('https://example.se/räkning?x=1')).toEqual([
      { text: 'https://example.se/räkning?x=1', href: 'https://example.se/r%C3%A4kning?x=1' },
    ])
  })

  it('trims a long run of closing brackets after an address in linear time', () => {
    // Recounting the brackets at each trimmed one took minutes for this line.
    const brackets = ']'.repeat(200_000)
    expect(linkSegments(`https://example.com/${brackets}`)).toEqual([
      { text: 'https://example.com/', href: 'https://example.com/' },
      { text: brackets },
    ])
  })
})

describe('fittedLinkSegments', () => {
  it('prints the line as fitToTextColumn fits it whole, each address linked to the whole of it', () => {
    const address = `https://example.com/${'abcdefgh/'.repeat(20)}`
    for (const line of [
      `Ref:${'X'.repeat(45)}${address}`,
      `Se ${address}. Och ${address})`,
      `${'Y'.repeat(120)} ${address}`,
    ]) {
      const segments = fittedLinkSegments(line)
      expect(segments.map((s) => s.text).join('')).toBe(fitToTextColumn(line))
      expect(segments.map((s) => s.text.replace(/\n/g, '')).join('')).toBe(line)
      for (const s of segments.filter((s) => s.href)) {
        expect(s.href).toBe(address)
        expect(s.text.replace(/\n/g, '')).toBe(address)
      }
    }
  })
})

describe('fitToTextColumn', () => {
  it('leaves text that fits the column exactly as it is', () => {
    const text = 'Ordernummer:  4711-2026, tack för ditt köp! Konsulttjänsteavtalsförlängningen gäller.'
    expect(fitToTextColumn(text)).toBe(text)
  })

  it('cuts only the token wider than the column, into lines that each fit and join back to it', () => {
    const link = `https://mail.example.com/mail/vf-%5B${'Ab3_x-Yz9'.repeat(20)}%5D-q`
    const out = fitToTextColumn(`Länk: ${link} slut`)
    expect(out.startsWith('Länk: https:')).toBe(true)
    expect(out.endsWith(' slut')).toBe(true)
    const lines = out.slice('Länk: '.length, -' slut'.length).split('\n')
    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('')).toBe(link)
    for (const line of lines) expect(approxWidthPt(line)).toBeLessThanOrEqual(FULL_WIDTH_BOX_PT)
  })
})
