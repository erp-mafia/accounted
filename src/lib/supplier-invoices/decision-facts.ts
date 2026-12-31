/**
 * What a person reads before attesting a supplier invoice, the same at every
 * door (the Inkorg, the list, the invoice, Hem, the mail's links, a proposal):
 * which account the cost lands on and how that compares with the supplier's
 * earlier invoices, the verifikat that booked it, the picture of it, and a
 * payment that seems to be made already.
 *
 * Grouped reads for a handful of invoices (one screen, one mail), never a
 * whole register. The client is the caller's: a session's under RLS, or the
 * service role for a mail's link; every query filters by company_id.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { mapWithConcurrency } from '@/lib/concurrency'
import { firstDocumentOnEntries } from '@/lib/core/documents/payment-underlag'
import type { Logger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import {
  accountReasonOf,
  costAccountsOf,
  EARLIER_INVOICES_READ,
  type AccountReason,
  type CostAccount,
  type CostLine,
  type CostRow,
} from './account-reason'
import { loadOpenPaymentInstructions } from './lifecycle-stages'
import {
  loadSupplierInvoicePaymentProof,
  plannedInvoiceLooksPaid,
  type PaymentProofInvoice,
  type PlannedInvoicePayment,
  type SupplierPaymentProofRules,
} from './payment-facts'
import { supplierInvoicePaymentState } from './payment-state'
import { settlementBooksRegistrationFirst } from './registration-first'

export interface DecisionAccount extends CostAccount {
  /** The company's own name of the account; null when its chart has none. */
  name: string | null
  /** The invoice rows on it, which "Byt" moves; empty when the verifikat says the account, not the rows. */
  item_ids: string[]
}

export interface SupplierInvoiceDecisionFacts {
  invoice_id: string
  /** What the invoice is for, in the words of its largest row; null when no row says. */
  what: string | null
  /** The accounts the cost lands on, the largest first; empty when the invoice names none. */
  accounts: DecisionAccount[]
  /** The currency of the accounts' amounts. */
  accounts_currency: string
  /** How the main account compares with the supplier's earlier invoices. */
  reason: AccountReason | null
  /** The verifikat that booked it; null when it is not booked yet. */
  booked: { journal_entry_id: string; voucher: string; entry_date: string } | null
  /**
   * The day Bokför would date it, for a company that books its supplier
   * invoices in a step of their own; null when it is booked, and where a
   * missing verifikat does not mean unbooked (settlementBooksRegistrationFirst).
   */
  books_on: string | null
  /** The picture: the invoice's own file, else the first on its verifikat. */
  document_id: string | null
  /** A payment that seems made already: a posted verifikat, or an open bank row. */
  looks_paid: { kind: 'verifikat'; voucher: string } | { kind: 'bank_row'; date: string } | null
}

/** The facts as the attest view shows them, also on the mail's pages: no ids. */
export interface AttestFactsView {
  what: string | null
  accounts: Array<Pick<DecisionAccount, 'account' | 'name' | 'amount'>>
  accounts_currency: string
  reason: AccountReason | null
  booked: { voucher: string; entry_date: string } | null
  looks_paid: SupplierInvoiceDecisionFacts['looks_paid']
}

function attestFactsView(facts: SupplierInvoiceDecisionFacts): AttestFactsView {
  return {
    what: facts.what,
    accounts: facts.accounts.map(({ account, name, amount }) => ({ account, name, amount })),
    accounts_currency: facts.accounts_currency,
    reason: facts.reason,
    booked: facts.booked && { voucher: facts.booked.voucher, entry_date: facts.booked.entry_date },
    looks_paid: facts.looks_paid,
  }
}

/**
 * The facts for the mail's pages, by invoice id, with whether there is a
 * picture. They add to an answer the page can already take: unread, they are
 * logged and left out.
 */
export async function readAttestFactsViews(
  service: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  rules: SupplierPaymentProofRules | null,
  log: Pick<Logger, 'warn'>,
): Promise<Map<string, { facts: AttestFactsView; has_document: boolean }>> {
  try {
    const facts = await loadSupplierInvoiceDecisionFacts(service, companyId, invoiceIds, rules)
    return new Map([...facts].map(([id, one]) => [id, { facts: attestFactsView(one), has_document: one.document_id !== null }]))
  } catch (error) {
    log.warn('attest facts left out', { error: error instanceof Error ? error.message : String(error) })
    return new Map()
  }
}

