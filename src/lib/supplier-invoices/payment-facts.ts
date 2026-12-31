/**
 * What a supplier invoice's payment state is read off (payment-state.ts), for
 * a handful of invoices by id: the invoice row, the payment that covers it,
 * whether the attest holds it, and the proof the row cannot give: which bank
 * account paid it, whether a person is still owed for it, and whether the
 * company's bank accounts were searched and hold no payment of it.
 *
 * For the rows on screen or one page of an API answer, never a whole
 * register: every read is by invoice id. A list whose rows already carry the
 * invoice (GET /api/supplier-invoices) asks only for the rows the proof can add
 * something to (supplierInvoicePaymentStateNeedsProof).
 *
 * The invoice rows and the open payments throw on a failed read: without them
 * the state would be wrong. The proof only adds words, so a part of it that
 * cannot be read is left out.
 *
 * Whether an open bank row looks like the payment of an unpaid invoice is
 * read with the supplier-invoice matcher's own level
 * (supplierInvoiceMatchLevel), which the invoicing block owns and this block
 * may not import: the caller passes it in (SupplierPaymentProofRules, bound
 * once in lib/operations/supplier-invoice-payment-check.ts). Without the rules
 * nothing is said to look paid.
 *
 * Whether a posted verifikat already books the payment of an unpaid invoice
 * (readBookedPayments) needs no rules: the ledger says it. Both are read for
 * the invoices on screen only, never for a whole register.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SupplierPaymentLevel } from '@/lib/invoices/supplier-invoice-matching'
import type { SupplierInvoice, Transaction } from '@/types'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { clearingLedger } from '@/lib/bookkeeping/invoice-clearing'
import { MATCHABLE_SUPPLIER_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { owedClaimsByVerifikat } from '@/lib/expenses/claims-of-verifikat'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { isBankConfirming } from '@/lib/payments/orders/status'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { AttestInvoiceFacts } from './attest-policy'
import { readAttestHoldOrUnread } from './attest-hold'
import { loadOpenPaymentInstructions } from './lifecycle-stages'
import {
  supplierInvoiceMayLookPaid,
  supplierInvoicePaymentState,
  type SupplierInvoicePaymentProof,
  type SupplierInvoicePaymentStateFacts,
} from './payment-state'
import { SETTLED_SUPPLIER_INVOICE_STATUSES } from './stages'

const log = createLogger('supplier-invoices/payment-facts')

/** The rules the proof reuses from the block that owns them; the caller passes them in. */
export interface SupplierPaymentProofRules {
  /** lib/invoices/supplier-invoice-matching.ts supplierInvoiceMatchLevel: how sure a bank row is the invoice's payment. */
  evidenceLevel: (transaction: Transaction, invoice: SupplierInvoice) => SupplierPaymentLevel | null
}

/** One invoice's facts: hand them to supplierInvoicePaymentState with their own proof. */
export interface SupplierInvoicePaymentFacts extends SupplierInvoicePaymentStateFacts {
  id: string
  currency: string
  proof: SupplierInvoicePaymentProof
}

/** The invoice as the proof reads it: the state's facts and the links to its payment. */
export type PaymentProofInvoice = SupplierInvoicePaymentStateFacts & {
  id: string
  currency: string
  invoice_date: string
  payment_journal_entry_id?: string | null
}

export const NO_PAYMENT_PROOF: SupplierInvoicePaymentProof = Object.freeze({
  paid: null,
  expense_owed: null,
  bank_confirming: false,
  file_payment_day: null,
  searched_without_hit: false,
  searched_until: null,
  looks_paid: null,
})

/** The columns a state and its proof need, the attest rule's included. */
const FACT_COLUMNS =
  'id, user_id, supplier_id, status, approved_at, is_credit_note, currency, total, total_sek, exchange_rate, invoice_date, due_date, remaining_amount, auto_debit, bank_entered_at, paid_at, payment_journal_entry_id'

type FactRow = AttestInvoiceFacts & PaymentProofInvoice & { approved_at: string | null }

