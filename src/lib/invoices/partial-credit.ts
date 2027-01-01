/**
 * A partial credit of an issued customer invoice: a kreditfaktura of chosen
 * rows, each for a quantity (POST /invoices/{id}/credit with `lines`).
 *
 * A kreditfaktura is an ändringsfaktura (ML 2023:200 17 kap 22-23 §§): its
 * own number and date, a reference to the original's number, what it
 * changes, and the reduced price and VAT per rate. A partial one names the
 * rows it credits and their quantities. Each credited row is the original's
 * row (price, rabatt, VAT rate, revenue account, dimensions kept) for the
 * credited quantity: its net and VAT come from the same helpers as any
 * invoice row (computeLineNet, computeLineVat), so the credit note's header,
 * rows and reversing verifikat agree the way an invoice's do. A credit of the
 * whole quantity still open on a row takes exactly what is left of the row,
 * so the credits of one row add up to the row to the öre and the last one
 * credits the invoice in full.
 *
 * Each credited row carries credited_item_id, the original's row: what a row
 * has left to credit is its quantity less the quantities of the active credit
 * notes' rows that point at it. Nothing posted changes: each credit note gets
 * its own reversing verifikat from its own rows (issue-credit-note.ts), and
 * the original keeps its payment state with a lower open amount
 * (invoice-open-amount.ts) until its credits cover it.
 *
 * To an invoice's öresavrundning a partial credit is what a part payment is:
 * it credits its own rows to the öre and leaves the rounding with the invoice.
 * The one that takes the last of the invoice takes back what the books still
 * hold of it (creditedOreRounding).
 *
 * Refused in this first version, before anything is written: an invoice in a
 * foreign currency, one with ROT/RUT, one with periodisering, one under
 * kontantmetoden that nothing has booked yet, one whose rows do not add up to
 * its header, one with a negative row (a rabatt or a returned quantity:
 * crediting the positive rows around it could pass the invoice's total), and
 * one that already carries a credit note that is not a partial one.
 *
 * A retry finishes the credit it repeats: a partial credit note whose issue
 * stopped (still a draft, its verifikat not linked, or the original not yet
 * showing it) is issued again when the same rows and quantities are asked
 * for, and any other partial credit waits until it is (unfinishedPartialCredit).
 * Two partial credits of the same rows at the same time cannot both be
 * written: each checks its rows against every other credit note once its own
 * are in, and the one that no longer fits removes itself.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CompanySettings, Invoice, InvoiceItem } from '@/types'
import { isPartialCreditNote } from '@/lib/bookkeeping/credit-note-state'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import {
  invoiceOpenAmount,
  isActiveCreditNote,
  isIssuedCreditNote,
  settledByCredits,
  type OriginalAfterCredits,
} from '@/lib/bookkeeping/invoice-open-amount'
import { hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { creditBooksOriginalFirst, type CustomerCreditNoteOriginal } from '@/lib/bookkeeping/booking-mode'
import { invoiceHeldOre, type OreRoundedInvoice } from '@/lib/bookkeeping/ledger-carried-sek'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import type { Logger } from '@/lib/logger'
import { equalOre, roundOre } from '@/lib/money'
import { buildCreditNoteFields, creditedAmount, creditNoteNumber, creditNoteOriginalReference } from './build-credit-note'
import { buildCreditNoteItem } from './build-credit-note-item'
import { readOrePaidInFull } from './paid-by-customer'

/** One row of the original to credit, and how much of its quantity. */
export interface PartialCreditLine {
  line_id: string
  quantity: number
}

/** Why this first version does not credit part of the invoice. */
export type PartialCreditUnsupportedReason =
  | 'foreign_currency'
  | 'rot_rut'
  | 'accrual'
  | 'cash_method_unpaid'
  | 'lines_not_header'
  | 'negative_rows'
  | 'unlinked_credit_note'

export interface PartialCreditUnsupported {
  code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED'
  details: { reason: PartialCreditUnsupportedReason }
}

export type PartialCreditLinesInvalidReason =
  | 'duplicate_line'
  | 'unknown_line'
  | 'text_line'
  | 'line_not_creditable'
  | 'quantity_not_positive'
  | 'credit_not_positive'