type InvoiceRow = PaymentProofInvoice & {
  supplier_id: string
  document_id: string | null
  registration_journal_entry_id: string | null
  delivery_date: string | null
  reverse_charge: boolean | null
  reverse_charge_kind: string | null
  registration_purchase: string | null
  supplier: { supplier_type: string | null } | null
  items: Array<CostRow & { id: string; description: string | null }> | null
}

interface EntryRow {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  lines: CostLine[] | null
}

/** The largest row's own words: what most of the invoice is for. */
function whatFor(items: ReadonlyArray<Pick<CostRow, 'line_total'> & { description: string | null }>): string | null {
  const said = items.filter((item) => item.description?.trim())
  const [largest] = [...said].sort((a, b) => Math.abs(Number(b.line_total) || 0) - Math.abs(Number(a.line_total) || 0))
  return largest?.description?.trim() ?? null
}

/** Suppliers read at once for their earlier invoices. */
const SUPPLIERS_AT_ONCE = 8

/** The main account of each of the supplier's latest booked invoices, newest first, by invoice id. */
async function earlierAccounts(
  supabase: SupabaseClient,
  companyId: string,
  supplierId: string,
  spare: number,
): Promise<Array<{ id: string; account: string }>> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, items:supplier_invoice_items(account_number, line_total)')
    .eq('company_id', companyId)
    .eq('supplier_id', supplierId)
    .eq('is_credit_note', false)
    .neq('status', 'reversed')
    .not('registration_journal_entry_id', 'is', null)
    .order('invoice_date', { ascending: false })
    .order('id', { ascending: false })
    .limit(EARLIER_INVOICES_READ + spare)
  if (error) throw error
  return ((data ?? []) as Array<{ id: string; items: CostRow[] | null }>).flatMap((row) => {
    const account = costAccountsOf(row.items ?? []).accounts[0]?.account
    return account ? [{ id: row.id, account }] : []
  })
}