export async function loadSupplierInvoicePaymentFacts(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  today: string = todayIsoStockholm(),
  rules: SupplierPaymentProofRules | null = null,
): Promise<Map<string, SupplierInvoicePaymentFacts>> {
  const out = new Map<string, SupplierInvoicePaymentFacts>()
  const ids = [...new Set(invoiceIds)]
  if (ids.length === 0) return out

  const [{ data: rows, error }, open, waitsForAttest] = await Promise.all([
    readInSlices<FactRow>(ids, (slice) =>
      supabase.from('supplier_invoices').select(FACT_COLUMNS).eq('company_id', companyId).in('id', slice),
    ),
    loadOpenPaymentInstructions(supabase, companyId, ids),
    readAttestHoldOrUnread(supabase, companyId),
  ])
  if (error) throw error

  const invoices = rows.map((row) => ({
    ...row,
    remaining_amount: Number(row.remaining_amount ?? 0),
    open_payment: open.get(row.id) ?? null,
    waits_for_attest: SETTLED_SUPPLIER_INVOICE_STATUSES.has(row.status) ? false : waitsForAttest(row),
  }))
  const proofs = await loadSupplierInvoicePaymentProof(supabase, companyId, invoices, today, rules)
  for (const invoice of invoices) {
    out.set(invoice.id, {
      id: invoice.id,
      currency: invoice.currency,
      status: invoice.status,
      is_credit_note: invoice.is_credit_note,
      due_date: invoice.due_date,
      remaining_amount: invoice.remaining_amount,
      auto_debit: invoice.auto_debit,
      bank_entered_at: invoice.bank_entered_at,
      paid_at: invoice.paid_at,
      open_payment: invoice.open_payment,
      waits_for_attest: invoice.waits_for_attest,
      proof: proofs.get(invoice.id) ?? NO_PAYMENT_PROOF,
    })
  }
  return out
}

/**
 * The same, by the verifikat that booked the invoice: its registration, or
 * the payment that booked all of it (kontantmetoden, a private payment). A
 * verifikat that booked none is left out.
 */
export async function loadSupplierInvoicePaymentFactsByVerifikat(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: readonly string[],
  today: string = todayIsoStockholm(),
  rules: SupplierPaymentProofRules | null = null,
): Promise<Map<string, SupplierInvoicePaymentFacts>> {
  const ids = [...new Set(journalEntryIds)]
  type Booked = { id: string; registration_journal_entry_id: string | null; payment_journal_entry_id: string | null }
  // Two literal reads, so the schema guard checks both columns.
  const [registered, paid] = await Promise.all([
    readInSlices<Booked>(ids, (slice) =>
      supabase
        .from('supplier_invoices')
        .select('id, registration_journal_entry_id, payment_journal_entry_id')
        .eq('company_id', companyId)
        .in('registration_journal_entry_id', slice),
    ),
    readInSlices<Booked>(ids, (slice) =>
      supabase
        .from('supplier_invoices')
        .select('id, registration_journal_entry_id, payment_journal_entry_id')
        .eq('company_id', companyId)
        .in('payment_journal_entry_id', slice),
    ),
  ])
  if (registered.error) throw registered.error
  if (paid.error) throw paid.error
  const invoiceOf = new Map([
    ...paid.data.map((row) => [row.payment_journal_entry_id!, row.id] as const),
    ...registered.data.map((row) => [row.registration_journal_entry_id!, row.id] as const),
  ])
  const facts = await loadSupplierInvoicePaymentFacts(supabase, companyId, [...invoiceOf.values()], today, rules)
  return new Map(
    [...invoiceOf].flatMap(([entryId, invoiceId]) => {
      const found = facts.get(invoiceId)
      return found ? [[entryId, found] as const] : []
    }),
  )
}

/**
 * The proof of each invoice, by what its state asks for: a paid one its
 * account or its utlägg, an unpaid one the bank row proposed as its payment
 * (with `rules`), one past due that nothing was to pay the search of the accounts,
 * a payment file its day, an order in a signing whether the bank is
 * confirming it. Never throws: a part that cannot be read is logged and left
 * out.
 */
