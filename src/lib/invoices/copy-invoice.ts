import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type {
  Currency,
  DeductionType,
  Invoice,
  InvoiceDocumentType,
  InvoiceItem,
  InvoiceStatus,
} from '@/types'

const COPYABLE_STATUSES: ReadonlySet<InvoiceStatus> = new Set([
  'sent',
  'paid',
  'partially_paid',
  'overdue',
  'credited',
])

/** Each row comes with its article's state (`article:articles(active)`). */
export type InvoiceCopySource = Invoice & {
  items: Array<InvoiceItem & { article?: { active: boolean } | null }>
}

export interface InvoiceCopyItem {
  line_type: 'product' | 'text'
  description: string
  quantity: number
  unit: string
  unit_price: number
  discount_percent: number
  amount_only: boolean
  vat_rate: number
  article_id: string | null
  revenue_account: string | null
  deduction_type: DeductionType | null
  labor_hours: number | null
  work_type: string | null
  housing_designation: null
  apartment_number: null
  brf_org_number: null
  accrual_period_start: null
  accrual_period_end: null
  accrual_balance_account: null
  dimensions: Record<string, string> | null
}

export interface InvoiceCopyInitial {
  source_invoice_number: string
  customer_id: string
  currency: Currency
  document_type: InvoiceDocumentType
  our_reference: string
  notes: string
  default_dimensions: Record<string, string>
  /** The bank account the source asked to be paid to; reusable commercial content. */
  payment_cash_account_id: string | null
  /**
   * The source stated omvänd betalningsskyldighet for construction services
   * (crm#1007): the editor's checkbox starts ticked, and the copy is validated
   * again against the customer as it is now when it is saved.
   */
  domestic_reverse_charge: boolean
  items: InvoiceCopyItem[]
}

/**
 * A räntefaktura is never copied: its lines charge interest that was charged
 * once already, and a copy would lose the treatment that keeps them out of
 * the sales accounts.
 */
export function canCopyInvoice(
  invoice: Pick<Invoice, 'status' | 'document_type' | 'credited_invoice_id' | 'is_self_billed' | 'total' | 'is_late_interest_invoice'>,
): boolean {
  return (
    invoice.document_type === 'invoice' &&
    !isCreditNoteDocument(invoice) &&
    !invoice.is_self_billed &&
    invoice.is_late_interest_invoice !== true &&
    COPYABLE_STATUSES.has(invoice.status)
  )
}

/**
 * Builds a safe starting point for a new invoice draft.
 *
 * The copied data is limited to reusable commercial content. Identity,
 * lifecycle, payment, bookkeeping, date, accrual, and recipient-specific
 * ROT/RUT fields are deliberately absent or cleared.
 *
 * Öresavrundning is not copied: an issued invoice holds the company setting
 * of the day it was issued (invoices_freeze_ore_rounding), and a copy is a
 * new invoice, so the editor starts it from the company setting of today.
 */
export function buildInvoiceCopyInitial(source: InvoiceCopySource): InvoiceCopyInitial {
  return {
    source_invoice_number: source.invoice_number ?? '',
    customer_id: source.customer_id,
    currency: source.currency,
    document_type: 'invoice',
    our_reference: source.our_reference ?? '',
    notes: source.notes ?? '',
    default_dimensions: source.default_dimensions ?? {},
    payment_cash_account_id: source.payment_cash_account_id ?? null,
    domestic_reverse_charge: source.vat_treatment_override === 'reverse_charge_domestic',
    items: [...source.items]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((item) => ({
        line_type: item.line_type ?? 'product',
        description: item.description,
        quantity: item.quantity,
        unit: item.unit,
        unit_price: item.unit_price,
        // Agreed price reduction is reusable commercial content, like the price.
        discount_percent: item.discount_percent ?? 0,
        // How the row prints (description and amount only) is part of it too.
        amount_only: item.amount_only === true,
        vat_rate: item.vat_rate ?? 25,
        // The copied line keeps the frozen description and price, and its
        // article, so the article number prints and sales are followed up per
        // article. An archived article is no longer sold: the line stands
        // without it.
        article_id: item.article?.active ? (item.article_id ?? null) : null,
        revenue_account: item.revenue_account ?? null,
        deduction_type: item.deduction_type ?? null,
        labor_hours: item.labor_hours ?? null,
        work_type: item.work_type ?? null,
        housing_designation: null,
        apartment_number: null,
        brf_org_number: null,
        // Accrual dates belong to the original accounting period.
        accrual_period_start: null,
        accrual_period_end: null,
        accrual_balance_account: null,
        dimensions: item.dimensions && Object.keys(item.dimensions).length > 0
          ? item.dimensions
          : null,
      })),
  }
}