/** Throws on a failed read. An id that is not the company's is left out. */
export async function loadSupplierInvoiceDecisionFacts(
  supabase: SupabaseClient,
  companyId: string,
  invoiceIds: readonly string[],
  rules: SupplierPaymentProofRules | null = null,
): Promise<Map<string, SupplierInvoiceDecisionFacts>> {
  const out = new Map<string, SupplierInvoiceDecisionFacts>()
  const ids = [...new Set(invoiceIds)]
  if (ids.length === 0) return out

  const { data: invoices, error } = await readInSlices<InvoiceRow>(ids, (slice) =>
    supabase
      .from('supplier_invoices')
      .select(
        'id, supplier_id, status, is_credit_note, currency, invoice_date, due_date, remaining_amount, auto_debit, bank_entered_at, paid_at, payment_journal_entry_id, document_id, registration_journal_entry_id, delivery_date, reverse_charge, reverse_charge_kind, registration_purchase, supplier:suppliers(supplier_type), items:supplier_invoice_items(id, description, account_number, line_total, accrual_balance_account)',
      )
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw error
  if (invoices.length === 0) return out

  const entryIds = [...new Set(invoices.flatMap((row) => row.registration_journal_entry_id ?? []))]
  const withoutFile = invoices.flatMap((row) => (row.document_id ? [] : (row.registration_journal_entry_id ?? [])))
  const perSupplier = new Map<string, number>()
  for (const row of invoices) perSupplier.set(row.supplier_id, (perSupplier.get(row.supplier_id) ?? 0) + 1)
  const suppliers = [...perSupplier.keys()]

  const [settings, entries, documents, earlier, open] = await Promise.all([
    supabase.from('company_settings').select('accounting_method, defer_invoice_booking').eq('company_id', companyId).maybeSingle(),
    readInSlices<EntryRow>(entryIds, (slice) =>
      supabase
        .from('journal_entries')
        .select('id, voucher_series, voucher_number, entry_date, lines:journal_entry_lines(account_number, debit_amount, credit_amount)')
        .eq('company_id', companyId)
        .in('id', slice),
    ),
    firstDocumentOnEntries(supabase, companyId, withoutFile),
    // The invoices asked about may themselves be among the supplier's latest: read as many more.
    mapWithConcurrency(suppliers, SUPPLIERS_AT_ONCE, (id) => earlierAccounts(supabase, companyId, id, perSupplier.get(id) ?? 1)),
    loadOpenPaymentInstructions(supabase, companyId, ids),
  ])
  if (settings.error) throw settings.error
  if (entries.error) throw entries.error
  // The attest is what is being decided: that it holds the payment says nothing here, and
  // would hide a payment already made (supplierInvoiceMayLookPaid).
  const owed = invoices.map((row) => ({
    ...row,
    remaining_amount: Number(row.remaining_amount ?? 0),
    open_payment: open.get(row.id) ?? null,
    waits_for_attest: false,
  }))
  const proofs = await loadSupplierInvoicePaymentProof(supabase, companyId, owed, undefined, rules)
  const entryById = new Map(entries.data.map((entry) => [entry.id, entry]))
  const earlierBySupplier = new Map(suppliers.map((id, at) => [id, earlier[at]]))

  for (const invoice of owed) {
    const entry = invoice.registration_journal_entry_id ? (entryById.get(invoice.registration_journal_entry_id) ?? null) : null
    const items = invoice.items ?? []
    const { from, accounts } = costAccountsOf(items, entry?.lines ?? null)
    const before = (earlierBySupplier.get(invoice.supplier_id) ?? []).filter((row) => row.id !== invoice.id).map((row) => row.account)
    const state = supplierInvoicePaymentState(invoice, { proof: proofs.get(invoice.id) ?? null })
    out.set(invoice.id, {
      invoice_id: invoice.id,
      what: whatFor(items),
      accounts_currency: from === 'rows' ? invoice.currency : 'SEK',
      accounts: accounts.map((cost) => ({
        ...cost,
        name: null,
        item_ids: from === 'verifikat' ? [] : items.filter((item) => item.account_number === cost.account).map((item) => item.id),
      })),
      reason: accountReasonOf(accounts[0]?.account ?? null, before),
      booked: entry ? { journal_entry_id: entry.id, voucher: formatVoucher(entry), entry_date: entry.entry_date } : null,
      books_on: settlementBooksRegistrationFirst(settings.data, invoice)
        ? supplierInvoiceRegistrationDate(invoice, invoice.supplier?.supplier_type)
        : null,
      document_id: invoice.document_id ?? (entry ? (documents.get(entry.id) ?? null) : null),
      looks_paid:
        state?.code === 'looks_booked' && state.verifikat
          ? { kind: 'verifikat', voucher: formatVoucher(state.verifikat) }
          : state?.code === 'looks_paid' && state.date
            ? { kind: 'bank_row', date: state.date }
            : null,
    })
  }

  const names = await accountNames(supabase, companyId, [...out.values()].flatMap((facts) => facts.accounts.map((entry) => entry.account)))
  for (const facts of out.values()) for (const account of facts.accounts) account.name = names.get(account.account) ?? null
  return out
}

/** The company's own names of these accounts; one its chart does not name is left out. */
async function accountNames(supabase: SupabaseClient, companyId: string, accounts: readonly string[]): Promise<Map<string, string>> {
  const numbers = [...new Set(accounts)]
  if (numbers.length === 0) return new Map()
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name')
    .eq('company_id', companyId)
    .in('account_number', numbers)
  if (error) throw error
  return new Map(
    ((data ?? []) as Array<{ account_number: string; account_name: string | null }>).flatMap((row) => {
      const name = row.account_name?.trim()
      return name ? [[row.account_number, name] as const] : []
    }),
  )
}

/** An invoice a proposal would register: what a yes to it rests on, read before it exists. */
export interface PlannedInvoice extends PlannedInvoicePayment {
  supplier_id: string
  items: ReadonlyArray<CostRow & { description: string | null }>
}

/** The same facts for an invoice that is not registered yet: its verifikat is what the yes would post. */
export async function loadPlannedInvoiceFacts(
  supabase: SupabaseClient,
  companyId: string,
  planned: PlannedInvoice,
  rules: SupplierPaymentProofRules,
): Promise<AttestFactsView> {
  const { accounts } = costAccountsOf(planned.items)
  const [before, names, paidOn] = await Promise.all([
    earlierAccounts(supabase, companyId, planned.supplier_id, 0),
    accountNames(supabase, companyId, accounts.map((entry) => entry.account)),
    plannedInvoiceLooksPaid(supabase, companyId, planned, rules),
  ])
  return {
    what: whatFor(planned.items),
    accounts: accounts.map((entry) => ({ ...entry, name: names.get(entry.account) ?? null })),
    accounts_currency: planned.currency,
    reason: accountReasonOf(accounts[0]?.account ?? null, before.map((row) => row.account)),
    booked: null,
    looks_paid: paidOn ? { kind: 'bank_row', date: paidOn } : null,
  }
}
