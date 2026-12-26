import type { Customer, SalesOrder } from '@/types'
import {
  answeredGoodsDestination,
  carriedInvoiceVat,
  carriesOwnVat,
  statedInvoiceVat,
  type CarriedInvoiceVat,
  type GoodsDestinationChoice,
} from '@/lib/invoices/copy-invoice'
import { NO_VAT_STATEMENT, type InvoiceVatOverride } from '@/lib/invoices/invoice-vat-override'
import { fail, type ServiceResult } from './result'

/**
 * What a kundorder states about its own VAT (#2906): the statement of the
 * offert or proforma it was made of, so goods sold abroad are still goods on
 * the invoices the order produces. Read by the save, the invoice, the order
 * confirmation and the form. No server imports: the form imports this.
 */

/**
 * What the order records. Never a VAT registration in another country: an
 * offert made under one becomes an invoice directly (convert-to-sales-order).
 */
export type SalesOrderVatStatement = Omit<InvoiceVatOverride, 'vat_registration_id'>

/** The statement as the order records it. */
export function salesOrderVatStatement(statement: InvoiceVatOverride): SalesOrderVatStatement {
  return { vat_treatment: statement.vat_treatment, delivery_country: statement.delivery_country }
}

/** The card decides. Recorded on the order as such: a null column is an order saved before the column existed. */
export const CUSTOMER_DECIDES_VAT: InvoiceVatOverride = NO_VAT_STATEMENT

export type SalesOrderVat =
  | CarriedInvoiceVat
  /** Omvänd betalningsskyldighet for construction, which says what this one buyer does: no other customer gets it. */
  | { kind: 'customer_bound' }

type SalesOrderVatFacts = Pick<SalesOrder, 'customer_id' | 'vat_statement' | 'source_vat'>

/**
 * Whose statement the order has. An order made before the statement was
 * recorded has its document's, which is still there to read.
 */
function recordedVat(order: SalesOrderVatFacts): { customer_id: string; vat_statement: InvoiceVatOverride | null } {
  if (!order.vat_statement && order.source_vat) {
    return { customer_id: order.source_vat.customer_id, vat_statement: statedInvoiceVat(order.source_vat) }
  }
  const recorded = order.vat_statement ?? CUSTOMER_DECIDES_VAT
  return {
    customer_id: order.customer_id ?? '',
    vat_statement: statedInvoiceVat({
      vat_treatment_override: recorded.vat_treatment,
      delivery_country: recorded.delivery_country,
    }),
  }
}

/**
 * Whether the order is for goods sold abroad, by its own statement or its
 * document's, so the form asks where they go. An order answered with "the
 * card decides" still is: that answer was for one customer and can be changed.
 */
export function sellsGoodsAbroad(order: SalesOrderVatFacts): boolean {
  return Boolean(recordedVat(order).vat_statement?.delivery_country || order.source_vat?.delivery_country)
}

/**
 * The VAT the order has for a customer: carriedInvoiceVat, the rule a copied
 * invoice follows, plus the statements the invoice editor keeps elsewhere.
 */
export function salesOrderVat(
  order: SalesOrderVatFacts,
  customerId: string,
  choice: GoodsDestinationChoice | null = null,
): SalesOrderVat {
  const recorded = recordedVat(order)
  const stated = recorded.vat_statement
  const otherCustomer = customerId !== recorded.customer_id
  const ownedElsewhere = stated !== null && !carriesOwnVat(stated)
  if (ownedElsewhere && otherCustomer) {
    // An order moved to another buyer before the statement was recorded left
    // it behind then: its lines were checked against that buyer's card.
    return order.customer_id === recorded.customer_id ? { kind: 'customer_bound' } : { kind: 'customer' }
  }
  if (choice?.customer_id === customerId) return answeredGoodsDestination(choice)
  if (ownedElsewhere) return { kind: 'stated', pair: stated }
  if (otherCustomer && sellsGoodsAbroad(order)) return { kind: 'choose' }
  return carriedInvoiceVat(recorded, customerId, null)
}

/** salesOrderVat for a write or a document: the pair to apply, or why the person has to answer first. */
export function requireSalesOrderVat(
  order: SalesOrderVatFacts,
  customer: Pick<Customer, 'id'>,
  choice: GoodsDestinationChoice | null = null,
): ServiceResult<{ statement: InvoiceVatOverride }> {
  const vat = salesOrderVat(order, customer.id, choice)
  if (vat.kind === 'choose') return fail('SALES_ORDER_GOODS_DESTINATION_REQUIRED', { customer_id: customer.id })
  if (vat.kind === 'customer_bound') return fail('SALES_ORDER_VAT_BOUND_TO_CUSTOMER', { customer_id: customer.id })
  return { ok: true, statement: vat.kind === 'stated' ? vat.pair : CUSTOMER_DECIDES_VAT }
}
