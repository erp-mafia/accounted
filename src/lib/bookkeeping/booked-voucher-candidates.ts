/**
 * The posted verifikat that may already book an open invoice: what "Koppla
 * till verifikat" offers on an unbooked supplier invoice
 * (lib/supplier-invoices/link-booked.ts) and customer invoice
 * (lib/invoices/link-booked-invoice.ts). A company that moves here with an SIE file has
 * its purchases and sales in the books but no reskontra, and Bokför on an
 * invoice it registers would book the cost or the sale, and the moms, twice.
 *
 * Only the search lives here. Whether a verifikat found is the invoice's own
 * is each ledger's rule, asked again when it is linked.
 *
 * Found by its net on the ledger's own accounts, which is the amount the
 * invoice stands there with, within SEARCH_DAYS of the invoice date. That is wider than the
 * corridor voucherCorroborationWarnings accepts without a warning (14 days
 * before, 90 after): one outside it is offered last, with its warning.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, daysBetweenIso } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { roundOre } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { fetchEntriesWithAccountLines, fetchLinesByEntryIds, type AccountLinesEntry } from './entry-lines'
import { findImportedStornoPairs } from './imported-storno-pairs'
import { NOT_AN_INVOICE_SOURCE_TYPES } from './journal-entry-source-types'
import { formatVoucher } from './voucher-series-resolver'

const SEARCH_DAYS = 180
const MAX_CANDIDATES = 20

export interface BookedVoucherLine {
  id: string
  journal_entry_id: string
  sort_order: number | null
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
  currency: string | null
  line_description: string | null
  dimensions: Record<string, string> | null
}

/** A verifikat the dialog offers. */
export interface BookedVoucherCandidate {
  journal_entry_id: string
  label: string
  entry_date: string
  description: string | null
  warnings: Array<{ code: string; message_sv: string; message_en: string }>
}

const groupOf = (prefix: string) => Array.from({ length: 10 }, (_, digit) => `${prefix}${digit}`)

/**
 * The accounts an invoice stands on, the side it stands there (credit 1), and
 * the source type of the verifikat Accounted posts for one itself: with a
 * source_id that verifikat is another invoice's, or this one's own, which
 * Bokför hands back. An integration may post one that names no invoice.
 */
const LEDGERS = {
  supplier: { accounts: groupOf('244'), sign: 1, ownSourceType: 'supplier_invoice_registered' },
  customer: { accounts: groupOf('151'), sign: -1, ownSourceType: 'invoice_created' },
} as const

/** Whether the verifikat is one Accounted posted for an invoice (LEDGERS): not offered, and refused when it is linked, also where that invoice names none. */
export function isAnInvoicesOwnVoucher(
  ledger: keyof typeof LEDGERS,
  entry: { source_type: string | null; source_id: string | null },
): boolean {
  return entry.source_type === LEDGERS[ledger].ownSourceType && !!entry.source_id
}

/**
 * The posted verifikat whose net on the ledger's accounts is the invoice's
 * (`isAmount`), each with every line it has and what speaks against it on
 * either ledger: another verifikat that takes it out again, as an imported
 * storno does. Said, not left out: a kreditfaktura of the same day looks the
 * same, and with an empty list the invoice would be booked a second time.
 */
export async function findBookedVouchers(
  supabase: SupabaseClient,
  companyId: string,
  search: { ledger: keyof typeof LEDGERS; isAmount: (net: number) => boolean; invoiceDate: string },
): Promise<Array<{ entry: AccountLinesEntry; lines: BookedVoucherLine[]; warnings: BookedVoucherCandidate['warnings'] }>> {
  const { accounts, sign } = LEDGERS[search.ledger]

  const entries = await fetchEntriesWithAccountLines(supabase, companyId, {
    start: addDaysIso(search.invoiceDate, -SEARCH_DAYS),
    end: addDaysIso(search.invoiceDate, SEARCH_DAYS),
    accounts,
    statuses: ['posted'],
    allLines: false,
  })
  if (!entries) throw new Error('booked voucher search: get_entries_with_account_lines is not in this database')

  const booking: AccountLinesEntry[] = []
  // The amount the other way: a payment, a kreditfaktura, or an imported storno.
  const opposite: AccountLinesEntry[] = []
  for (const entry of entries) {
    const source = entry.source_type ?? ''
    if (source === 'opening_balance' || NOT_AN_INVOICE_SOURCE_TYPES.has(source)) continue
    if (isAnInvoicesOwnVoucher(search.ledger, entry)) continue
    const net = entry.lines.reduce((sum, line) => sum + Number(line.credit_amount ?? 0) - Number(line.debit_amount ?? 0), 0)
    const booked = roundOre(sign * net)
    if (search.isAmount(Math.abs(booked))) (booked > 0 ? booking : opposite).push(entry)
  }
  if (booking.length === 0) return []

  // A storno moved out of a locked year leaves its original posted
  // (standingStornoOf, asked again when one is linked).
  const { data: stornos, error } = await readInSlices<{ reverses_id: string }>(
    booking.map((entry) => entry.id),
    (ids) =>
      supabase
        .from('journal_entries')
        .select('reverses_id')
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .in('reverses_id', ids),
  )
  if (error) throw dbError(error)
  const reversed = new Set(stornos.map((storno) => storno.reverses_id))
  const standing = booking.filter((entry) => !reversed.has(entry.id))
  if (standing.length === 0) return []

  const lines = await fetchLinesByEntryIds<BookedVoucherLine>(
    supabase,
    [...standing, ...opposite].map((entry) => entry.id),
    'id, journal_entry_id, sort_order, account_number, debit_amount, credit_amount, currency, line_description, dimensions',
  )
  const linesOf = ({ id }: AccountLinesEntry) =>
    lines
      .filter((line) => line.journal_entry_id === id)
      .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
  const pairs = findImportedStornoPairs([...standing, ...opposite].map((entry) => ({ ...entry, lines: linesOf(entry) })))
  return standing.map((entry) => {
    const pair = pairs.find((ids) => ids.includes(entry.id))
    const other = pair && opposite.find(({ id }) => pair.includes(id))
    return { entry, lines: linesOf(entry), warnings: other ? [takenBackWarning(formatVoucher(entry), formatVoucher(other))] : [] }
  })
}

const takenBackWarning = (label: string, other: string): BookedVoucherCandidate['warnings'][number] => ({
  code: 'LINK_TAKEN_BACK',
  message_sv: `Verifikation ${label} tas ut av ${other}, som har samma konton och belopp åt andra hållet. Koppla bara om ${other} är något annat än en rättelse, till exempel en kreditfaktura.`,
  message_en: `Verifikat ${label} is cancelled out by ${other}, which has the same accounts and amounts the other way. Link it only if ${other} is something other than a correction, such as a credit note.`,
})

/** The likeliest first: the fewest warnings, then the date nearest the invoice's. */
export function rankBookedVouchers(
  candidates: readonly BookedVoucherCandidate[],
  invoiceDate: string,
): BookedVoucherCandidate[] {
  const distance = (candidate: BookedVoucherCandidate) => Math.abs(daysBetweenIso(invoiceDate, candidate.entry_date))
  return [...candidates]
    .sort((a, b) => a.warnings.length - b.warnings.length || distance(a) - distance(b))
    .slice(0, MAX_CANDIDATES)
}
