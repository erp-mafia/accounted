/**
 * The attest gate the payment paths consult (contract:
 * lib/payments/attest-gate.ts). Written out by hand and imported statically
 * by lib/payments/batch-service.ts, lib/payments/orders/prepare.ts,
 * lib/payments/orders/prepare-manual.ts, lib/expenses/bank-payment.ts and
 * lib/salary/expense-claim-lines.ts: no lazy registration, no lib/init, no
 * event bus.
 *
 * blockedInvoiceIds wraps the function both paths called before the gate
 * existed, unchanged, with the same arguments: one read, the same answer, and
 * the same throw on a failed read. attestsSupplierInvoices is supplier
 * invoices' one attest rule (companyAttestsSupplierInvoices) over the
 * company's accounting method and attest policy (crm#1141). The utlägg pair
 * reads the same policy where it attests expense claims too
 * (lib/supplier-invoices/expense-claim-attest.ts).
 */
import type { PaymentAttestGate } from '@/lib/payments/attest-gate'
import { loadAttestBlockedInvoiceIds, loadCompanyAttestsSupplierInvoices } from '@/lib/supplier-invoices/attest-policy-read'
import {
  loadAttestBlockedExpenseClaimIds,
  loadCompanyAttestsExpenseClaims,
  loadExpenseClaimSwitchOn,
} from '@/lib/supplier-invoices/expense-claim-attest'

export const PAYMENT_ATTEST_GATE: PaymentAttestGate = Object.freeze<PaymentAttestGate>({
  id: 'supplier-invoice-attest-policy',
  module: 'supplier-invoices',
  blockedInvoiceIds: (supabase, companyId, invoiceIds) => loadAttestBlockedInvoiceIds(supabase, companyId, invoiceIds),
  attestsSupplierInvoices: (supabase, companyId) => loadCompanyAttestsSupplierInvoices(supabase, companyId),
  attestsExpenseClaims: (supabase, companyId) => loadCompanyAttestsExpenseClaims(supabase, companyId),
  blockedExpenseClaimIds: (supabase, companyId, claimIds) => loadAttestBlockedExpenseClaimIds(supabase, companyId, claimIds),
  expenseClaimLinksByServer: (supabase, companyId) => loadExpenseClaimSwitchOn(supabase, companyId),
})
