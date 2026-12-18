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
 * Refused in this first version, before anything is written: an invoice in a
 * foreign currency, one with ROT/RUT, one with periodisering, one under
 * kontantmetoden that nothing has booked yet, one whose issue verifikat booked
 * an öresavrundning, one whose rows do not add up to its header, one with a
 * negative row (a rabatt or a returned quantity: crediting the positive rows
 * around it could pass the invoice's total), and one that already carries a
 * credit note that is not a partial one.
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
import type { Invoice, InvoiceItem } from '@/types'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { computeLineNet, computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import {
  isActiveCreditNote,
  isIssuedCreditNote,
  settledByCredits,
  type OriginalAfterCredits,
} from '@/lib/bookkeeping/invoice-open-amount'
import { hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { fetchIssueBookedOre } from '@/lib/bookkeeping/ledger-carried-sek'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import type { Logger } from '@/lib/logger'
import { equalOre, roundOre } from '@/lib/money'
import { buildCreditNoteFields, creditedAmount, creditNoteNumber, creditNoteOriginalReference } from './build-credit-note'
import { buildCreditNoteItem } from './build-credit-note-item'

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
  | 'ore_rounding_booked'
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
  invoice_number?: string | null
  journal_entry_id?: string | null
  created_at?: string | null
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
 * The refusals that read the books: a periodisering schedule on the
 * original, and an öresavrundning its issue verifikat booked (a credit of
 * part of it cannot say which part of the öre is its own). When the credit
 * books a deferred original first, that booking has not happened yet: an
 * original with öre in its total is refused then. Throws on a failed read.
 */
export async function partialCreditLedgerRefusal(
  supabase: Pick<SupabaseClient, 'from' | 'rpc'>,
  companyId: string,
  original: PartialCreditOriginal,
  options: { booksOriginalFirst: boolean },
): Promise<PartialCreditUnsupported | null> {
  const { count, error } = await supabase
    .from('accrual_schedules')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('invoice_id', original.id)
    .neq('status', 'cancelled')
  if (error) throw dbError(error, 'accrual schedules')
  // An unknown count is not "none".
  if (count !== 0) return unsupported('accrual')
  if (hasOreToRound(original)) {
    if (options.booksOriginalFirst) return unsupported('ore_rounding_booked')
    const booked = await fetchIssueBookedOre(supabase, companyId, [original.id])
    if (booked.has(original.id)) return unsupported('ore_rounding_booked')
  }
  return null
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
      'id, status, creation_complete, total, paid_amount, invoice_number, journal_entry_id, created_at, items:invoice_items(credited_item_id, quantity, line_total, vat_amount, line_type)',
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

/** A partial credit note: one whose rows name the original's rows they credit. */
function isPartialCreditNote(note: EarlierCreditNote): boolean {
  return (note.items ?? []).some((row) => !!row.credited_item_id)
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

/**
 * The partial credit note's header: the full credit note's (payee, VAT
 * treatment, references, dimensions, dated `today`) with the planned amounts.
 * ore_rounding is off: the credit note prints and books its exact amounts,
 * as its reversing verifikat does (creditNoteIssueOre mirrors no öre for a
 * credit of part of the original).
 */
export function partialCreditNoteFields(
  original: Invoice,
  plan: Extract<PartialCreditPlan, { ok: true }>,
  options: { originalReference: string; reason?: string | null; today: string },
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
 * to retry). Issuing it is issueCreditNoteDraft's job.
 */
export async function createPartialCreditNoteDraft(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  original: Invoice & { items?: InvoiceItem[] | null },
  plan: Extract<PartialCreditPlan, { ok: true }>,
  earlierCount: number,
  input: { reason?: string | null },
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
  try {
    const others = (await readEarlierCreditNotes(supabase, companyId, original.id)).filter((note) => note.id !== creditNoteId)
    fits = stillFits(original, plan, others)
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

  const { error: completionError } = await supabase
    .from('invoices')
    .update({ creation_complete: true, updated_at: new Date().toISOString() })
    .eq('id', creditNoteId)
    .eq('company_id', companyId)
    .eq('creation_complete', false)
  if (completionError) {
    log.error('failed to mark partial credit note creation complete', completionError, { creditNoteId })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED' }
  }
  return { ok: true, creditNoteId }
}