/** A credit note against the original, with the rows partial credits link. */
export interface EarlierCreditNote {
  id: string
  status: string
  creation_complete?: boolean | null
  total?: number | string | null
  /** What was paid back to the customer on it (creditNotePaidBack). */
  paid_amount?: number | string | null
  /** The original's öresavrundning it takes back (creditedOreRounding), or null. */
  credited_ore_rounding?: number | null
  invoice_number?: string | null
  journal_entry_id?: string | null
  created_at?: string | null
  /** The email text written for it (invoice-email-text.ts): the credit page shows it again. */
  email_subject?: string | null
  email_body?: string | null
  items?: Array<{
    credited_item_id?: string | null
    quantity?: number | string | null
    line_total?: number | string | null
    vat_amount?: number | string | null
    line_type?: string | null
  }> | null
}

/** A credited row: the original's row and what this credit takes of it, in the original's sign. */
export interface PlannedCreditRow {
  item: InvoiceItem
  quantity: number
  net: number
  vat: number
}

export type PartialCreditPlan =
  | { ok: true; rows: PlannedCreditRow[]; subtotal: number; vatAmount: number; total: number }
  | { ok: false; code: 'INVOICE_CREDIT_LINES_INVALID'; details: { reason: PartialCreditLinesInvalidReason; line_id?: string } }
  | {
      ok: false
      code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING'
      details: { line_id: string; requested: number; remaining: number }
    }
  | ({ ok: false } & PartialCreditUnsupported)

const num = (value: number | string | null | undefined): number => Number(value ?? 0) || 0
const isTextRow = (row: { line_type?: string | null }): boolean => row.line_type === 'text'
/** A quantity as an answer prints it: six decimals, no float noise. */
const shownQuantity = (value: number): number => Math.round(value * 1e6) / 1e6 + 0

/**
 * Whether two quantities are the same quantity: quantities are numeric, not
 * money, and two that print the same (shownQuantity) are one. A quantity the
 * page or an answer printed is then the quantity it was read from, also on a
 * row stored with more than six decimals.
 */
export function sameQuantity(a: number, b: number): boolean {
  return shownQuantity(a) === shownQuantity(b)
}

const unsupported = (reason: PartialCreditUnsupportedReason): PartialCreditUnsupported => ({
  code: 'INVOICE_CREDIT_PARTIAL_NOT_SUPPORTED',
  details: { reason },
})

/** The original as the partial credit reads it. */
export type PartialCreditOriginal = Pick<Invoice, 'id' | 'currency' | 'subtotal' | 'vat_amount' | 'total'> &
  Partial<Pick<Invoice, 'deduction_total' | 'vat_rate'>> & { items?: InvoiceItem[] | null }

/**
 * Whether the original's rows add up to its header (net, VAT and total), as
 * every invoice the builder writes does. One that does not (an import, a
 * hand edit) cannot be credited row by row to its total.
 */
function rowsMakeHeader(original: PartialCreditOriginal): boolean {
  const rows = (original.items ?? []).filter((item) => !isTextRow(item))
  const net = roundOre(rows.reduce((sum, item) => sum + num(item.line_total), 0))
  const vat = roundOre(rows.reduce((sum, item) => sum + num(item.vat_amount), 0))
  return equalOre(net, num(original.subtotal)) && equalOre(vat, num(original.vat_amount)) && equalOre(roundOre(net + vat), num(original.total))
}

/**
 * The refusals read off the original alone. `journalEntryRequired` is
 * creditNoteNeedsJournalEntry's answer: false only under kontantmetoden for
 * an original nothing has booked.
 */
export function partialCreditOriginalRefusal(
  original: PartialCreditOriginal,
  options: { journalEntryRequired: boolean },
): PartialCreditUnsupported | null {
  const items = original.items ?? []
  if (!isKronorCurrency(original.currency)) return unsupported('foreign_currency')
  if (num(original.deduction_total) > 0 || items.some((item) => !!item.deduction_type)) return unsupported('rot_rut')
  if (items.some((item) => !!item.accrual_period_start || !!item.accrual_period_end || !!item.accrual_balance_account)) {
    return unsupported('accrual')
  }
  if (!options.journalEntryRequired) return unsupported('cash_method_unpaid')
  if (!rowsMakeHeader(original)) return unsupported('lines_not_header')
  if (items.some((item) => !isTextRow(item) && (num(item.quantity) < 0 || num(item.line_total) < 0))) {
    return unsupported('negative_rows')
  }
  return null
}

