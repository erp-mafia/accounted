/**
 * The invoicing block's booking-time warning for a typed verifikat
 * (contract: lib/bookkeeping/voucher-block-warnings.ts): the verifikat
 * settles kundfordringar or leverantörsskulder by exactly what an open
 * invoice has left to pay.
 *
 * A payment is meant to be matched to its invoice: the match books the same
 * lines and marks the invoice paid. A verifikat typed straight onto the
 * control account books the money but leaves the invoice open, so the
 * reskontra keeps saying "unpaid" while the account says "settled". The bank
 * row door already stops for this (the invoice-match intercept of
 * categorize); a typed verifikat did not ask.
 *
 * What counts: the verifikat's net credit on the customer receivables
 * account, or its net debit on the supplier payables account, equal to the
 * remaining amount of an invoice that is still owed (customer: sent, overdue,
 * partly paid; supplier: registered, approved, overdue, partly paid).
 * Invoices in kronor only: a foreign invoice's remaining amount is not the
 * amount the account carries. A rättelse and an ingående balans are left
 * alone: neither is a payment being typed.
 *
 * The person confirms like every other warning (acknowledged_warnings) when
 * the posting is meant: a kvittning, a correction of an earlier mistake.
 * Throws when a read fails; the guard never lets that stop a booking.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { invoiceNumberOf, type InvoiceNumbers } from '@/lib/bookkeeping/invoice-number'
import { MATCHABLE_SUPPLIER_INVOICE_STATUSES, OWED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import type { VoucherBlockWarningInput } from '@/lib/bookkeeping/voucher-block-warnings'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { supplierInvoicesHoldUnderlag } from '@/lib/core/documents/payment-underlag'
import { OWNER_PRIVATE_FUNDS_ACCOUNT } from '@/lib/invoices/invoice-settlement-side'
import { OWNER_PRIVATE_FUNDS_ACCOUNTS } from '@/lib/invoices/supplier-settlement-side'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { isCashAccount } from '@/lib/transactions/skattekonto-tax-accounts'
import { formatCurrency } from '@/lib/utils'

/** At most this many invoices are named; one is the usual case. */
const NAMED_INVOICES = 3

interface CoveredInvoice {
  kind: 'customer' | 'supplier'
  id: string
  number: string
}

export async function openInvoiceVoucherWarning(
  supabase: SupabaseClient,
  companyId: string,
  input: VoucherBlockWarningInput,
): Promise<VoucherWarning | null> {
  if (input.replaces || input.opening_balance) return null

  const receivableAccount = resolveAccountRole(PINNED_JURISDICTION, 'accounts_receivable')
  const payableAccount = resolveAccountRole(PINNED_JURISDICTION, 'accounts_payable')
  let receivableSettled = 0
  let payableSettled = 0
  for (const line of input.lines) {
    const debit = Number(line.debit_amount) || 0
    const credit = Number(line.credit_amount) || 0
    if (line.account_number === receivableAccount) receivableSettled += credit - debit
    else if (line.account_number === payableAccount) payableSettled += debit - credit
  }
  receivableSettled = roundOre(receivableSettled)
  payableSettled = roundOre(payableSettled)
  if (receivableSettled <= 0 && payableSettled <= 0) return null

  const covered: CoveredInvoice[] = []
  let amount = 0
  let account = ''

  if (receivableSettled > 0) {
    const { data, error } = await supabase
      .from('invoices')
      .select('id, invoice_number, external_invoice_number, currency')
      .eq('company_id', companyId)
      .eq('document_type', 'invoice')
      .in('status', [...OWED_INVOICE_STATUSES])
      .eq('remaining_amount', receivableSettled)
      .limit(NAMED_INVOICES)
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Array<{ id: string; currency: string | null } & InvoiceNumbers>) {
      if (!isKronorCurrency(row.currency)) continue
      covered.push({ kind: 'customer', id: row.id, number: invoiceNumberOf(row) ?? '' })
    }
    if (covered.length > 0) {
      amount = receivableSettled
      account = receivableAccount
    }
  }

  if (covered.length === 0 && payableSettled > 0) {
    const { data, error } = await supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, arrival_number, currency')
      .eq('company_id', companyId)
      .in('status', [...MATCHABLE_SUPPLIER_INVOICE_STATUSES])
      .eq('remaining_amount', payableSettled)
      .is('reversed_at', null)
      .limit(NAMED_INVOICES)
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Array<{
      id: string
      supplier_invoice_number: string | null
      arrival_number: number | string | null
      currency: string | null
    }>) {
      if (!isKronorCurrency(row.currency)) continue
      covered.push({
        kind: 'supplier',
        id: row.id,
        number: row.supplier_invoice_number ?? (row.arrival_number != null ? String(row.arrival_number) : ''),
      })
    }
    if (covered.length > 0) {
      amount = payableSettled
      account = payableAccount
    }
  }

  if (covered.length === 0) return null

  const customer = covered[0].kind === 'customer'
  const numbers = covered.map((c) => c.number).filter(Boolean).join(', ')
  const namedSv = numbers ? ` ${numbers}` : ''
  const namedEn = numbers ? ` ${numbers}` : ''
  const several = covered.length > 1
  return {
    code: 'OPEN_INVOICE_COVERS_POSTING',
    message_sv:
      `Verifikationen bokar ${formatCurrency(amount)} mot konto ${account}, precis vad ` +
      (customer
        ? several ? `kundfakturorna${namedSv} var för sig har kvar att betala` : `kundfaktura${namedSv} har kvar att betala`
        : several ? `leverantörsfakturorna${namedSv} var för sig har kvar att betala` : `leverantörsfaktura${namedSv} har kvar att betala`) +
      '. Matcha betalningen mot fakturan i stället: annars står fakturan kvar som obetald i reskontran.',
    message_en:
      `The verifikat books ${formatCurrency(amount)} to account ${account}, exactly what ` +
      (customer
        ? several ? `customer invoices${namedEn} each have left to pay` : `customer invoice${namedEn} has left to pay`
        : several ? `supplier invoices${namedEn} each have left to pay` : `supplier invoice${namedEn} has left to pay`) +
      '. Match the payment to the invoice instead: otherwise the invoice stays open in the ledger of open invoices.',
    details: {
      account_number: account,
      amount,
      invoices: covered.map((c) => ({ kind: c.kind, id: c.id })),
    },
  }
}

