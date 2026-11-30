import { isSettlementAccount } from '@/lib/bookkeeping/counterparty-templates'
import { ISO_DATE_RE } from '@/lib/invariants'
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

/** What the record says the document holds, as the checks before booking compare it. */
export interface UnderlagFigures {
  total: number | null
  vat: number | null
  /** ISO date. */
  date: string | null
  /** ISO code as read; null when the record names none. */
  currency: string | null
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