/**
 * The refusal that reads the books: a periodisering schedule on the
 * original. Throws on a failed read.
 */
export async function partialCreditLedgerRefusal(
  supabase: Pick<SupabaseClient, 'from'>,
  companyId: string,
  original: Pick<PartialCreditOriginal, 'id'>,
): Promise<PartialCreditUnsupported | null> {
  const { count, error } = await supabase
    .from('accrual_schedules')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('invoice_id', original.id)
    .neq('status', 'cancelled')
  if (error) throw dbError(error, 'accrual schedules')
  // An unknown count is not "none".
  return count === 0 ? null : unsupported('accrual')
}

/** Every credit note against the original, cancelled ones included, with their rows. */
export async function readEarlierCreditNotes(
  supabase: Pick<SupabaseClient, 'from'>,
  companyId: string,
  originalId: string,
): Promise<EarlierCreditNote[]> {
  const { data, error } = await supabase
    .from('invoices')
    .select(
      'id, status, creation_complete, total, paid_amount, credited_ore_rounding, invoice_number, journal_entry_id, created_at, email_subject, email_body, items:invoice_items(credited_item_id, quantity, line_total, vat_amount, line_type)',
    )
    .eq('company_id', companyId)
    .eq('credited_invoice_id', originalId)
  if (error) throw dbError(error, 'credit notes of the original')
  return (data ?? []) as EarlierCreditNote[]
}

/**
 * Whether one of `creditNotes` (the ones that count) is a full credit note,
 * or one imported without row links: it credits rows the links cannot see,
 * so no part of the original can be credited after it.
 */
export function hasUnlinkedCreditNote(creditNotes: readonly EarlierCreditNote[]): boolean {
  return creditNotes.some((note) => (note.items ?? []).some((row) => !isTextRow(row) && !row.credited_item_id))
}

/**
 * What `creditNotes` credited of each row of the original, by the row's id,
 * in the original's sign: the quantity, net and VAT their linked rows took.
 * Pass the credit notes that count (active ones, isActiveCreditNote): a
 * row's quantity left to credit is its own less this quantity.
 */
export function creditedByRow(
  creditNotes: readonly EarlierCreditNote[],
): Map<string, { quantity: number; net: number; vat: number }> {
  const before = new Map<string, { quantity: number; net: number; vat: number }>()
  for (const row of creditNotes.flatMap((note) => note.items ?? [])) {
    if (!row.credited_item_id) continue
    const sum = before.get(row.credited_item_id) ?? { quantity: 0, net: 0, vat: 0 }
    // The credit note's rows are the original's negated (creditedAmount).
    before.set(row.credited_item_id, {
      quantity: sum.quantity - num(row.quantity),
      net: roundOre(sum.net - num(row.line_total)),
      vat: roundOre(sum.vat - num(row.vat_amount)),
    })
  }
  return before
}

/**
 * The quantity of `item` still open to credit after `creditNotes`
 * (creditedByRow), never below zero, as an answer prints it.
 */
export function quantityLeftToCredit(
  item: Pick<InvoiceItem, 'id' | 'quantity'>,
  credited: ReadonlyMap<string, { quantity: number }>,
): number {
  return Math.max(0, shownQuantity(num(item.quantity) - (credited.get(item.id)?.quantity ?? 0)))
}

/**
 * The rows and amounts of a partial credit, in the original's sign. A row's
 * quantity left is its own less what the active credit notes credited of it;
 * more than that is refused. The amounts are positive here and negated on
 * the credit note (creditedAmount).
 */
