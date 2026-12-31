import 'server-only'
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib'
import type { CreditedAmount, SchedulePeriod, ScheduleStep } from './credited-interest'

/**
 * The underlag of a kontoförd-ränta verifikat: what was computed, how, and from what, so the amounts can
 * be followed krona by krona. Compiled by Accounted and marked as such.
 */
export interface OwnerDebtPdfInput {
  company: { name: string; orgNumber: string | null }
  entryDate: string
  description: string
  amount: CreditedAmount
  accounts: { interest: string; tax: string; credit: string }
  ownerAccounts: string[]
  rates: { year: number; ratePct: number | null }[]
  marginPct: number
  /** Every period, booked and new (the correction lists them all). */
  periods: SchedulePeriod[]
  /** The day-by-day computation: the new period's days, or every day for a correction. */
  steps: ScheduleStep[]
  adjustments: { ref: string; text: string }[]
  computedAt: string
}

export function drawable(value: string): string {
  return value
    .replace(/[\u2212\u2010-\u2015]/g, '-')
    .replace(/[\u00a0\u2007\u2009\u202f]/g, ' ')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e\u00a1-\u00ff]/g, '?')
}

const nf2 = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const kr = (n: number) => nf2.format(n)
const krOrDash = (n: number | null | undefined) => (n === null || n === undefined ? '-' : kr(n))

const A4: [number, number] = [595.28, 841.89]
const MARGIN = 40

export class Writer {
  page!: PDFPage
  y = 0
  constructor(private doc: PDFDocument, private font: PDFFont, private bold: PDFFont, private footer: string) {
    this.newPage()
  }
  newPage() {
    this.page = this.doc.addPage(A4)
    this.y = A4[1] - MARGIN
    this.page.drawText(drawable(this.footer), { x: MARGIN, y: 20, size: 7, font: this.font, color: rgb(0.4, 0.4, 0.4) })
  }
  ensure(h: number) {
    if (this.y - h < MARGIN) this.newPage()
  }
  text(value: string, opts: { size?: number; bold?: boolean; gap?: number } = {}) {
    const size = opts.size ?? 9
    const font = opts.bold ? this.bold : this.font
    for (const line of wrap(drawable(value), font, size, A4[0] - 2 * MARGIN)) {
      this.ensure(size + 3)
      this.page.drawText(line, { x: MARGIN, y: this.y - size, size, font })
      this.y -= size + 3
    }
    this.y -= opts.gap ?? 2
  }
  table(headers: string[], widths: number[], align: ('l' | 'r')[], rows: string[][], size = 7.5) {
    const row = (cells: string[], font: PDFFont) => {
      this.ensure(size + 3)
      let x = MARGIN
      cells.forEach((cell, i) => {
        const t = drawable(cell)
        const w = font.widthOfTextAtSize(t, size)
        this.page.drawText(t, { x: align[i] === 'r' ? x + widths[i] - w - 2 : x, y: this.y - size, size, font })
        x += widths[i]
      })
      this.y -= size + 3
    }
    row(headers, this.bold)
    for (const r of rows) {
      if (this.y - (size + 3) < MARGIN) {
        this.newPage()
        row(headers, this.bold)
      }
      row(r, this.font)
    }
    this.y -= 4
  }
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = []
  let line = ''
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word
    if (font.widthOfTextAtSize(next, size) <= width || !line) line = next
    else {
      out.push(line)
      line = word
    }
  }
  if (line) out.push(line)
  return out
}