/** The open invoices whose underlag backs a typed payment, as its proposal states them. */
export interface PaymentUnderlagOnInvoices {
  kind: 'customer' | 'supplier'
  invoice_ids: string[]
}

/** Where the money of a typed payment moved: cash or bank, or the owner's own funds. */
function moneyMovedOn(account: string, kind: CoveredInvoice['kind']): boolean {
  if (isCashAccount(account)) return true
  return kind === 'supplier' ? OWNER_PRIVATE_FUNDS_ACCOUNTS.includes(account) : account === OWNER_PRIVATE_FUNDS_ACCOUNT
}

/**
 * The invoices that carry the underlag of a typed verifikat about to be
 * proposed: the verifikat is the plain payment of an open invoice (the
 * warning above names it) and the invoice is its underlag (BFL 5 kap 7 §,
 * the rule of payment-underlag.ts and of every missing-underlag surface). The
 * proposal then has no missing underlag to warn about. Null otherwise.
 *
 * Plain means two rows: the debt and where the money moved (moneyMovedOn). A
 * third row books something of its own, and a second row on any other account
 * is no payment (a credit note, a customer loss, a kvittning): each may have a
 * document of its own. When several invoices have the same amount left, each
 * one must hold its underlag, and the warning names at most NAMED_INVOICES:
 * that many may not be all of them. A supplier invoice holds its underlag as a
 * file; a customer invoice that is owed has been issued and is the underlag
 * itself. A failed read keeps the warning.
 */
export async function paymentUnderlagOnInvoices(
  supabase: SupabaseClient,
  companyId: string,
  voucher: { lines: readonly { account_number: string }[]; warnings: readonly VoucherWarning[] },
  log: Logger,
): Promise<PaymentUnderlagOnInvoices | null> {
  const warning = voucher.warnings.find((w) => w.code === 'OPEN_INVOICE_COVERS_POSTING')
  if (!warning || voucher.lines.length !== 2) return null
  const invoices = warning.details.invoices as Array<Pick<CoveredInvoice, 'kind' | 'id'>>
  if (invoices.length >= NAMED_INVOICES) return null
  const { kind } = invoices[0]
  const counter = voucher.lines.find((line) => line.account_number !== warning.details.account_number)
  if (!counter || !moneyMovedOn(counter.account_number, kind)) return null
  const invoiceIds = invoices.map((invoice) => invoice.id)
  if (kind === 'supplier') {
    try {
      if (!(await supplierInvoicesHoldUnderlag(supabase, companyId, invoiceIds))) return null
    } catch (err) {
      log.warn('underlag of the invoice a typed payment settles could not be read (warning kept)', err as Error)
      return null
    }
  }
  return { kind, invoice_ids: invoiceIds }
}

/** The step after such a payment is posted: the link that makes the invoice paid and its underlag the verifikat's. */
export function linkPaymentToInvoiceStep({ kind, invoice_ids: ids }: PaymentUnderlagOnInvoices) {
  return {
    description:
      'After approval, and if this is the payment of that invoice, link the two (journal_entry_id: the id of the posted verifikat): the invoice is then paid, and its document counts as the underlag of the verifikat. Until then the verifikat is listed as missing underlag.' +
      // The payment booked on the invoice is one proposal instead of two.
      (kind === 'supplier'
        ? ' For the next one, gnubok_mark_supplier_invoice_as_paid does both in one proposal, on the invoice itself.'
        : ''),
    tool: kind === 'supplier' ? 'gnubok_link_supplier_invoice_to_voucher' : 'gnubok_link_invoice_to_voucher',
    ...(ids.length === 1 ? { args: { [kind === 'supplier' ? 'supplier_invoice_id' : 'invoice_id']: ids[0] } } : {}),
  }
}