export function planPartialCredit(
  original: Pick<PartialCreditOriginal, 'vat_rate'> & { items?: InvoiceItem[] | null },
  lines: readonly PartialCreditLine[],
  earlier: readonly EarlierCreditNote[],
  options: { counts?: (note: EarlierCreditNote) => boolean } = {},
): PartialCreditPlan {
  const active = earlier.filter(options.counts ?? isActiveCreditNote)
  if (hasUnlinkedCreditNote(active)) return { ok: false, ...unsupported('unlinked_credit_note') }
  const before = creditedByRow(active)

  const items = new Map((original.items ?? []).map((item) => [item.id, item]))
  const seen = new Set<string>()
  const rows: PlannedCreditRow[] = []
  for (const line of lines) {
    const invalid = (reason: PartialCreditLinesInvalidReason): PartialCreditPlan => ({
      ok: false,
      code: 'INVOICE_CREDIT_LINES_INVALID',
      details: { reason, line_id: line.line_id },
    })
    if (seen.has(line.line_id)) return invalid('duplicate_line')
    seen.add(line.line_id)
    const item = items.get(line.line_id)
    if (!item) return invalid('unknown_line')
    if (isTextRow(item)) return invalid('text_line')
    if (!(num(item.quantity) > 0)) return invalid('line_not_creditable')
    if (!(Number.isFinite(line.quantity) && line.quantity > 0)) return invalid('quantity_not_positive')

    const credited = before.get(item.id) ?? { quantity: 0, net: 0, vat: 0 }
    const remaining = num(item.quantity) - credited.quantity
    if (!sameQuantity(line.quantity, remaining) && line.quantity > remaining) {
      return {
        ok: false,
        code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING',
        details: { line_id: item.id, requested: line.quantity, remaining: Math.max(0, shownQuantity(remaining)) },
      }
    }
    // The whole quantity left takes what is left of the row; any other
    // quantity is a row of its own, net and VAT by the invoice row rules.
    const whole = sameQuantity(remaining, line.quantity)
    const net = whole
      ? roundOre(num(item.line_total) - credited.net)
      : computeLineNet(line.quantity, num(item.unit_price), item.discount_percent)
    const vat = whole
      ? roundOre(num(item.vat_amount) - credited.vat)
      : computeLineVat(net, num(item.vat_rate ?? original.vat_rate))
    rows.push({ item, quantity: line.quantity, net, vat })
  }

  const subtotal = roundOre(rows.reduce((sum, row) => sum + row.net, 0))
  const vatAmount = roundOre(rows.reduce((sum, row) => sum + row.vat, 0))
  const total = roundOre(subtotal + vatAmount)
  // Crediting only a rabatt row would charge the customer, not credit them.
  if (!(total > 0)) {
    return { ok: false, code: 'INVOICE_CREDIT_LINES_INVALID', details: { reason: 'credit_not_positive' } }
  }
  return { ok: true, rows, subtotal, vatAmount, total }
}

/**
 * The partial credit note of the original whose issue did not finish, or
 * null: one still a draft (its verifikat refused, or never issued), one
 * issued without the verifikat the credit books, or, when the original does not show
 * what its credit notes did (settledByCredits), the latest one issued. Its
 * retry issues it again (issueCreditNoteDraft completes each step once).
 */
export function unfinishedPartialCredit(
  original: Omit<OriginalAfterCredits, 'credit_notes'>,
  earlier: readonly EarlierCreditNote[],
  options: { journalEntryRequired: boolean },
): EarlierCreditNote | null {
  const partials = earlier.filter((note) => isActiveCreditNote(note) && isPartialCreditNote(note))
  const stopped = partials.find(
    (note) =>
      note.status === 'draft' || (options.journalEntryRequired && isIssuedCreditNote(note) && !note.journal_entry_id),
  )
  if (stopped) return stopped
  const issued = partials.filter(isIssuedCreditNote)
  if (issued.length === 0 || settledByCredits({ ...original, credit_notes: [...earlier] })) return null
  return [...issued].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))[0]
}

/** The rows and quantities a partial credit note credits, as a request names them. */
export function partialCreditNoteLines(note: EarlierCreditNote): PartialCreditLine[] {
  return (note.items ?? [])
    .filter((row) => !!row.credited_item_id)
    .map((row) => ({ line_id: row.credited_item_id as string, quantity: shownQuantity(Math.abs(num(row.quantity))) }))
}

/** Whether `lines` ask for exactly the rows and quantities of `note`: the same credit asked for again. */
export function asksForSameCredit(note: EarlierCreditNote, lines: readonly PartialCreditLine[]): boolean {
  const credited = partialCreditNoteLines(note)
  if (credited.length !== lines.length) return false
  const byRow = new Map(credited.map((line) => [line.line_id, line.quantity]))
  return lines.every((line) => {
    const quantity = byRow.get(line.line_id)
    return quantity !== undefined && sameQuantity(quantity, line.quantity)
  })
}

/** The number of the n:th credit note of an original: KR-<original>-<n>. */
export function partialCreditNoteNumber(originalReference: string, n: number): string {
  return `${creditNoteNumber(originalReference)}-${n}`
}

