/**
 * "Bokför mot kundfordringar": the company's own sales invoice, issued in
 * another invoicing system and come into the Inkorg as a document, booked
 * as the sale it is under faktureringsmetoden. Outside kontantmetoden a
 * sale on credit is booked as soon as it can be, not when it is paid (BFL
 * 5 kap. 2 § första stycket; the third stycke is kontantmetoden): Debit 1510
 * Kundfordringar, Credit 30xx Försäljning and 26xx Utgående moms per sats,
 * on the invoice date, with the document as the verifikat's underlag.
 *
 * The lines are the ones an invoice issued in Accounted books on
 * registration (buildInvoiceRegistrationLines), fed with the rows the
 * reading proposes, one per moms sats (rowsFromReading, as a sale: never
 * reverse charge), and the document's own moms over them
 * (allocateDocumentVat). So a sale books the same accounts whichever door
 * it came through.
 *
 * Figures are proposed only when the document proves them, never worked out
 * here in its place: the moms of each sats is the one the document states
 * (its moms, or its moms specification when it has several satser; without
 * one, the moms on each sats' base, taken only when those sum to its moms
 * total), the
 * rows' moms sums to it to the öre, the rows' net is the net it states
 * (where it states one), and the rows' total with that moms is
 * the document's total, or that total before a rounding to whole kronor
 * (booked on 3740, as the registration does). Anything else, a moms the
 * reading did not find, a sats the stated moms does not fit, a total that
 * does not tie, a row or a read line below zero (a ROT or RUT deduction on
 * 1513, a förskott on 2420 or a rabatt, which the reading cannot tell apart),
 * gives no lines: the form opens with blank rows, and the person books from
 * the document beside it.
 *
 * A 0 % row of a momsregistrerad company names no revenue account: the
 * reading does not say whether the sale was exported, sold to a buyer in
 * another EU country, under omvänd betalningsskyldighet or momsfri, and
 * each lands in its own ruta, so the person picks it. A company that is not
 * momsregistrerad charges no moms: its one row is the sum of its read lines
 * (rowOfReadLines) or the net it states,
 * booked as the invoice path books its own sales. A document of such a company that
 * states moms anyway gets no lines: felaktigt debiterad mervärdesskatt
 * (ML 2023:200 2 kap. 12 §) is owed to the state all the same (16 kap.
 * 23 §), never revenue. A foreign-currency document gets the accounts without amounts:
 * its kronor are typed, as Bokför direkt refuses the face amount
 * (book-direct-prefill). A document not known to be a sale (ownInvoiceIsSale:
 * a credit note, or one made the company's own before that was written down)
 * gets no lines, nor does a moms specification that does not fit the rows
 * (statedVatByRate).
 *
 * Nothing is registered in the kundreskontra: the invoice was not issued
 * here. Its payment is booked against 1510 when it reaches the bank.
 *
 * Pure: the dialog shows these and the person adjusts them before booking.
 */
import type { EntityType, InvoiceExtractionResult, InvoiceItem } from '@/types'
import { getRevenueAccount } from '@/lib/bookkeeping/invoice-accounts'
import { buildInvoiceDescription, buildInvoiceRegistrationLines } from '@/lib/bookkeeping/invoice-lines'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { rateOfStatedVat } from '@/lib/bookkeeping/gross-split'
import { headerOreRounding } from '@/lib/bookkeeping/invoice-rounding'
import { isNotVatRegistered, type VatRegistration } from '@/lib/bookkeeping/vat-registration'
import { ownInvoiceIsSale } from '@/lib/documents/inbox-kind'
import { normalizeDate } from '@/lib/documents/extract/fields'
import { equalOre, roundOre, sumOre } from '@/lib/money'
import { rowsFromReading, type ReadingRow, type ReadingRows } from '@/lib/supplier-invoices/reading-rows'
import { allocateDocumentVat, type StatedRateVat } from '@/lib/vat/document-vat'
import { normalizeVatRateToFraction } from '@/lib/vat/vat-rate-unit'

export interface OwnSaleLine {
  account_number: string
  debit_amount: number
  credit_amount: number
  description: string
}