export async function loadSupplierInvoicePaymentProof(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
  today: string = todayIsoStockholm(),
  rules: SupplierPaymentProofRules | null = null,
): Promise<Map<string, SupplierInvoicePaymentProof>> {
  const paid: PaymentProofInvoice[] = []
  const unpaid: PaymentProofInvoice[] = []
  const pastDue: PaymentProofInvoice[] = []
  const inFile: PaymentProofInvoice[] = []
  const inSigning: PaymentProofInvoice[] = []
  for (const invoice of invoices) {
    const state = supplierInvoicePaymentState(invoice, { today })
    if (!state) continue
    if (supplierInvoiceMayLookPaid(state)) unpaid.push(invoice)
    if (state.code === 'paid') paid.push(invoice)
    else if (state.code === 'overdue' && state.channel === null) pastDue.push(invoice)
    else if (state.code === 'awaiting_signature') (state.channel === 'payment_file' ? inFile : inSigning).push(invoice)
  }

  const safely = async <T>(part: string, empty: T, read: () => Promise<T>): Promise<T> => {
    try {
      return await read()
    } catch (error) {
      log.warn('supplier invoice payment proof left out', {
        companyId,
        part,
        error: error instanceof Error ? error.message : String(error),
      })
      return empty
    }
  }
  const [payments, owed, searched, fileDays, confirming, proposed, booked] = await Promise.all([
    safely('payments', new Map<string, { date: string; account: string | null }>(), () => readPayments(supabase, companyId, paid)),
    safely('expense claims', new Map<string, { payer: string | null }>(), () => readOwedClaims(supabase, companyId, paid)),
    safely('bank search', new Map<string, string>(), () => readSearchedWithoutHit(supabase, companyId, pastDue, today)),
    safely('payment files', new Map<string, string>(), () => readFileDays(supabase, companyId, inFile)),
    safely('signings', new Set<string>(), () => readConfirming(supabase, companyId, inSigning)),
    safely('proposed payments', new Map<string, LooksPaid>(), () => readLooksPaid(supabase, companyId, unpaid, rules)),
    safely('booked payments', new Map<string, BookedPayment>(), () => readBookedPayments(supabase, companyId, unpaid)),
  ])

  const out = new Map<string, SupplierInvoicePaymentProof>()
  for (const { id } of [...paid, ...unpaid, ...pastDue, ...inFile, ...inSigning]) {
    out.set(id, {
      paid: payments.get(id) ?? null,
      expense_owed: owed.get(id) ?? null,
      bank_confirming: confirming.has(id),
      file_payment_day: fileDays.get(id) ?? null,
      searched_without_hit: searched.has(id),
      searched_until: searched.get(id) ?? null,
      looks_paid: proposed.get(id) ?? null,
      booked_payment: booked.get(id) ?? null,
    })
  }
  return out
}

type LooksPaid = NonNullable<SupplierInvoicePaymentProof['looks_paid']>
type BookedPayment = NonNullable<SupplierInvoicePaymentProof['booked_payment']>

/**
 * The unpaid invoices whose payment one posted verifikat already books, and
 * that verifikat: it books a bank row of exactly what is left (in kronor, the
 * invoice's own currency) dated on or after the invoice date, it debits
 * leverantörsskulder (the payables group, clearingLedger) by that amount, and
 * no invoice is linked to it yet. Only when it is the one such verifikat for
 * the invoice and the invoice is the one open invoice of the company it could
 * be for: two of either is a person's call. A verifikat that books the bank
 * row to a cost instead says nothing here: it may be the purchase booked a
 * second time, which a link cannot mend. Linking it (the link to an existing
 * verifikat) books nothing new.
 */
