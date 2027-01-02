import 'server-only'
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'

/**
 * The underlag of a Northmill payment row: one page of what the bank's logged-in portal says
 * about the payment (recipient, giro or account, message, dates), compiled by Accounted and
 * marked as such, followed by the bank's own transaction receipt unchanged. The receipt alone
 * shows only the amount and the bank's text (an OCR number), never where the money went.
 */

export interface PaymentDetailsInput {
  /** The bank row: its booking day, signed amount and the bank's text. */
  row: { date: string; amount: number; description: string | null }
  /** The executed payment from the bank's payment list, when one is the row's. */
  payment: {
    recipientName: string | null
    recipientAccount: string | null
    recipientAccountType: string | null
    message: string | null
    executionDate: string
    transferMethod: string | null
  } | null
  /** The lines of the portal's detail view of the transaction, as the bank labels them. */
  facts: readonly { label: string; text: string }[]
  /** When the sync read it (ISO timestamp). */
  readAt: string
}

const ACCOUNT_TYPES: Record<string, string> = {
  BankGiroNumber: 'bankgiro',
  PlusGiroNumber: 'plusgiro',
  SwedishAccountNumber: 'bankkonto',
}
const METHODS: Record<string, string> = {
  BankGiro: 'Bankgirobetalning',
  PlusGiro: 'Plusgirobetalning',
  SwedishBankAccount: 'Överföring till bankkonto',
  Internal: 'Överföring mellan egna konton',
}

/** Characters the standard Helvetica (WinAnsi) can draw; anything else becomes close to it or "?". */
function drawable(value: string): string {
  return value
    .replace(/[−‐-―]/g, '-')
    .replace(/[    ]/g, ' ')
    .replace(/[^\x20-\x7e¡-ÿ]/g, '?')
}

const kronor = (amount: number) =>
  `${new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)} kr`

/** The page's lines: label and value, the bank's own words where it gave them. */
export function paymentDetailLines(input: PaymentDetailsInput): [string, string][] {
  const lines: [string, string][] = [
    ['Bokföringsdag på kontot', input.row.date],
    ['Belopp', kronor(input.row.amount)],
    ['Bankens text', input.row.description ?? ''],
  ]
  const p = input.payment
  if (p) {
    if (p.recipientName) lines.push(['Mottagare', p.recipientName])
    if (p.recipientAccount) {
      const kind = p.recipientAccountType ? ACCOUNT_TYPES[p.recipientAccountType] : null
      lines.push(['Mottagarens konto', kind ? `${p.recipientAccount} (${kind})` : p.recipientAccount])
    }
    if (p.message) lines.push(['Meddelande / OCR', p.message])
    lines.push(['Utförd', p.executionDate])
    if (p.transferMethod) lines.push(['Betalsätt', METHODS[p.transferMethod] ?? p.transferMethod])
  }
  for (const fact of input.facts) lines.push([fact.label, fact.text])
  return lines.filter(([, value]) => value.trim() !== '')
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = []
  let line = ''
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(next, size) <= width || !line) line = next
    else { out.push(line); line = word }
  }
  if (line) out.push(line)
  return out
}

function drawText(page: PDFPage, text: string, x: number, y: number, font: PDFFont, size: number, grey = false) {
  page.drawText(drawable(text), { x, y, size, font, color: grey ? rgb(0.35, 0.35, 0.35) : rgb(0, 0, 0) })
}

/** The details page, then every page of the bank's receipt as it came. */
export async function buildPaymentDetailsPdf(input: PaymentDetailsInput, receipt: Buffer): Promise<Buffer> {
  const doc = await PDFDocument.create()
  doc.setTitle(drawable(`Northmill betalningsuppgifter ${input.row.date}`))
  doc.setProducer('Accounted')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const page = doc.addPage([595.28, 841.89])
  const left = 56, width = 595.28 - 2 * left
  let y = 841.89 - 72

  drawText(page, 'Betalningsuppgifter från Northmill', left, y, bold, 16)
  y -= 22
  const note = `Sammanställt av Accounted ur Northmills inloggade bankportal ${input.readAt.slice(0, 16).replace('T', ' ')} (UTC). ` +
    'Uppgifterna är bankens egna: betalningslistans utförda betalning och transaktionens detaljvy. ' +
    'Följande sida är bankens transaktionskvittens, oförändrad.'
  for (const line of wrap(drawable(note), font, 9, width)) { drawText(page, line, left, y, font, 9, true); y -= 13 }
  y -= 14

  for (const [label, value] of paymentDetailLines(input)) {
    drawText(page, label, left, y, font, 9, true)
    y -= 13
    for (const line of wrap(drawable(value), bold, 11, width)) { drawText(page, line, left, y, bold, 11); y -= 15 }
    y -= 8
    if (y < 72) break
  }

  const bank = await PDFDocument.load(receipt)
  for (const copied of await doc.copyPages(bank, bank.getPageIndices())) doc.addPage(copied)
  return Buffer.from(await doc.save())
}
