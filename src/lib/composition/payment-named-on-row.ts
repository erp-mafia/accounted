/**
 * The question a match of a bank row asks the payments block (contract:
 * lib/transactions/payment-named-on-row.ts). Written out by hand and imported
 * statically by the batch match alone: no lazy registration, no lib/init, no
 * event bus.
 */
import { checkPaymentRowNames } from '@/lib/payments/orders/row-names-payment'
import type { CheckPaymentRowNames } from '@/lib/transactions/payment-named-on-row'

export const CHECK_PAYMENT_ROW_NAMES: CheckPaymentRowNames = checkPaymentRowNames