async function readBookedPayments(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
): Promise<Map<string, BookedPayment>> {
  const out = new Map<string, BookedPayment>()
  const candidates = invoices.filter((i) => isLedgerCurrency(i.currency) && i.invoice_date && Number(i.remaining_amount ?? 0) > 0)
  if (candidates.length === 0) return out
  const left = (i: { remaining_amount?: number | string | null }) => roundOre(Number(i.remaining_amount ?? 0))
  const from = candidates.reduce((min, i) => (i.invoice_date < min ? i.invoice_date : min), candidates[0]!.invoice_date)

  // Booked bank rows (the pointer at their verifikat) of what is left of one of them.
  type BookedRow = { id: string; date: string; amount: number | string; journal_entry_id: string | null }
  const rows = await readInSlices<BookedRow>([...new Set(candidates.map((i) => String(-left(i))))], async (slice) => ({
    data: await fetchAllRows<BookedRow>(({ from: first, to }) =>
      supabase
        .from('transactions')
        .select('id, date, amount, journal_entry_id')
        .eq('company_id', companyId)
        .gte('date', from)
        .in('amount', slice.map(Number))
        .not('journal_entry_id', 'is', null)
        .order('id', { ascending: true })
        .range(first, to),
    ),
    error: null,
  }))
  if (rows.error) throw rows.error
  const booked = rows.data.filter((row) => row.journal_entry_id)
  const entryIds = [...new Set(booked.map((row) => row.journal_entry_id as string))]
  if (entryIds.length === 0) return out

  type EntryRow = { id: string; status: string; voucher_series: string | null; voucher_number: number | null }
  const [entries, lines, linked, rivals] = await Promise.all([
    readInSlices<EntryRow>(entryIds, (slice) =>
      supabase.from('journal_entries').select('id, status, voucher_series, voucher_number').eq('company_id', companyId).in('id', slice),
    ),
    fetchLinesByEntryIds<{ id: string; journal_entry_id: string; account_number: string; debit_amount: number | string | null }>(
      supabase,
      entryIds,
      'id, journal_entry_id, account_number, debit_amount',
    ),
    readInSlices<{ journal_entry_id: string }>(entryIds, (slice) =>
      supabase.from('supplier_invoice_payments').select('journal_entry_id').eq('company_id', companyId).in('journal_entry_id', slice),
    ),
    // Every open invoice of the company with one of these amounts left: a
    // verifikat two of them could be the payment of is linked by a person.
    readInSlices<{ id: string; currency: string; invoice_date: string | null; remaining_amount: number | string | null }>(
      [...new Set(candidates.map((i) => String(left(i))))],
      (slice) =>
        supabase
          .from('supplier_invoices')
          .select('id, currency, invoice_date, remaining_amount')
          .eq('company_id', companyId)
          .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
          .eq('is_credit_note', false)
          .in('remaining_amount', slice.map(Number)),
    ),
  ])
  for (const read of [entries, linked, rivals]) if (read.error) throw read.error
  const posted = new Map(entries.data.filter((e) => e.status === 'posted').map((e) => [e.id, e]))
  const taken = new Set(linked.data.map((row) => row.journal_entry_id))
  const payablesDebit = new Map<string, number>()
  for (const line of lines) {
    if (clearingLedger(line.account_number) !== 'payables') continue
    payablesDebit.set(line.journal_entry_id, roundOre((payablesDebit.get(line.journal_entry_id) ?? 0) + Number(line.debit_amount ?? 0)))
  }

  for (const invoice of candidates) {
    const amount = left(invoice)
    const pays = booked.filter(
      (row) =>
        row.date >= invoice.invoice_date &&
        roundOre(Number(row.amount)) === -amount &&
        posted.has(row.journal_entry_id as string) &&
        !taken.has(row.journal_entry_id as string) &&
        payablesDebit.get(row.journal_entry_id as string) === amount,
    )
    const verifikat = [...new Set(pays.map((row) => row.journal_entry_id as string))]
    if (verifikat.length !== 1) continue
    const row = pays.find((r) => r.journal_entry_id === verifikat[0])!
    const couldBe = rivals.data.filter(
      (other) => isLedgerCurrency(other.currency) && left(other) === amount && (other.invoice_date ?? '') <= row.date,
    )
    if (couldBe.length !== 1 || couldBe[0]!.id !== invoice.id) continue
    const entry = posted.get(verifikat[0]!)!
    out.set(invoice.id, { journal_entry_id: entry.id, voucher_series: entry.voucher_series, voucher_number: entry.voucher_number, date: row.date })
  }
  return out
}

/** The bank row columns the matcher reads, and the invoice the row is proposed for. */
const PROPOSED_ROW_COLUMNS =
  'id, date, amount, currency, amount_sek, exchange_rate, reference, description, original_description, merchant_name, counterparty_account, potential_supplier_invoice_id'