export async function renderOwnerDebtPdf(input: OwnerDebtPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.setTitle(drawable(input.description))
  doc.setCreator('Accounted')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const w = new Writer(doc, font, bold, `Sammanställt av Accounted (Ägarskuld) ${input.computedAt}. ${input.company.name}${input.company.orgNumber ? ` ${input.company.orgNumber}` : ''}.`)

  w.text('Underlag: kontoförd ränta på skuld till ägare', { size: 14, bold: true, gap: 6 })
  w.text(`${input.company.name}${input.company.orgNumber ? `, ${input.company.orgNumber}` : ''}`)
  w.text(`Verifikat: ${input.description}, daterat ${input.entryDate}.`, { gap: 8 })

  w.text('Belopp', { size: 11, bold: true })
  w.table(
    ['Konto', 'Avser', 'Debet', 'Kredit'],
    [70, 280, 80, 80],
    ['l', 'l', 'r', 'r'],
    [
      [input.accounts.interest, 'Räntekostnad (brutto)', input.amount.gross > 0 ? kr(input.amount.gross) : '', input.amount.gross < 0 ? kr(-input.amount.gross) : ''],
      [input.accounts.tax, 'Avdragen preliminärskatt 30 % (AGI ruta 496)', input.amount.tax < 0 ? kr(-input.amount.tax) : '', input.amount.tax > 0 ? kr(input.amount.tax) : ''],
      [input.accounts.credit, 'Krediteras ägaren (netto)', input.amount.net < 0 ? kr(-input.amount.net) : '', input.amount.net > 0 ? kr(input.amount.net) : ''],
    ],
    9,
  )

  w.text('Så räknas räntan', { size: 11, bold: true })
  w.text(
    `Skulden till ägaren är summan av rörelserna på kontona ${input.ownerAccounts.join(', ')} (lån, utlägg, beslutad och utbetald utdelning, löneskuld), kredit ökar skulden. ` +
      'Mellan två datum ger skulden efter det tidigare datumet ränta: skuld × dagar × räntesats / 365, med räntesatsen för det senare datumets år; varje 31 december är ett eget datum. ' +
      'Räntan summeras oavrundad. Vid varje kontoförd ränta krediteras avrundad summa (hela kronor), öresdifferensen följer med till nästa period. ' +
      'Skatt är 30 % av avrundad bruttoränta, avrundad. Nettot krediteras ägarens konto och ger ränta från samma dag tills det tas ut (ränta på ränta).',
  )
  w.text(`Räntesats: statslåneräntan 30 november året före + ${kr(input.marginPct)} procentenheter.`)
  w.table(['År', 'Räntesats'], [60, 80], ['l', 'r'], input.rates.map((r) => [String(r.year), r.ratePct === null ? 'okänd' : `${kr(r.ratePct)} %`]), 8)
  if (input.adjustments.length > 0) {
    w.text('Justeringar av huvudboken som beräkningen gör:', { bold: true })
    for (const a of input.adjustments) w.text(`- ${a.ref}: ${a.text}`)
  }
  w.text('Makulerade verifikat och deras makuleringar (och annullerade par) räknas inte.', { gap: 8 })

  w.text('Perioderna', { size: 11, bold: true })
  w.table(
    ['Från', 'Till', 'Verifikat', 'Bokf. brutto', 'Rätt brutto', 'Diff', 'Bokf. skatt', 'Rätt skatt', 'Diff'],
    [52, 52, 92, 52, 52, 45, 52, 52, 45],
    ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r', 'r'],
    input.periods.map((p) => [
      p.from,
      p.through,
      p.bookedRefs.map((r) => r.split(' ')[0]).join('+') || (p.booked === null ? 'ny' : ''),
      krOrDash(p.booked?.gross),
      kr(p.correct.gross),
      p.booked ? kr(p.difference.gross) : '',
      krOrDash(p.booked?.tax),
      kr(p.correct.tax),
      p.booked ? kr(p.difference.tax) : '',
    ]),
  )

  w.text('Beräkningen dag för dag för perioden', { size: 11, bold: true })
  w.table(
    ['Datum', 'Dagar', 'Ränta %', 'Skuld före', 'Ränta', 'Händelse', 'Skuld efter'],
    [55, 30, 38, 75, 58, 184, 75],
    ['l', 'r', 'r', 'r', 'r', 'l', 'r'],
    input.steps.flatMap((s) => {
      const events = s.movements.map((m) => `${m.ref.split(' ')[0]} ${kr(m.amount)}`)
      if (s.credited) events.push(`kontoförd ${kr(s.credited.gross)} (netto ${kr(s.credited.net)})`)
      const lines: string[] = []
      for (const e of events) {
        const last = lines[lines.length - 1]
        if (last !== undefined && `${last}; ${e}`.length <= 46) lines[lines.length - 1] = `${last}; ${e}`
        else lines.push(e)
      }
      const first = [s.date, String(s.days), kr(s.ratePct), kr(s.debtBefore), s.interest.toFixed(4).replace('.', ','), lines[0] ?? '', kr(s.debtAfter)]
      return [first, ...lines.slice(1).map((l) => ['', '', '', '', '', l, ''])]
    }),
  )
  return doc.save()
}
