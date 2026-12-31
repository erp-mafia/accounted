import 'server-only'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { roundOre } from '@/lib/money'
import { drawable, Writer } from './pdf'
import type { StatementAccount } from './statement'

export interface RepaymentSummary {
  account: string
  name: string | null
  before: number
  paid: number
  left: number
}

export interface OwnerDebtStatementPdfInput {
  /** The verifikat this is the avräkning of; absent on the specification downloaded from the page. */
  repayment?: { voucher: string; date: string; rows: RepaymentSummary[] }
  company: { name: string; orgNumber: string | null }
  from: string
  through: string
  accounts: StatementAccount[]
  computedAt: string
}

const nf2 = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const kr = (n: number) => nf2.format(n)

export async function renderOwnerDebtStatementPdf(input: OwnerDebtStatementPdfInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const title = input.repayment
    ? `Avräkning av skuld till ägare, ${input.repayment.voucher} ${input.repayment.date}`
    : `Skuldspecifikation ${input.from} - ${input.through}`
  doc.setTitle(drawable(title))
  doc.setCreator('Accounted')
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const who = `${input.company.name}${input.company.orgNumber ? `, ${input.company.orgNumber}` : ''}`
  const w = new Writer(doc, font, bold, `Sammanställt av Accounted (Ägarskuld) ${input.computedAt}. ${who}.`)

  w.text(input.repayment ? title : `Skuldspecifikation: skuld till ägare ${input.from} - ${input.through}`, { size: 14, bold: true, gap: 6 })
  w.text(who)
  w.text('Ur huvudboken. Makulerade verifikat och deras makuleringar räknas inte. Positivt saldo är bolagets skuld till ägaren.', { gap: 8 })

  if (input.repayment) {
    w.text('Utbetalningen är en avbetalning på bolagets skuld till ägaren.', { size: 11, bold: true })
    w.table(
      ['Konto', 'Namn', 'Skuld före', 'Avbetalat', 'Kvar'],
      [45, 230, 80, 80, 80],
      ['l', 'l', 'r', 'r', 'r'],
      input.repayment.rows.map((r) => [r.account, (r.name ?? '').slice(0, 55), kr(r.before), kr(r.paid), kr(r.left)]),
      9,
    )
    w.text('Kontots rörelser under året fram till utbetalningsdagen:', { size: 11, bold: true })
  }

  for (const a of input.accounts) {
    w.text(`${a.account} ${a.name ?? ''}`.trim(), { size: 11, bold: true })
    w.table(
      ['Datum', 'Verifikat', 'Text', 'Skulden ökar', 'Skulden minskar', 'Saldo'],
      [52, 42, 208, 70, 70, 72],
      ['l', 'l', 'l', 'r', 'r', 'r'],
      [
        [input.from, '', 'Ingående saldo', '', '', kr(a.opening)],
        ...a.rows.map((r) => [r.date, r.voucher, r.text.slice(0, 52), r.increase ? kr(r.increase) : '', r.decrease ? kr(r.decrease) : '', kr(r.balance)]),
        [input.through, '', 'Utgående saldo', '', '', kr(a.closing)],
      ],
    )
  }
  if (!input.repayment) w.text(`Summa skuld till ägaren ${input.through}: ${kr(roundOre(input.accounts.reduce((n, a) => n + a.closing, 0)))} kr`, { size: 11, bold: true })
  return doc.save()
}