/** The invoice columns the matcher reads, with its supplier's name and giros. */
const MATCHED_INVOICE_COLUMNS =
  'id, status, total, total_sek, exchange_rate, currency, remaining_amount, payment_reference, invoice_date, due_date, payee_bankgiro, payee_plusgiro, supplier:suppliers(name, bankgiro, plusgiro)'

/**
 * The unpaid invoices that an open bank row is proposed for as their
 * payment (potential_supplier_invoice_id, written by the bank feed's matcher
 * or the retroactive match), with the row's day and how sure the matcher's
 * own pass for the pair is now. One row per invoice: two open rows proposed
 * for one invoice is the person's call on the rows, so neither is said here,
 * and a pair no pass holds for any more (what is left has changed) is not
 * said either.
 */
async function readLooksPaid(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
  rules: SupplierPaymentProofRules | null,
): Promise<Map<string, LooksPaid>> {
  const out = new Map<string, LooksPaid>()
  if (!rules || invoices.length === 0) return out
  type ProposedRow = Transaction & { potential_supplier_invoice_id: string }
  const rows = await readInSlices<ProposedRow>(
    invoices.map((i) => i.id),
    (slice) =>
      supabase
        .from('open_bank_rows')
        .select(PROPOSED_ROW_COLUMNS)
        .eq('company_id', companyId)
        .in('potential_supplier_invoice_id', slice),
  )
  if (rows.error) throw rows.error
  const rowsOf = new Map<string, ProposedRow[]>()
  for (const row of rows.data) rowsOf.set(row.potential_supplier_invoice_id, [...(rowsOf.get(row.potential_supplier_invoice_id) ?? []), row])
  const single = [...rowsOf].flatMap(([invoiceId, proposed]) => (proposed.length === 1 ? [invoiceId] : []))
  if (single.length === 0) return out

  const matched = await readInSlices<SupplierInvoice>(single, (slice) =>
    supabase.from('supplier_invoices').select(MATCHED_INVOICE_COLUMNS).eq('company_id', companyId).in('id', slice),
  )
  if (matched.error) throw matched.error
  for (const invoice of matched.data) {
    const row = rowsOf.get(invoice.id)![0]!
    const level = rules.evidenceLevel(row, invoice)
    if (level) out.set(invoice.id, { transaction_id: row.id, date: row.date, level })
  }
  return out
}

/** An invoice a proposal would register, as the matcher reads it before it exists. */
export type PlannedInvoicePayment = Pick<
  SupplierInvoice,
  'total' | 'total_sek' | 'exchange_rate' | 'currency' | 'payment_reference' | 'invoice_date' | 'due_date'
> & { supplier: { name: string | null; bankgiro: string | null; plusgiro: string | null } | null }

/**
 * The day of the one open bank row that looks like the payment of an invoice
 * that is not registered yet: exactly its amount in its currency, on or after
 * its date, proposed for no other invoice, and a pass of the matcher holds for
 * the pair. Two such rows are the person's call, so nothing is said.
 */
export async function plannedInvoiceLooksPaid(
  supabase: SupabaseClient,
  companyId: string,
  planned: PlannedInvoicePayment,
  rules: SupplierPaymentProofRules,
): Promise<string | null> {
  if (!(planned.total > 0)) return null
  const { data, error } = await supabase
    .from('open_bank_rows')
    .select(PROPOSED_ROW_COLUMNS)
    .eq('company_id', companyId)
    .eq('currency', planned.currency)
    .eq('amount', -planned.total)
    .gte('date', planned.invoice_date)
    .is('potential_supplier_invoice_id', null)
    .order('date', { ascending: true })
    .limit(10)
  if (error) throw error
  const invoice = { ...planned, id: '', status: 'registered', remaining_amount: planned.total, payee_bankgiro: null, payee_plusgiro: null } as unknown as SupplierInvoice
  const pays = ((data ?? []) as unknown as Transaction[]).filter((row) => rules.evidenceLevel(row, invoice) !== null)
  return pays.length === 1 ? pays[0]!.date : null
}

interface AccountRow {
  id: string
  name: string | null
  ledger_account: string
  enabled: boolean
  kind: string | null
  bank_connection_id: string | null
}