export interface OwnSale {
  /** The number the invoice carries, '' when none was read. */
  invoiceNumber: string
  /** yyyy-MM-dd: the invoice date, the day the sale is booked on; null when none was read. */
  invoiceDate: string | null
  /** The verifikat's text, as an invoice issued here gets it: "Kundfaktura 553". */
  description: string
  lines: OwnSaleLine[]
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? roundOre(value) : null

/** A line of a moms specification with nothing on it: a base and a moms both read as zero. */
function emptyEntry(entry: { base?: unknown; amount?: unknown } | null | undefined): boolean {
  return finite(entry?.base) === 0 && finite(entry?.amount) === 0
}

/**
 * Whether the document states moms anywhere: a moms total, a sats or a moms
 * in its moms specification, or a row with a sats. Read off the reading as it
 * is, before rowsFromReading drops a moms of zero beside rows that charge one.
 */
function statesVat(reading: InvoiceExtractionResult): boolean {
  if ((finite(reading.totals?.vatAmount) ?? 0) !== 0) return true
  const specification = (reading.vatBreakdown ?? []).filter((entry) => !emptyEntry(entry))
  if (specification.some((entry) => (finite(entry?.amount) ?? 0) !== 0 || normalizeVatRateToFraction(entry?.rate) > 0)) {
    return true
  }
  return (reading.lineItems ?? []).some((line) => normalizeVatRateToFraction(line.vatRate) > 0)
}

/**
 * The one row a reading with totals and no read lines gives: the net at the
 * Swedish sats its stated moms is of that net (rateOfStatedVat), or, for a
 * document without moms or a company that charges none, the net it states
 * (else its total) at 0 %, so a total rounded to whole kronor still ties
 * through 3740. None when the moms fits no one sats.
 */
function rowFromTotals(reading: InvoiceExtractionResult, read: ReadingRows, vatRegistered: boolean): ReadingRow[] {
  const total = read.invoiceTotal as number
  const description = ''
  const subtotal = finite(reading.totals?.subtotal)
  const statedNet = subtotal != null && subtotal > 0 ? subtotal : null
  if (!vatRegistered || read.invoiceVat === 0) return [{ description, amount: statedNet ?? total, vat_rate: 0 }]
  const vat = read.invoiceVat as number
  const net = statedNet ?? roundOre(total - vat)
  const rate = rateOfStatedVat(vat, net)
  return rate == null ? [] : [{ description, amount: net, vat_rate: rate }]
}

/**
 * The one row the read lines of a company that is not momsregistrerad give:
 * their sum at 0 %, so the checks below hold it to the document's net and
 * total. rowsFromReading gives such a company one row at the document's
 * total (a purchase's moms is its cost), which would tie whatever the lines
 * say. None for a line whose amount was not read.
 */
function rowOfReadLines(reading: InvoiceExtractionResult, read: ReadingRows): ReadingRow[] {
  const amounts = (reading.lineItems ?? []).map((line) => finite(line.lineTotal))
  if (amounts.some((amount) => amount == null)) return []
  return [{ description: read.rows[0]?.description ?? '', amount: sumOre(amounts as number[]), vat_rate: 0 }]
}

/**
 * The moms the document states per charging sats of the rows: its moms
 * total where the rows charge one sats, its moms specification where they
 * charge several (one entry per sats, each one of the rows' satser, summing
 * to the moms total). 'computed' where several satser come with no
 * specification: each sats' moms is then the moms on its base, which the
 * caller takes only when it sums to the document's moms total to the öre.
 *
 * A line with nothing on it is no part of the specification.
 *
 * Null when a specification is there and does not fit the rows, whatever
 * their number of satser: it names a sats the rows do not charge or misses
 * one they do (rows read off the totals at one sats where the document
 * specifies two), its moms for the one sats is not the moms total, an entry
 * carries moms at a sats that could not be read (as 0 %), or it has a 0 %
 * part the rows do not carry.
 */
function statedVatByRate(
  reading: InvoiceExtractionResult,
  invoiceVat: number,
  rows: ReadingRow[],
): StatedRateVat[] | 'computed' | null {
  const charging = [...new Set(rows.map((row) => row.vat_rate).filter((rate) => rate > 0))]
  const specified: { rate: number; vatAmount: number | null }[] = []
  for (const entry of reading.vatBreakdown ?? []) {
    if (emptyEntry(entry)) continue
    const rate = roundOre(normalizeVatRateToFraction(entry?.rate))
    const amount = finite(entry?.amount)
    if (rate === 0) {
      if ((amount ?? 0) !== 0) return null
      if ((finite(entry?.base) ?? 0) !== 0 && !rows.some((row) => row.vat_rate === 0)) return null
      continue
    }
    // A sats printed on two lines (goods and services at 25 %): its moms is the two together.
    const same = specified.find((s) => s.rate === rate)
    if (same) same.vatAmount = same.vatAmount == null || amount == null ? null : sumOre([same.vatAmount, amount])
    else specified.push({ rate, vatAmount: amount })
  }
  if (specified.length === 0) {
    if (charging.length <= 1) return charging.map((rate) => ({ rate, vatAmount: invoiceVat }))
    return 'computed'
  }
  const covers = specified.length === charging.length && charging.every((rate) => specified.some((s) => s.rate === rate))
  if (!covers) return null
  if (charging.length === 1) {
    const amount = specified[0].vatAmount
    return amount == null || equalOre(amount, invoiceVat) ? [{ rate: charging[0], vatAmount: invoiceVat }] : null
  }
  const stated = specified.flatMap((s) => (s.vatAmount == null ? [] : [{ rate: s.rate, vatAmount: s.vatAmount }]))
  return stated.length === specified.length && equalOre(sumOre(stated.map((s) => s.vatAmount)), invoiceVat) ? stated : null
}

export function ownSaleBooking(
  reading: InvoiceExtractionResult | null,
  company: { vatRegistered: VatRegistration; entityType: EntityType | null },
): OwnSale {
  const invoice = reading?.invoice
  const invoiceNumber = invoice?.invoiceNumber?.trim() ?? ''
  const invoiceDate = normalizeDate(invoice?.invoiceDate)
  const description = buildInvoiceDescription('Kundfaktura', invoiceNumber || null)
  const none: OwnSale = { invoiceNumber, invoiceDate, description, lines: [] }
  // The legal form decides the revenue accounts: never guessed.
  if (!reading || !company.entityType || !ownInvoiceIsSale(reading)) return none
  // A read line below zero: a ROT or RUT deduction (1513), a förskott already
  // invoiced (2420) or a rabatt, which the reading cannot tell apart, and
  // which rowsFromReading can fold into a row that still ties.
  if ((reading.lineItems ?? []).some((line) => (finite(line.lineTotal) ?? 0) < 0)) return none

  const vatRegistered = !isNotVatRegistered(company.vatRegistered)
  if (!vatRegistered && statesVat(reading)) return none
  const read = rowsFromReading(
    {
      lineItems: reading.lineItems ?? [],
      totals: reading.totals ?? { subtotal: null, vatAmount: null, total: null },
      vatBreakdown: reading.vatBreakdown ?? [],
      invoice: invoice ?? { invoiceNumber: null, invoiceDate: null, dueDate: null, paymentReference: null, currency: 'SEK' },
    },
    // A sale: its moms is the company's own output moms, never a reverse-charge purchase.
    { vatRegistered, reverseCharge: false },
  )
  const total = read.invoiceTotal
  if (total == null || total <= 0) return none
  // A momsregistrerad company's moms is the document's own figure or none.
  const invoiceVat = vatRegistered ? read.invoiceVat : 0
  if (invoiceVat == null) return none

  const rows =
    read.rows.length === 0
      ? rowFromTotals(reading, read, vatRegistered)
      : vatRegistered
        ? read.rows.filter((row) => row.amount !== 0)
        : rowOfReadLines(reading, read)
  if (rows.length === 0 || rows.some((row) => row.amount < 0)) return none
  if (!vatRegistered && rows.some((row) => row.vat_rate !== 0)) return none

  const stated = statedVatByRate(reading, invoiceVat, rows)
  if (stated == null) return none
  const vat = allocateDocumentVat(
    rows.map((row) => ({ lineTotal: roundOre(row.amount), rate: row.vat_rate })),
    stated === 'computed' ? null : stated,
  )
  if (!vat.ok || !equalOre(sumOre(vat.lineVat), invoiceVat)) return none

  const items: InvoiceItem[] = rows.map((row, index) => ({
    id: '',
    invoice_id: '',
    sort_order: index,
    line_type: 'product',
    description: row.description,
    quantity: 1,
    unit: 'st',
    unit_price: roundOre(row.amount),
    line_total: roundOre(row.amount),
    // Percent, as invoice items carry it.
    vat_rate: Math.round(row.vat_rate * 100),
    vat_amount: vat.lineVat[index],
    created_at: '',
  }))
  const subtotal = sumOre(items.map((item) => item.line_total))
  // The net the document states, where it states one, is the rows' net.
  const statedNet = finite(reading.totals?.subtotal)
  if (statedNet != null && !equalOre(statedNet, subtotal)) return none
  const rowsTotal = roundOre(subtotal + invoiceVat)

  const currency = invoice?.currency?.trim().toUpperCase() || 'SEK'
  const foreign = !isLedgerCurrency(currency)
  const ore = headerOreRounding({ currency, total, vat: invoiceVat }, { total: rowsTotal, vat: invoiceVat })
  // The rows tie to the document's total, or to it before its öresavrundning.
  if (!equalOre(rowsTotal, total) && ore === 0) return none

  const built = buildInvoiceRegistrationLines(
    {
      id: '',
      invoice_number: invoiceNumber || null,
      // Built in kronor even for a foreign document, whose amounts are dropped below.
      currency: 'SEK',
      exchange_rate: null,
      // Each row's own sats decides its treatment; a 0 % row reads as momsfri.
      vat_treatment: 'standard_25',
      subtotal,
      vat_amount: invoiceVat,
      total: roundOre(rowsTotal + ore),
      items,
    },
    company.entityType,
    invoiceNumber || '',
  )

  const zeroRatedAccount = getRevenueAccount('exempt', company.entityType)
  const lines = built.map((line) => ({
    account_number: vatRegistered && line.credit_amount > 0 && line.account_number === zeroRatedAccount ? '' : line.account_number,
    debit_amount: foreign ? 0 : line.debit_amount,
    credit_amount: foreign ? 0 : line.credit_amount,
    description: (line.line_description ?? '').trim(),
  }))
  return { invoiceNumber, invoiceDate, description, lines }
}