/** The company settings the öresavrundning of a credited invoice is read with. */
type OreRoundingSettings =
  | (Pick<CompanySettings, 'ore_rounding'> & Parameters<typeof creditBooksOriginalFirst>[0])
  | null
  | undefined

/**
 * Whether a credit note of `credited` kronor takes the last of an invoice
 * with öre in its total, beside the `others` that count: it leaves less than
 * a krona to credit, or, on an invoice partly paid while it lay unsent, less
 * than a krona to pay. A rest that small could not carry the öre of an
 * invoice rounded down. Once: false while another of them has taken the öre.
 */
export function takesLastOfInvoice(
  original: Pick<OreRoundedInvoice, 'currency' | 'total'> & { paid_amount?: number | null },
  credited: number,
  others: readonly EarlierCreditNote[],
  options: { counts?: (note: EarlierCreditNote) => boolean } = {},
): boolean {
  if (!hasOreToRound(original)) return false
  const counted = others.filter(options.counts ?? isActiveCreditNote)
  if (counted.some((note) => note.credited_ore_rounding != null)) return false
  if (roundOre(num(original.total) - counted.reduce((sum, note) => sum - num(note.total), credited)) < 1) return true
  const open = invoiceOpenAmount({ total: num(original.total) }, num(original.paid_amount), others)
  return open > 0 && roundOre(open - credited) < 1
}

/**
 * The öresavrundning a credit note of `credited` kronor that takes the last
 * of an invoice takes back (takesLastOfInvoice), in the credit note's sign,
 * from the `held` the invoice's own verifikat hold (invoiceHeldOre). Null
 * when it takes none (credited_ore_rounding).
 *
 * An invoice of 999,75 asks for 1 000, and the 0,25 sits on 3740 without
 * VAT. The VAT and the net of a partial credit are those of the rows it
 * credits, to the öre (ML 2023:200 7 kap 43 §), so it takes nothing of the
 * rounding: it prints and books its exact amounts and the 0,25 stays with
 * the invoice, as after a part payment, until whatever settles the rest
 * takes it. A payment clears what 1510 carries (document_carried_sek). The
 * credit note that takes the last of the invoice takes back what is left of
 * the 0,25: a row of its own on the document, and the öre its verifikat books
 * (creditNoteIssueOre). 299,93 and then 700,07 are the 1 000 the invoice
 * asked for; after a payment of the exact 699,82, 299,93 and 699,82 are what
 * the customer was asked for and paid.
 *
 * A credit note smaller than the öre cannot take them back: 0,35 less 0,40.
 */
export function creditedOreRounding(credited: number, held: number): number | null {
  return held !== 0 && roundOre(credited + held) > 0 ? creditedAmount(held) : null
}

/**
 * creditedOreRounding for a credit note of `credited` kronor, as the books
 * stand now: only one that takes the last of the invoice costs a read. The
 * database keeps two concurrent ones from both taking the öre
 * (idx_invoices_credited_ore_rounding_once). Throws on a failed read.
 */
export async function readCreditedOreRounding(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  original: OreRoundedInvoice & CustomerCreditNoteOriginal,
  credited: number,
  others: readonly EarlierCreditNote[],
  settings: OreRoundingSettings,
  options: { counts?: (note: EarlierCreditNote) => boolean } = {},
): Promise<number | null> {
  if (!takesLastOfInvoice(original, credited, others, options)) return null
  const booksFirst = creditBooksOriginalFirst(settings, original)
  return creditedOreRounding(credited, await invoiceHeldOre(supabase, companyId, original, { booksFirst, company: settings }))
}

/**
 * Whether the credit note of the whole invoice says itself what it takes back
 * of the öresavrundning: once the invoice is paid. The payment settled the
 * öre one way or the other, and the credit note gives back what was paid.
 * Until then nothing has, so it prints and books the mirror of the invoice
 * (creditNoteIssueOre). Not a ROT/RUT invoice, whose öre no credit note takes
 * back (issueBookedOre).
 */
export function takesAllOfPaidInvoice(
  original: Pick<OreRoundedInvoice, 'currency' | 'total' | 'deduction_total'> & { status?: string | null },
): boolean {
  return original.status === 'paid' && hasOreToRound(original) && !num(original.deduction_total)
}