interface PaymentEntryLine {
  journal_entry_id: string
  account_number: string
  credit_amount: number | string | null
}

async function readAccounts(supabase: SupabaseClient, companyId: string): Promise<AccountRow[]> {
  const { data, error } = await supabase
    .from('cash_accounts')
    .select('id, name, ledger_account, enabled, kind, bank_connection_id')
    .eq('company_id', companyId)
  if (error) throw error
  return (data ?? []) as AccountRow[]
}

/**
 * The last payment of each paid invoice: its day, and the name of the bank
 * account it left, from the payment's bank row, else from the cash account
 * its verifikat credits (a payment marked by hand, or linked to a verifikat
 * already booked).
 */
async function readPayments(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
): Promise<Map<string, { date: string; account: string | null }>> {
  const out = new Map<string, { date: string; account: string | null }>()
  if (invoices.length === 0) return out
  const [{ data: payments, error }, accounts] = await Promise.all([
    readInSlices<{ supplier_invoice_id: string; payment_date: string; transaction_id: string | null; journal_entry_id: string | null }>(
      invoices.map((i) => i.id),
      (slice) =>
        supabase
          .from('supplier_invoice_payments')
          .select('supplier_invoice_id, payment_date, transaction_id, journal_entry_id')
          .eq('company_id', companyId)
          .in('supplier_invoice_id', slice),
    ),
    readAccounts(supabase, companyId),
  ])
  if (error) throw error
  const last = new Map<string, (typeof payments)[number]>()
  for (const payment of payments) {
    const held = last.get(payment.supplier_invoice_id)
    if (!held || payment.payment_date > held.payment_date) last.set(payment.supplier_invoice_id, payment)
  }

  const bankRowIds = [...last.values()].flatMap((p) => (p.transaction_id ? [p.transaction_id] : []))
  const entryIds = [...last.values()].flatMap((p) => (!p.transaction_id && p.journal_entry_id ? [p.journal_entry_id] : []))
  const [bankRows, lines] = await Promise.all([
    readInSlices<{ id: string; cash_account_id: string | null }>(bankRowIds, (slice) =>
      supabase.from('transactions').select('id, cash_account_id').eq('company_id', companyId).in('id', slice),
    ),
    // Paged: one verifikat may pay a whole batch of invoices, with a line for each.
    readInSlices<PaymentEntryLine>(entryIds, async (slice) => ({
      data: await fetchAllRows<PaymentEntryLine>(({ from, to }) =>
        supabase
          .from('journal_entry_lines')
          .select('id, journal_entry_id, account_number, credit_amount')
          .in('journal_entry_id', slice)
          .order('id', { ascending: true })
          .range(from, to),
      ),
      error: null,
    })),
  ])
  if (bankRows.error) throw bankRows.error
  if (lines.error) throw lines.error

  const nameById = new Map(accounts.map((a) => [a.id, a.name?.trim() || null]))
  const accountOfRow = new Map(bankRows.data.map((r) => [r.id, r.cash_account_id ? (nameById.get(r.cash_account_id) ?? null) : null]))
  const nameOfLedger = (ledger: string) => accounts.find((a) => a.ledger_account === ledger)?.name?.trim() || null
  const accountOfEntry = new Map<string, string | null>()
  for (const line of lines.data) {
    if (Number(line.credit_amount ?? 0) > 0 && isCashLedger(line.account_number)) {
      accountOfEntry.set(line.journal_entry_id, nameOfLedger(line.account_number))
    }
  }
  for (const [invoiceId, payment] of last) {
    const account = payment.transaction_id
      ? accountOfRow.get(payment.transaction_id)
      : payment.journal_entry_id
        ? accountOfEntry.get(payment.journal_entry_id)
        : null
    out.set(invoiceId, { date: payment.payment_date, account: account ?? null })
  }
  return out
}

/** The invoices a person paid whose utlägg is still owed: the claim's verifikat is the invoice's payment verifikat. */
async function readOwedClaims(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
): Promise<Map<string, { payer: string | null }>> {
  const byEntry = new Map(
    invoices.flatMap((i) => (i.payment_journal_entry_id ? [[i.payment_journal_entry_id, i.id] as const] : [])),
  )
  const out = new Map<string, { payer: string | null }>()
  for (const [entryId, claim] of await owedClaimsByVerifikat(supabase, companyId, [...byEntry.keys()])) {
    const invoiceId = byEntry.get(entryId)
    if (invoiceId) out.set(invoiceId, { payer: claim.claimant_name.trim() || null })
  }
  return out
}

