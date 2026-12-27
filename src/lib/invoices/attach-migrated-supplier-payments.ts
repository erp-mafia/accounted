/**
 * Tie a migrated supplier invoice that arrived PAID to the verifikat that paid
 * it.
 *
 * The import reads the ledger (SIE) and the supplier register separately. The
 * reconciliation after it (bulk-reconcile-supplier-vouchers.ts) links OPEN
 * invoices only, so an invoice the source system lists as paid stood here as
 * paid by nothing: its page named no paying verifikat, the verifikat on 2440
 * counted as one without an invoice (payables_vs_ledger), and the payment
 * asked for an underlag although its invoice has one (payment-underlag.ts).
 *
 * The pair is read, never guessed. Fortnox ends the text of a payment
 * verifikat with its own number for the invoice ("Levbet Leverantör AB (487)")
 * and the imported invoice keeps that number (fortnox_number, unique per
 * company). A pair is made only when all of this holds:
 *
 *   - the invoice's registration verifikat is linked, so the other verifikat
 *     that cites it is not the registration itself;
 *   - of the live verifikat of the previous system's books that end with the
 *     number, exactly one besides the registration touches 244x, and it debits
 *     exactly the invoice's total. A part payment, or a payment booked twice or
 *     taken back, leaves more than one or another amount;
 *   - that verifikat is not dated before the invoice: a number series that
 *     started over gives an old payment the number of a new invoice;
 *   - its credits are money that left: a bank or cash account, or the owner's
 *     private funds, with öresavrundning beside it at most. A credit on a cost
 *     or VAT account takes the purchase back and pays nothing.
 *
 * Anything else is left as it is. The write is the one row of
 * attach_supplier_invoice_settlement_voucher: no amount or status of the
 * invoice changes and no journal entry is touched. It is idempotent: an
 * invoice with a payment row is not read again.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { previousSystemEntries } from '@/lib/bookkeeping/imported-entries'
import { createLogger } from '@/lib/logger'
import { ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre } from '@/lib/money'
import { readRejectedInvoicesOfVouchers } from '@/lib/reconciliation/rejected-pairs'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { chunk } from '@/lib/utils'
import { attachSupplierInvoiceSettlementVoucher, type AttachSettlementErrorCode } from './attach-settlement-voucher'
import { citedInvoiceNumber, paidBeforeInvoice } from './bulk-reconcile-supplier-vouchers'
import { OWNER_PRIVATE_FUNDS_ACCOUNTS } from './supplier-settlement-side'

const log = createLogger('attach-migrated-supplier-payments')

/** BAS 2440-2449 Leverantörsskulder: the payment verifikat debits it. */
const AP_ACCOUNT_PREFIX = '244'
/** BAS 19xx Kassa och bank: the money that left. */
const BANK_ACCOUNT_PREFIX = '19'

export interface MigratedPaymentLink {
  supplier_invoice_id: string
  journal_entry_id: string
  amount: number
}

export interface AttachMigratedPaymentsResult {
  /** Paid Fortnox invoices in SEK with a linked registration and no payment row. */
  scanned: number
  /** Tied to their payment verifikat (or that would be, when dryRun). */
  attached: number
  /** No single verifikat that pays the invoice, by the rules above. */
  unmatched: number
  /** A person has said that the verifikat's bank row did not pay the invoice. */
  dismissed: number
  /** Pairs the RPC refused, by its code. */
  refused: Partial<Record<AttachSettlementErrorCode, number>>
  links: MigratedPaymentLink[]
}

interface PaidInvoiceRow {
  id: string
  fortnox_number: string | null
  total: number | string | null
  invoice_date: string | null
  registration_journal_entry_id: string | null
}

interface CitingEntry {
  id: string
  description: string | null
  entry_date: string
}