/**
 * creditedOreRounding for the credit note of the whole of a paid invoice
 * (takesAllOfPaidInvoice), as the books stand now. 999,75 asked for as 1 000
 * and paid with 999,75 holds none of the 0,25: 0, so the credit note prints
 * and books 999,75. Null would round it as the invoice was, and give the 0,25
 * back once more. 687,50 asked for to the öre and paid with 688 holds 0,50,
 * and 688 goes back.
 *
 * Only when what 3740 holds of the invoice (invoiceHeldOre) is what its
 * payments say was paid beside the total (readOrePaidInFull). Where they
 * differ, 3740 holds something else too: the öre of a fee, an overpayment
 * that was kept, the öre a payment in a shared deposit booked twice. Where the
 * payments do not say, neither can 3740: a deposit of 2 000 for 999,75 and
 * 1 000,25 books no öre for the first one. Then null, as for an unpaid
 * invoice: the credit note mirrors what the invoice asked for. Null and no
 * read for any other invoice. Throws on a failed read.
 */
export async function readPaidInvoiceOreRounding(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  original: OreRoundedInvoice & { status?: string | null },
): Promise<number | null> {
  if (!takesAllOfPaidInvoice(original)) return null
  const [paid, held] = await Promise.all([
    readOrePaidInFull(supabase, companyId, original),
    // A paid invoice is never booked first (creditBooksOriginalFirst).
    invoiceHeldOre(supabase, companyId, original, { booksFirst: false, company: null }),
  ])
  if (paid === null || !equalOre(paid, held)) return null
  return creditedOreRounding(num(original.total), held) ?? 0
}

/** A saved credit note, as its öresavrundning is read again. */
type SavedCreditNote = Pick<Invoice, 'id' | 'status' | 'total'> & {
  credited_ore_rounding?: number | null
  items?: ReadonlyArray<Pick<InvoiceItem, 'credited_item_id'>> | null
}

/**
 * The öresavrundning a saved credit note takes back as the books stand now
 * (readCreditedOreRounding, readPaidInvoiceOreRounding for a full one): its
 * invoice can have been paid, or a payment of it reversed, while the draft
 * lay unsent. One already issued keeps its own. Throws on a failed read.
 */
export async function currentOreRounding(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  creditNote: SavedCreditNote,
  original: OreRoundedInvoice & CustomerCreditNoteOriginal,
  settings: OreRoundingSettings,
): Promise<number | null> {
  if (creditNote.status !== 'draft') return creditNote.credited_ore_rounding ?? null
  if (!isPartialCreditNote(creditNote)) return readPaidInvoiceOreRounding(supabase, companyId, original)
  const others = (await readEarlierCreditNotes(supabase, companyId, original.id)).filter((note) => note.id !== creditNote.id)
  return readCreditedOreRounding(supabase, companyId, original, -num(creditNote.total), others, settings)
}

/**
 * The credit note with currentOreRounding, written on the draft when it
 * changed. The doors that issue a draft ask here before they print or book
 * it. Throws on a failed read or write.
 */
export async function withCurrentOreRounding<T extends SavedCreditNote>(
  supabase: Pick<SupabaseClient, 'rpc' | 'from'>,
  companyId: string,
  creditNote: T,
  original: OreRoundedInvoice & CustomerCreditNoteOriginal,
  settings: OreRoundingSettings,
): Promise<T> {
  return withOreRounding(supabase, companyId, creditNote, await currentOreRounding(supabase, companyId, creditNote, original, settings))
}

/** The credit note with this öresavrundning, written on the draft when it changed. Throws on a failed write. */
export async function withOreRounding<T extends SavedCreditNote>(
  supabase: Pick<SupabaseClient, 'from'>,
  companyId: string,
  creditNote: T,
  ore: number | null,
): Promise<T> {
  if (ore === (creditNote.credited_ore_rounding ?? null)) return creditNote
  const { error } = await supabase
    .from('invoices')
    .update({ credited_ore_rounding: ore, updated_at: new Date().toISOString() })
    .eq('id', creditNote.id)
    .eq('company_id', companyId)
    .eq('status', 'draft')
  // Another credit note took the öre a moment ago (idx_invoices_credited_ore_rounding_once): this one has none.
  if (error?.code === '23505') return creditNote
  if (error) throw dbError(error, 'öresavrundning of the credit note')
  return { ...creditNote, credited_ore_rounding: ore }
}