async function readFileDays(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
): Promise<Map<string, string>> {
  const batchOf = new Map(invoices.map((i) => [i.id, i.open_payment?.batch?.id ?? null]))
  const { data, error } = await readInSlices<{ supplier_invoice_id: string; batch_id: string; payment_date: string }>([...batchOf.keys()], (slice) =>
    supabase
      .from('supplier_payment_batch_items')
      .select('supplier_invoice_id, batch_id, payment_date')
      .eq('company_id', companyId)
      .in('supplier_invoice_id', slice),
  )
  if (error) throw error
  return new Map(
    data.filter((item) => batchOf.get(item.supplier_invoice_id) === item.batch_id).map((item) => [item.supplier_invoice_id, item.payment_date]),
  )
}

/** The invoices whose order the bank is confirming after its signing finished (isBankConfirming). */
async function readConfirming(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
): Promise<Set<string>> {
  const invoiceOfOrder = new Map(
    invoices.flatMap((i) =>
      i.open_payment?.payment_order?.status === 'awaiting_signature' ? [[i.open_payment.payment_order.id, i.id] as const] : [],
    ),
  )
  const orders = await readInSlices<{ id: string; status: string; batch_id: string | null; outcome_unknown_at: string | null }>(
    [...invoiceOfOrder.keys()],
    (slice) =>
      supabase.from('payment_orders').select('id, status, batch_id, outcome_unknown_at').eq('company_id', companyId).in('id', slice),
  )
  if (orders.error) throw orders.error
  const signings = await readInSlices<{ id: string; status: string }>(
    [...new Set(orders.data.flatMap((o) => (o.batch_id ? [o.batch_id] : [])))],
    (slice) => supabase.from('payment_order_batches').select('id, status').eq('company_id', companyId).in('id', slice),
  )
  if (signings.error) throw signings.error
  const signingStatus = new Map(signings.data.map((s) => [s.id, s.status]))
  return new Set(
    orders.data
      .filter((order) => isBankConfirming(order, order.batch_id ? signingStatus.get(order.batch_id) : null))
      .map((order) => invoiceOfOrder.get(order.id)!),
  )
}

/** A bank connection reads its rows at least once a day; a weekend's silence is not a gap, longer is. */
const FEED_FRESH_DAYS = 3

/**
 * Since when the company's bank accounts have been followed without a gap, and
 * the last day that stays true without a new sync, or null when they are not
 * all followed now: every enabled bank account has an
 * active connection that answered within FEED_FRESH_DAYS, and the period
 * starts at the first bank row of the account with the shortest history. An
 * account no feed reads may hold the payment, so one such account means
 * nothing can be said about all of them. A company card counts only when it is
 * connected: its purchases reach the bank account as one payment.
 */
export function accountsFollowedSince(
  accounts: ReadonlyArray<Pick<AccountRow, 'id' | 'enabled' | 'kind' | 'bank_connection_id'>>,
  connections: ReadonlyArray<{ id: string; status: string; last_synced_at: string | null }>,
  firstRowOf: ReadonlyMap<string, string>,
  today: string,
): { since: string; freshUntil: string } | null {
  // The day each live connection last synced.
  const live = new Map(
    connections.flatMap((c) => {
      if (c.status !== 'active' || c.last_synced_at === null) return []
      const synced = todayIsoStockholm(new Date(c.last_synced_at))
      return synced >= addDaysIso(today, -FEED_FRESH_DAYS) ? [[c.id, synced] as const] : []
    }),
  )
  const followed = accounts.filter((a) => a.enabled && (a.kind !== 'card' || a.bank_connection_id !== null))
  if (followed.length === 0) return null
  let since: string | null = null
  let oldestSync: string | null = null
  for (const account of followed) {
    const first = firstRowOf.get(account.id)
    const synced = account.bank_connection_id ? live.get(account.bank_connection_id) : undefined
    if (!synced || !first) return null
    if (since === null || first > since) since = first
    if (oldestSync === null || synced < oldestSync) oldestSync = synced
  }
  // The search stands while every feed it read is still fresh.
  return since && oldestSync ? { since, freshUntil: addDaysIso(oldestSync, FEED_FRESH_DAYS) } : null
}

