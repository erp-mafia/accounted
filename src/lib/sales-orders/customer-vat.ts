import type { Customer, SalesOrder } from '@/types'
import { fail, type ServiceFailure } from './result'

/**
 * The refusal when the customer's VAT facts (type, VAT-number validation) no
 * longer match what the order lines were validated under, or null. Invoicing
 * the order and confirming it to the customer both ask: a frozen 25 % line
 * can pass the permitted-set gate for a since-validated EU business and would
 * otherwise reach the document silently. Re-saving the order re-validates.
 */
export function customerVatChanged(
  order: Pick<SalesOrder, 'customer_type_snapshot' | 'customer_vat_validated_snapshot'>,
  customer: Pick<Customer, 'customer_type' | 'vat_number_validated'>,
): ServiceFailure | null {
  if (!order.customer_type_snapshot) return null
  const snapshot = {
    customer_type: order.customer_type_snapshot,
    vat_number_validated: order.customer_vat_validated_snapshot ?? false,
  }
  const current = {
    customer_type: customer.customer_type,
    vat_number_validated: customer.vat_number_validated ?? false,
  }
  if (
    snapshot.customer_type === current.customer_type &&
    snapshot.vat_number_validated === current.vat_number_validated
  ) {
    return null
  }
  return fail('SALES_ORDER_CUSTOMER_VAT_CHANGED', { snapshot, current })
}