/**
 * The partial credit note's header: the full credit note's (payee, VAT
 * treatment, references, dimensions, dated `today`) with the planned amounts.
 * ore_rounding is off: the credit note prints and books its exact amounts,
 * and `oreRounding` beside them when it takes the original's rounding back
 * (readCreditedOreRounding).
 */
export function partialCreditNoteFields(
  original: Invoice,
  plan: Extract<PartialCreditPlan, { ok: true }>,
  options: { originalReference: string; reason?: string | null; today: string; oreRounding?: number | null },
) {
  return {
    ...buildCreditNoteFields(original, options),
    subtotal: creditedAmount(plan.subtotal),
    subtotal_sek: original.subtotal_sek ? creditedAmount(plan.subtotal) : null,
    vat_amount: creditedAmount(plan.vatAmount),
    vat_amount_sek: original.vat_amount_sek ? creditedAmount(plan.vatAmount) : null,
    total: creditedAmount(plan.total),
    total_sek: original.total_sek ? creditedAmount(plan.total) : null,
    ore_rounding: false,
    ...(options.oreRounding != null ? { credited_ore_rounding: options.oreRounding } : {}),
    notes: options.reason || `Delkreditering av faktura ${options.originalReference}`,
  }
}

/** The partial credit note's rows: buildCreditNoteItem of each credited row, linked to it. */
export function partialCreditNoteItems(creditNoteId: string, plan: Extract<PartialCreditPlan, { ok: true }>) {
  return plan.rows.map((row) => ({
    ...buildCreditNoteItem(creditNoteId, {
      ...row.item,
      quantity: row.quantity,
      line_total: row.net,
      vat_amount: row.vat,
    }),
    credited_item_id: row.item.id,
  }))
}

export type PartialCreditDraftResult =
  | { ok: true; creditNoteId: string }
  | {
      ok: false
      code:
        | 'INVOICE_CREATE_INSERT_FAILED'
        | 'INVOICE_CREATE_ITEMS_FAILED'
        | 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING'
        | 'INVOICE_CREDIT_PARTIAL_CONCURRENT'
      details?: Record<string, unknown>
      dbError?: { code?: string; message?: string } | null
    }

/**
 * How long a credit note still being written counts against a concurrent
 * one. A request writes its rows within seconds; one left half-written by a
 * process that stopped (never issued, counted nowhere else) must not block
 * the rows it named for good.
 */
const IN_CREATION_WINDOW_MS = 10 * 60 * 1000

/** A credit note that counts against a concurrent one: active, or still being written. */
function countsAgainstConcurrent(note: EarlierCreditNote, nowMs: number): boolean {
  if (note.status === 'cancelled') return false
  if (isActiveCreditNote(note)) return true
  const started = note.created_at ? Date.parse(note.created_at) : NaN
  return Number.isFinite(started) && nowMs - started < IN_CREATION_WINDOW_MS
}

/**
 * Whether the rows just written are still what the plan makes of them now
 * that every other credit note of the original is counted, those still being
 * written included: a concurrent partial credit of the same rows makes one of
 * the two (or both) no longer fit, and that one removes itself.
 */
function stillFits(
  original: Pick<PartialCreditOriginal, 'vat_rate'> & { items?: InvoiceItem[] | null },
  plan: Extract<PartialCreditPlan, { ok: true }>,
  others: readonly EarlierCreditNote[],
): boolean {
  const lines = plan.rows.map((row) => ({ line_id: row.item.id, quantity: row.quantity }))
  const nowMs = Date.now()
  const now = planPartialCredit(original, lines, others, { counts: (note) => countsAgainstConcurrent(note, nowMs) })
  if (!now.ok) return false
  return now.rows.every((row, i) => equalOre(row.net, plan.rows[i].net) && equalOre(row.vat, plan.rows[i].vat))
}

/** The cap trigger's refusal (enforce_credit_note_total_within_original): a concurrent credit took the rest. */
function exceedsOriginal(error: { code?: string; message?: string }): boolean {
  return error.code === '23514' && (error.message ?? '').includes('exceeds the invoice total')
}

