/**
 * What speaks for a payment having been made already, asked before anyone signs
 * it: a salary's reasons from salary-looks-paid.ts, a supplier invoice's bank
 * rows from supplier-looks-paid.ts, a tax payment's from
 * skattekonto-looks-paid.ts. One question for every door that lists payments to
 * sign, whatever they pay.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { salariesLookingPaid, type SalaryLooksPaid, type SalaryPaidSign, type SalaryPayment } from './salary-looks-paid'
import { skattekontoPaymentsLookingPaid, type SkattekontoPaidSign, type SkattekontoPayment } from './skattekonto-looks-paid'
import { supplierInvoicesLookingPaid, type SupplierPaidSign, type SupplierPayment } from './supplier-looks-paid'

const log = createLogger('looks-paid')

export type PaidSign = SalaryPaidSign | SupplierPaidSign | SkattekontoPaidSign

/** A sign where nothing leads to the bank row (a signing link, a staged proposal): without its id. */
export type ShownPaidSign = SalaryPaidSign | SkattekontoPaidSign | Omit<SupplierPaidSign, 'transaction_id'>

/**
 * The signs by payment id, for the payments that look paid already alone.
 * Never throws: what cannot be read is not said, and the payments are listed
 * and signed all the same.
 */
export async function paymentsLookingPaid(
  supabase: SupabaseClient,
  companyId: string,
  payments: readonly (SalaryPayment & SupplierPayment & SkattekontoPayment)[],
): Promise<ReadonlyMap<string, PaidSign[]>> {
  const [salaries, invoices, taxes] = await Promise.all([
    salariesLookingPaid(supabase, companyId, payments).catch((err: unknown) => {
      log.warn('salaries that look paid not read: none is named', { companyId, reason: (err as { message?: string })?.message })
      return new Map<string, SalaryLooksPaid>()
    }),
    supplierInvoicesLookingPaid(supabase, companyId, payments),
    skattekontoPaymentsLookingPaid(supabase, companyId, payments),
  ])
  const signs = new Map<string, PaidSign[]>()
  for (const payment of payments) {
    const said = salaries.get(payment.id)?.signs ?? invoices.get(payment.supplier_invoice_id ?? '') ?? taxes.get(payment.id)
    if (said) signs.set(payment.id, said)
  }
  return signs
}
