/**
 * The posted verifikat that may already book an open invoice: what "Koppla
 * till verifikat" offers on an unbooked supplier invoice
 * (lib/supplier-invoices/link-booked.ts) and customer invoice
 * (lib/invoices/link-booked-invoice.ts). A company that moves here with an SIE file has
 * its purchases and sales in the books but no reskontra, and Bokför on an
 * invoice it registers would book the cost or the sale, and the moms, twice.
 *
 * Here are the search and which verifikat are taken by an invoice already
 * (takenVouchers). Whether one found is the invoice's own is each ledger's
 * rule. Both are asked again when it is linked.
 *
 * Found by its net on the ledger's own accounts, which is the amount the
 * invoice stands there with, within SEARCH_DAYS of the invoice date. That is wider than the
 * corridor voucherCorroborationWarnings accepts without a warning (14 days
 * before, 90 after): one outside it is offered last, with its warning.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { mapWithConcurrency } from '@/lib/concurrency'
import { correctedVouchersOf } from '@/lib/core/bookkeeping/correction-chain'
import { addDaysIso, daysBetweenIso, todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { roundOre } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { fetchEntriesWithAccountLines, fetchLinesByEntryIds, type AccountLinesEntry } from './entry-lines'
import { laterMirrorsOf } from './imported-storno-pairs'
import { NOT_AN_INVOICE_SOURCE_TYPES } from './journal-entry-source-types'
import { formatVoucher } from './voucher-series-resolver'

const SEARCH_DAYS = 180
const MAX_CANDIDATES = 100
const CHAINS_IN_FLIGHT = 5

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

/** What the dialog gets: the likeliest first, and how many of the amount are left out of it. */
export interface BookedVoucherOffer {
  candidates: BookedVoucherCandidate[]
  more: number
}

const groupOf = (prefix: string) => Array.from({ length: 10 }, (_, digit) => `${prefix}${digit}`)

/**
 * The accounts an invoice stands on, the side it stands there (credit 1), and
 * the source types of the verifikat Accounted posts itself for an invoice and
 * for a kreditfaktura. With a source_id such a verifikat belongs to one in the
 * register; an integration may post one that names none.
 */
const LEDGERS = {
  supplier: { accounts: groupOf('244'), sign: 1, ownSourceTypes: ['supplier_invoice_registered', 'supplier_credit_note'] },
  customer: { accounts: groupOf('151'), sign: -1, ownSourceTypes: ['invoice_created', 'credit_note'] },
} as const

/** The register an invoice stands in. */
type Ledger = keyof typeof LEDGERS

type VoucherSource = Pick<AccountLinesEntry, 'id' | 'source_type' | 'source_id'>

const isPostedForAnInvoice = (ledger: Ledger, { source_type, source_id }: VoucherSource): boolean =>
  !!source_id && LEDGERS[ledger].ownSourceTypes.some((own) => own === source_type)

/**
 * Which of `vouchers` book an invoice already, by id: another invoice than
 * `invoiceId` names it, or Accounted posted it for one, also where that one
 * names none. What a rättelse corrects is asked too: the rättelse itself has no
 * source_id, and once the year of the original is locked its invoice goes on
 * naming the original (storno-service.ts). A rättelse that cannot be followed
 * to the first verifikat counts as taken.
 */
export async function takenVouchers(
  supabase: SupabaseClient,
  companyId: string,
  { ledger, invoiceId }: { ledger: Ledger; invoiceId: string },
  vouchers: ReadonlyArray<VoucherSource & Pick<AccountLinesEntry, 'correction_of_id'>>,
): Promise<Set<string>> {
  const asked = await mapWithConcurrency(vouchers, CHAINS_IN_FLIGHT, async (voucher) => {
    const corrected = await correctedVouchersOf(supabase, companyId, voucher)
    return { id: voucher.id, chain: corrected && [voucher, ...corrected] }
  })

  const ids = asked.flatMap(({ chain }) => (chain ?? []).map(({ id }) => id))
  const { data, error } = await readInSlices<{ registration_journal_entry_id?: string; journal_entry_id?: string }>(ids, (slice) =>
    ledger === 'supplier'
      ? supabase
          .from('supplier_invoices')
          .select('registration_journal_entry_id')
          .eq('company_id', companyId)
          .neq('id', invoiceId)
          .in('registration_journal_entry_id', slice)
      : supabase
          .from('invoices')
          .select('journal_entry_id')
          .eq('company_id', companyId)
          .neq('id', invoiceId)
          .in('journal_entry_id', slice),
  )
  if (error) throw dbError(error)
  const named = new Set(data.map((row) => row.registration_journal_entry_id ?? row.journal_entry_id))

  return new Set(
    asked
      .filter(({ chain }) => !chain || chain.some((voucher) => isPostedForAnInvoice(ledger, voucher) || named.has(voucher.id)))
      .map(({ id }) => id),
  )
}

/**
 * The posted verifikat whose net on the ledger's accounts is the invoice's
 * (`isAmount`) and that no invoice has taken (takenVouchers), each with every
 * line it has and what speaks against it on either ledger: a later verifikat
 * with the same accounts and amounts the other way, as an imported storno
 * has. Said, not left out: a kreditfaktura looks the same, and with an empty
 * list the invoice would be booked a second time.
 */
