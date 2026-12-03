import { isSettlementAccount } from '@/lib/bookkeeping/counterparty-templates'
import { bankMatchFacts, paymentWindow } from '@/lib/documents/bank-match/facts'
import type { DocumentReading, ReadingFieldName, ReadingValues } from '@/lib/documents/reading/types'
import { ISO_DATE_RE } from '@/lib/invariants'
import { sumOre } from '@/lib/money'
import { isVatBoxAccount } from '@/lib/vat/account-vat-box'
import type { Box, ExtractedField, Payload } from './fields'

/**
 * The figures of a booking form that a document's stored record can show the
 * source of: the total, the VAT and the date. The form names the figure a
 * person points at (a kontering line by its account, the date field, the
 * sum), and the record says where on the document that figure was read
 * (fields.ts: page and bbox). Pure and client-safe.
 */
export const BOOKING_FIGURES = ['total', 'vat', 'date'] as const
export type BookingFigure = (typeof BOOKING_FIGURES)[number]

/**
 * The record fields a figure reads, the first the record holds counting:
 * receipts, invoices and credit notes name their date differently
 * (schemas.ts), and the generic schema has a document date.
 */
const FIGURE_FIELDS: Record<BookingFigure, readonly string[]> = {
  total: ['total_amount'],
  vat: ['vat_amount'],
  date: ['receipt_date', 'invoice_date', 'credit_date', 'document_date'],
}

export function isBookingFigure(value: unknown): value is BookingFigure {
  return typeof value === 'string' && (BOOKING_FIGURES as readonly string[]).includes(value)
}

/**
 * The figure a kontering line stands for, by its account: a VAT account
 * (26xx except the 2650 settlement) is the VAT, a settlement account (bank,
 * receivables, payables, the card) is the total. A cost or income line is
 * neither: the record holds no net figure to point at.
 */
export function figureForAccount(account: string | null | undefined): BookingFigure | null {
  if (!account) return null
  if (isVatBoxAccount(account)) return 'vat'
  if (isSettlementAccount(account)) return 'total'
  return null
}

/** The record's field for a figure: the first of its names with a value. */
export function figureField(payload: Payload | null | undefined, figure: BookingFigure): ExtractedField | null {
  if (!payload) return null
  for (const name of FIGURE_FIELDS[figure]) {
    const field = payload[name]
    if (field && field.normalized != null) return field
  }
  return null
}

/** Where on the document a figure stands: its page and the region read there. */
export interface FigureRegion {
  page: number
  box: Box
}

/** Null when the record has no position for the figure (a photo, a page without a text layer). */
export function figureRegion(payload: Payload | null | undefined, figure: BookingFigure | null): FigureRegion | null {
  if (!figure) return null
  const field = figureField(payload, figure)
  if (!field || field.page == null || field.page < 1 || !field.bbox) return null
  return { page: field.page, box: field.bbox }
}

/**
 * What the document holds, as the checks before booking compare it
 * (booking-checks.ts): from the document's one reading (readingFigures, every
 * company has it), else from its stored record (underlagFigures).
 */
export interface UnderlagFigures {
  total: number | null
  vat: number | null
  /** ISO date. */
  date: string | null
  /** ISO code as read; null when the document names none. */
  currency: string | null
  /**
   * The days a payment of the document may fall on (bank-match/facts.ts
   * paymentWindow), inclusive ISO dates; only the reading knows it.
   */
  paymentWindow?: { start: string; end: string } | null
}

export function underlagFigures(payload: Payload | null | undefined): UnderlagFigures {
  const amount = (figure: 'total' | 'vat') => {
    const value = figureField(payload, figure)?.normalized
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  const date = figureField(payload, 'date')?.normalized
  const currency = payload?.currency?.normalized
  return {
    total: amount('total'),
    vat: amount('vat'),
    date: typeof date === 'string' && ISO_DATE_RE.test(date) ? date : null,
    currency: typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null,
  }
}

function readingValue<K extends ReadingFieldName>(reading: DocumentReading, field: K): ReadingValues[K] | null {
  return (reading.fields[field]?.value ?? null) as ReadingValues[K] | null
}

/**
 * The figures of the document's one reading (lib/documents/reading): the
 * amount due, the VAT of its breakdown, the issue date, the currency, and the
 * days a payment of it may fall on, the window match on arrival pairs it with
 * a bank row by (a receipt: five days before its date to ten after; an
 * invoice: its date to its due date, with their margins).
 */
export function readingFigures(reading: DocumentReading): UnderlagFigures {
  const total = readingValue(reading, 'amount_due_for_payment')
  const breakdown = readingValue(reading, 'vat_breakdown')
  const taxes = Array.isArray(breakdown)
    ? breakdown.map((row) => row?.vat_category_tax_amount).filter((tax): tax is number => typeof tax === 'number' && Number.isFinite(tax))
    : []
  const issued = readingValue(reading, 'invoice_issue_date')
  const date = typeof issued === 'string' && ISO_DATE_RE.test(issued.slice(0, 10)) ? issued.slice(0, 10) : null
  const currency = readingValue(reading, 'invoice_currency_code')
  // Anchored on the issue date: without one there is no date to check.
  const facts = date ? bankMatchFacts(reading, null, date) : null
  const window = facts ? paymentWindow(facts) : null
  return {
    total: typeof total === 'number' && Number.isFinite(total) ? total : null,
    vat: taxes.length > 0 ? sumOre(taxes) : null,
    date,
    currency: typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null,
    paymentWindow: window ? { start: window.start, end: window.end } : null,
  }
}

/**
 * The figures the checks compare: each from the reading when it has one (the
 * resolved value wins where the two disagree), else from the stored record.
 * The payment window is the reading's alone.
 */
export function checkFigures(reading: UnderlagFigures | null | undefined, record: UnderlagFigures): UnderlagFigures {
  if (!reading) return record
  return {
    total: reading.total ?? record.total,
    vat: reading.vat ?? record.vat,
    date: reading.date ?? record.date,
    currency: reading.currency ?? record.currency,
    paymentWindow: reading.paymentWindow ?? null,
  }
}