/**
 * The partial credit note as a draft: the header, its rows, then
 * creation_complete. Numbered after the original's credit notes so far
 * (`earlierCount`, cancelled ones included: a number is never used again);
 * a number a concurrent credit took moves on to the next. A half-written one
 * (rows failed) is removed again, and so is one that no longer fits once the
 * other credit notes are read again (INVOICE_CREDIT_PARTIAL_CONCURRENT, safe
 * to retry). That read also says whether it takes the original's
 * öresavrundning back (readCreditedOreRounding). Issuing it is
 * issueCreditNoteDraft's job.
 */
export async function createPartialCreditNoteDraft(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  original: Invoice & { items?: InvoiceItem[] | null },
  plan: Extract<PartialCreditPlan, { ok: true }>,
  earlierCount: number,
  input: { reason?: string | null; settings: OreRoundingSettings },
  log: Logger,
): Promise<PartialCreditDraftResult> {
  const originalReference = creditNoteOriginalReference(original) as string
  const fields = partialCreditNoteFields(original, plan, {
    originalReference,
    reason: input.reason,
    today: todayIsoStockholm(),
  })

  let creditNoteId: string | null = null
  for (let attempt = 0; attempt < 3 && !creditNoteId; attempt++) {
    const { data, error } = await supabase
      .from('invoices')
      .insert({
        user_id: userId,
        company_id: companyId,
        invoice_number: partialCreditNoteNumber(originalReference, earlierCount + 1 + attempt),
        ...fields,
        status: 'draft',
        creation_complete: false,
      })
      .select('id')
      .single()
    if (error) {
      if (error.code === '23505' && attempt < 2) continue
      if (exceedsOriginal(error)) {
        return { ok: false, code: 'INVOICE_CREDIT_QUANTITY_EXCEEDS_REMAINING', details: { reason: 'credit_exceeds_invoice' } }
      }
      log.error('partial credit note insert failed', error)
      return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED', dbError: error }
    }
    creditNoteId = (data as { id: string } | null)?.id ?? null
  }
  if (!creditNoteId) return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED' }

  const { error: itemsError } = await supabase.from('invoice_items').insert(partialCreditNoteItems(creditNoteId, plan))
  if (itemsError) {
    const { error: cleanupError } = await supabase
      .from('invoices')
      .delete()
      .eq('id', creditNoteId)
      .eq('company_id', companyId)
      .eq('creation_complete', false)
    if (cleanupError) log.error('failed to clean up incomplete partial credit note', cleanupError, { creditNoteId })
    log.error('partial credit note items insert failed; rolled back', itemsError, { creditNoteId })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED', dbError: itemsError }
  }

  // The rows are in: check them against every other credit note now.
  let fits: boolean
  let oreRounding: number | null = null
  try {
    const others = (await readEarlierCreditNotes(supabase, companyId, original.id)).filter((note) => note.id !== creditNoteId)
    fits = stillFits(original, plan, others)
    const nowMs = Date.now()
    if (fits) {
      oreRounding = await readCreditedOreRounding(supabase, companyId, original, plan.total, others, input.settings, {
        counts: (note) => countsAgainstConcurrent(note, nowMs),
      })
    }
  } catch (error) {
    log.error('failed to recheck a partial credit note against the others', error as Error, { creditNoteId })
    fits = false
  }
  if (!fits) {
    // Unfinished and never issued: removed with its rows (ON DELETE CASCADE).
    const { error: removeError } = await supabase
      .from('invoices')
      .delete()
      .eq('id', creditNoteId)
      .eq('company_id', companyId)
      .eq('creation_complete', false)
    if (removeError) log.error('failed to remove a partial credit note that lost to a concurrent one', removeError, { creditNoteId })
    return { ok: false, code: 'INVOICE_CREDIT_PARTIAL_CONCURRENT' }
  }

  const complete = (taken: number | null) =>
    supabase
      .from('invoices')
      .update({ creation_complete: true, credited_ore_rounding: taken, updated_at: new Date().toISOString() })
      .eq('id', creditNoteId)
      .eq('company_id', companyId)
      .eq('creation_complete', false)
  let { error: completionError } = await complete(oreRounding)
  if (completionError?.code === '23505' && oreRounding !== null) {
    // A concurrent credit note took the öre: this one credits its exact amounts.
    ;({ error: completionError } = await complete(null))
  }
  if (completionError) {
    log.error('failed to mark partial credit note creation complete', completionError, { creditNoteId })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED' }
  }
  return { ok: true, creditNoteId }
}