export async function findBookedVouchers(
  supabase: SupabaseClient,
  companyId: string,
  search: { ledger: Ledger; invoiceId: string; isAmount: (net: number) => boolean; invoiceDate: string },
): Promise<Array<{ entry: AccountLinesEntry; lines: BookedVoucherLine[]; warnings: BookedVoucherCandidate['warnings'] }>> {
  const { accounts, sign } = LEDGERS[search.ledger]
  const lastDay = addDaysIso(search.invoiceDate, SEARCH_DAYS)
  const today = todayIsoStockholm()

  const entries = await fetchEntriesWithAccountLines(supabase, companyId, {
    start: addDaysIso(search.invoiceDate, -SEARCH_DAYS),
    // A purchase or a sale can be taken out again long after it was booked.
    end: today > lastDay ? today : lastDay,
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
    if (isPostedForAnInvoice(search.ledger, entry)) continue
    const net = entry.lines.reduce((sum, line) => sum + Number(line.credit_amount ?? 0) - Number(line.debit_amount ?? 0), 0)
    const booked = roundOre(sign * net)
    if (!search.isAmount(Math.abs(booked))) continue
    if (booked < 0) opposite.push(entry)
    else if (entry.entry_date <= lastDay) booking.push(entry)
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
  const taken = await takenVouchers(supabase, companyId, search, standing)
  const free = standing.filter((entry) => !taken.has(entry.id))
  if (free.length === 0) return []

  const lines = await fetchLinesByEntryIds<BookedVoucherLine>(
    supabase,
    [...free, ...opposite].map((entry) => entry.id),
    'id, journal_entry_id, sort_order, account_number, debit_amount, credit_amount, currency, line_description, dimensions',
  )
  const linesOf = new Map([...free, ...opposite].map((entry) => [entry.id, [] as BookedVoucherLine[]]))
  for (const line of lines.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))) linesOf.get(line.journal_entry_id)?.push(line)
  const withEveryLine = (entry: AccountLinesEntry) => ({ ...entry, lines: linesOf.get(entry.id) ?? [] })

  const mirrors = laterMirrorsOf(free.map(withEveryLine), opposite.map(withEveryLine))
  return free.map((entry) => {
    const others = mirrors.get(entry.id) ?? []
    return {
      entry,
      lines: linesOf.get(entry.id) ?? [],
      warnings: others.length > 0 ? [takenBackWarning(formatVoucher(entry), others)] : [],
    }
  })
}

const TAKEN_BACK = 'LINK_TAKEN_BACK'
const MIRRORS_NAMED = 3
const MIRROR_TEXT_LENGTH = 60

/** Each named with its own text: a person sees there whether it corrects this verifikat or another, or is a kreditfaktura. */
function takenBackWarning(
  label: string,
  others: ReadonlyArray<Pick<AccountLinesEntry, 'voucher_series' | 'voucher_number' | 'entry_date' | 'description'>>,
): BookedVoucherCandidate['warnings'][number] {
  const named = others
    .slice(0, MIRRORS_NAMED)
    .map((other) => {
      const text = other.description.length > MIRROR_TEXT_LENGTH ? `${other.description.slice(0, MIRROR_TEXT_LENGTH)}...` : other.description
      return `${formatVoucher(other)} (${text ? `${other.entry_date}, ${text}` : other.entry_date})`
    })
    .join(', ')
  const rest = others.length - MIRRORS_NAMED
  return {
    code: TAKEN_BACK,
    message_sv: `Verifikation ${label} kan vara rättad av ${named}${rest > 0 ? ` eller ${rest} till` : ''}, med samma konton och belopp åt andra hållet. I så fall ska fakturan inte kopplas till ${label}.`,
    message_en: `Verifikat ${label} may have been corrected by ${named}${rest > 0 ? ` or ${rest} more` : ''}, with the same accounts and amounts the other way. If so, do not link the invoice to ${label}.`,
  }
}

/**
 * The likeliest first: the fewest warnings, then the date nearest the
 * invoice's, then the number, by which a person finds one among many alike.
 * LINK_TAKEN_BACK only settles a tie on the date: it stands on every verifikat
 * of the amount booked before the other one, the invoice's own among them.
 */
export function rankBookedVouchers(candidates: readonly BookedVoucherCandidate[], invoiceDate: string): BookedVoucherOffer {
  const against = ({ warnings }: BookedVoucherCandidate) => warnings.filter(({ code }) => code !== TAKEN_BACK).length
  const distance = (candidate: BookedVoucherCandidate) => Math.abs(daysBetweenIso(invoiceDate, candidate.entry_date))
  const ranked = [...candidates].sort(
    (a, b) =>
      against(a) - against(b) ||
      distance(a) - distance(b) ||
      a.warnings.length - b.warnings.length ||
      a.label.localeCompare(b.label, 'sv', { numeric: true }),
  )
  return { candidates: ranked.slice(0, MAX_CANDIDATES), more: Math.max(0, ranked.length - MAX_CANDIDATES) }
}