interface EntryLine {
  id: string
  journal_entry_id: string
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

export async function attachMigratedSupplierPayments(options: {
  supabase: SupabaseClient
  companyId: string
  /** Real user id: written onto the payment row. */
  userId: string
  /** A durable import's current batch. Left out: every such invoice of the company. */
  invoiceIds?: string[]
  /** Judge every pair against the real rules, writing nothing. Default false. */
  dryRun?: boolean
}): Promise<AttachMigratedPaymentsResult> {
  const { supabase, companyId, userId, invoiceIds, dryRun = false } = options
  const result: AttachMigratedPaymentsResult = { scanned: 0, attached: 0, unmatched: 0, dismissed: 0, refused: {}, links: [] }

  const paid = (await readPaidInvoices(supabase, companyId, invoiceIds))
    // Fortnox numbers are digits; anything else could widen the pattern below.
    .filter((row) => /^\d+$/.test(row.fortnox_number ?? '') && Number(row.total) > 0)
  const explained = await invoicesWithPaymentRow(supabase, companyId, paid.map((row) => row.id))
  const invoices = paid.filter((row) => !explained.has(row.id))
  result.scanned = invoices.length
  if (invoices.length === 0) return result

  const citing = await readCitingEntries(supabase, companyId, invoices.map((invoice) => invoice.fortnox_number!))
  const payments = await readPayments(supabase, [...citing.values()].flat().map((entry) => entry.id))

  const pairs: MigratedPaymentLink[] = []
  for (const invoice of invoices) {
    const total = roundOre(Number(invoice.total))
    const onPayables = (citing.get(invoice.fortnox_number!) ?? [])
      .filter((entry) => entry.id !== invoice.registration_journal_entry_id && payments.has(entry.id))
    const payment = onPayables.length === 1 ? payments.get(onPayables[0].id)! : null
    if (!payment || Math.abs(payment.netDebit - total) > ORE_TOLERANCE || !payment.moneyLeft || paidBeforeInvoice(onPayables[0], invoice)) {
      result.unmatched++
      continue
    }
    pairs.push({ supplier_invoice_id: invoice.id, journal_entry_id: onPayables[0].id, amount: total })
  }
  if (pairs.length === 0) return result

  // A person's "this row did not pay it" outranks the text. A failed read
  // stops the run before the first write.
  const rejected = await readRejectedInvoicesOfVouchers(supabase, companyId, pairs.map((pair) => pair.journal_entry_id))
  let failed: Error | null = null
  for (const pair of pairs) {
    if (rejected.get(pair.journal_entry_id)?.has(pair.supplier_invoice_id)) {
      result.dismissed++
      continue
    }
    const outcome = await attachSupplierInvoiceSettlementVoucher(supabase, {
      companyId,
      userId,
      supplierInvoiceId: pair.supplier_invoice_id,
      journalEntryId: pair.journal_entry_id,
      notes: 'Fortnox invoice number in the voucher text',
      dryRun,
      linkBasis: 'import_carried_over',
    })
    if (outcome.ok) {
      result.attached++
      result.links.push(pair)
    } else if (outcome.code === 'ATTACH_SI_SETTLEMENT_DB_ERROR') {
      // Nothing is known about this pair, so the run fails and the caller
      // tries again: after the other pairs, which one failure never holds up.
      failed ??= new Error(`attach_supplier_invoice_settlement_voucher failed: ${String(outcome.details?.reason ?? 'unknown')}`)
    } else {
      result.refused[outcome.code] = (result.refused[outcome.code] ?? 0) + 1
    }
  }

  log.info('paid supplier invoices tied to their payment verifikat', {
    companyId, dryRun, scanned: result.scanned, attached: result.attached, unmatched: result.unmatched,
    dismissed: result.dismissed, refused: result.refused,
  })
  if (failed) throw failed
  return result
}

/** The live verifikat of the previous system's books, by the invoice number each one ends with. */
async function readCitingEntries(supabase: SupabaseClient, companyId: string, numbers: string[]): Promise<Map<string, CitingEntry[]>> {
  const wanted = new Set(numbers)
  const citing = new Map<string, CitingEntry[]>()
  for (const slice of chunk([...wanted], ID_READ_CHUNK)) {
    const inSlice = new Set(slice)
    const entries = await fetchAllRows<CitingEntry>(({ from, to }) =>
      previousSystemEntries(supabase, 'id, description, entry_date')
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .likeAnyOf('description', slice.map((number) => `%(${number})%`))
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const entry of entries) {
      const number = citedInvoiceNumber(entry.description)
      if (number && inSlice.has(number)) citing.set(number, [...(citing.get(number) ?? []), entry])
    }
  }
  return citing
}

/** Per verifikat that touches 244x: its net debit there, and whether its credits elsewhere are money that left. */
async function readPayments(supabase: SupabaseClient, entryIds: string[]): Promise<Map<string, { netDebit: number; moneyLeft: boolean }>> {
  const lines = await fetchLinesByEntryIds<EntryLine>(
    supabase, [...new Set(entryIds)], 'journal_entry_id, account_number, debit_amount, credit_amount')
  const netDebit = new Map<string, number>()
  const money = new Set<string>()
  const notMoney = new Set<string>()
  for (const line of lines) {
    const credit = Number(line.credit_amount ?? 0)
    if (line.account_number.startsWith(AP_ACCOUNT_PREFIX)) {
      const net = (netDebit.get(line.journal_entry_id) ?? 0) + Number(line.debit_amount ?? 0) - credit
      netDebit.set(line.journal_entry_id, roundOre(net))
    } else if (credit > 0 && line.account_number !== ORE_ROUNDING_ACCOUNT) {
      (isMoneyOut(line.account_number) ? money : notMoney).add(line.journal_entry_id)
    }
  }
  return new Map([...netDebit].map(([entryId, net]) =>
    [entryId, { netDebit: net, moneyLeft: money.has(entryId) && !notMoney.has(entryId) }]))
}

function isMoneyOut(account: string): boolean {
  return account.startsWith(BANK_ACCOUNT_PREFIX) || OWNER_PRIVATE_FUNDS_ACCOUNTS.includes(account)
}

/** Paid invoices in SEK with a linked registration, credit notes left out: what the RPC accepts. */
async function readPaidInvoices(supabase: SupabaseClient, companyId: string, invoiceIds?: string[]): Promise<PaidInvoiceRow[]> {
  const read = (ids?: string[]) =>
    fetchAllRows<PaidInvoiceRow>(({ from, to }) => {
      let query = supabase
        .from('supplier_invoices')
        .select('id, fortnox_number, total, invoice_date, registration_journal_entry_id')
        .eq('company_id', companyId)
        .eq('status', 'paid')
        .eq('currency', 'SEK')
        .eq('is_credit_note', false)
        .not('fortnox_number', 'is', null)
        .not('registration_journal_entry_id', 'is', null)
      if (ids) query = query.in('id', ids)
      return query.order('id', { ascending: true }).range(from, to)
    })
  if (!invoiceIds) return read()
  const rows: PaidInvoiceRow[] = []
  for (const ids of chunk(invoiceIds, ID_READ_CHUNK)) rows.push(...await read(ids))
  return rows
}

async function invoicesWithPaymentRow(supabase: SupabaseClient, companyId: string, invoiceIds: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  for (const ids of chunk(invoiceIds, ID_READ_CHUNK)) {
    const rows = await fetchAllRows<{ supplier_invoice_id: string }>(({ from, to }) =>
      supabase
        .from('supplier_invoice_payments')
        .select('id, supplier_invoice_id')
        .eq('company_id', companyId)
        .in('supplier_invoice_id', ids)
        .order('id', { ascending: true })
        .range(from, to),
    )
    for (const row of rows) found.add(row.supplier_invoice_id)
  }
  return found
}
