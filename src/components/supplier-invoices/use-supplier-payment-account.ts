'use client'

import { usePaymentBankLedger } from '@/lib/reference-data/hooks'
import { isSupplierPaymentAccount } from '@/lib/invoices/supplier-payment-account'

/**
 * The account a supplier payment is booked from until the person picks
 * another: the one the company paid from last time, else the primary bank
 * account. A remembered resultatkonto is no payment account: the primary
 * instead. The payment dialog starts on it, and the Inkorg names it on the
 * button that opens that dialog.
 */
export function useSupplierPaymentAccount(remembered: string | null | undefined): { remembered: string | null; ledger: string; account: string } {
  const ledger = usePaymentBankLedger()
  const usable = remembered && isSupplierPaymentAccount(remembered) ? remembered : null
  return { remembered: usable, ledger, account: usable ?? ledger }
}