/**
 * The invoices past due the bank accounts were searched for and hold no
 * payment of: the accounts are all followed since before the invoice was
 * dated, no bank row is proposed as its payment, and no outgoing row since
 * then is for what is left of it. The last is not a match, only what keeps
 * "ingen betalning hittad" from being said beside a row that may be it. An
 * invoice in another currency is left out: what its payment took in kronor is
 * not known. Each with the last day the search stands (accountsFollowedSince).
 */
async function readSearchedWithoutHit(
  supabase: SupabaseClient,
  companyId: string,
  invoices: readonly PaymentProofInvoice[],
  today: string,
): Promise<Map<string, string>> {
  const candidates = invoices.filter((i) => isLedgerCurrency(i.currency))
  if (candidates.length === 0) return new Map()
  const [accounts, { data: connections, error: connectionError }] = await Promise.all([
    readAccounts(supabase, companyId),
    supabase.from('bank_connections').select('id, status, last_synced_at').eq('company_id', companyId),
  ])
  if (connectionError) throw connectionError
  const connected = accounts.filter((a) => a.enabled && a.bank_connection_id)
  const firstRows = await Promise.all(
    connected.map(async (account) => {
      const { data, error } = await supabase
        .from('transactions')
        .select('date')
        .eq('company_id', companyId)
        .eq('cash_account_id', account.id)
        .order('date', { ascending: true })
        .limit(1)
      if (error) throw error
      return [account.id, (data as Array<{ date: string }> | null)?.[0]?.date ?? null] as const
    }),
  )
  const followed = accountsFollowedSince(
    accounts,
    (connections ?? []) as Array<{ id: string; status: string; last_synced_at: string | null }>,
    new Map(firstRows.flatMap(([id, date]) => (date ? [[id, date] as const] : []))),
    today,
  )
  const covered = followed === null ? [] : candidates.filter((i) => followed.since <= i.invoice_date)
  if (followed === null || covered.length === 0) return new Map()

  // What the payment may have been: what is left, and that amount in whole kronor.
  const outgoingOf = (i: PaymentProofInvoice): number[] => {
    const left = Number(i.remaining_amount ?? 0)
    return [...new Set([roundOre(-left), -Math.round(left), -Math.floor(left), -Math.ceil(left)])]
  }
  const from = covered.reduce((min, i) => (i.invoice_date < min ? i.invoice_date : min), covered[0]!.invoice_date)
  const [proposed, sameAmount] = await Promise.all([
    readInSlices<{ potential_supplier_invoice_id: string }>(covered.map((i) => i.id), (slice) =>
      supabase.from('transactions').select('potential_supplier_invoice_id').eq('company_id', companyId).in('potential_supplier_invoice_id', slice),
    ),
    // Paged: an everyday amount fills more than one page, and a row left out would read as no payment.
    readInSlices<{ date: string; amount: number | string }>([...new Set(covered.flatMap(outgoingOf))].map(String), async (slice) => ({
      data: await fetchAllRows<{ date: string; amount: number | string }>(({ from: first, to }) =>
        supabase
          .from('transactions')
          .select('id, date, amount')
          .eq('company_id', companyId)
          .gte('date', from)
          .in('amount', slice.map(Number))
          .order('id', { ascending: true })
          .range(first, to),
      ),
      error: null,
    })),
  ])
  if (proposed.error) throw proposed.error
  if (sameAmount.error) throw sameAmount.error
  const proposedIds = new Set(proposed.data.map((r) => r.potential_supplier_invoice_id))
  return new Map(
    covered
      .filter((i) => {
        if (proposedIds.has(i.id)) return false
        const amounts = outgoingOf(i)
        return !sameAmount.data.some((row) => row.date >= i.invoice_date && amounts.includes(roundOre(Number(row.amount))))
      })
      .map((i) => [i.id, followed.freshUntil] as const),
  )
}
