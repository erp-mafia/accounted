import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { buyerFormRows, type BuyerFormRow } from '@/lib/invoices/deduction-buyers-form'
import { NO_VAT_STATEMENT, type InvoiceVatOverride } from '@/lib/invoices/invoice-vat-override'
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
  invoice_design_id: string | null
  /**
   * What the source states about its own VAT (statedInvoiceVat): the copy
   * starts from the same statement, and it is validated again against the
   * customer as it is now when it is saved.
   */
  vat_statement: InvoiceVatOverride | null
  /**
   * The buyers who shared the source's skattereduktion, by name and share and
   * without their numbers, so the copy asks for those instead of quietly
   * putting the whole deduction on the customer.
   */
  deduction_buyers: BuyerFormRow[]
  items: InvoiceCopyItem[]
}

/**
 * What an invoice says about its own VAT beyond its customer's card (#2906),
 * as the editor carries it: onto a copy, and through an edit of a draft that
 * has it. Null: the customer decides. Export and reverse_charge without a
 * country are the services treatments, accepted only where the customer
 * already gets them, so they say nothing the card does not.
 */
export function statedInvoiceVat(
  invoice: Pick<Invoice, 'vat_treatment_override' | 'delivery_country' | 'vat_registration_id'>,
): InvoiceVatOverride | null {
  const treatment = invoice.vat_treatment_override ?? null
  const country = invoice.delivery_country ?? null
  const registrationId = invoice.vat_registration_id ?? null
  if (!registrationId && !country && (!treatment || treatment === 'export' || treatment === 'reverse_charge')) return null
  return { vat_treatment: treatment, delivery_country: country, vat_registration_id: registrationId }
}

/**
 * A statement the editor carries itself; byggtjänst is its checkbox's,
 * outside_scope a räntefaktura's own, and one made under a VAT registration
 * in another country the registration field's (./editor/registration-choice).
 */
export function carriesOwnVat(stated: InvoiceVatOverride | null | undefined): stated is InvoiceVatOverride {
  return (
    !!stated
    && !stated.vat_registration_id
    && stated.vat_treatment !== 'reverse_charge_domestic'
    && stated.vat_treatment !== 'outside_scope'
  )
}

/** Where the goods go for one customer, as the person answered it. Null: the customer's card decides. */
export interface GoodsDestinationChoice {
  customer_id: string
  delivery_country: string | null
}

export type CarriedInvoiceVat =
  /** The customer's card decides, as on a new invoice. */
  | { kind: 'customer' }
  /** The invoice states this pair. */
  | { kind: 'stated'; pair: InvoiceVatOverride }
  /** The source sold goods abroad to another customer: the person says where these go. */
  | { kind: 'choose' }

/** The answer as a statement: the country alone, so the treatment follows from it (resolveInvoiceVatRules). */
export function answeredGoodsDestination(choice: GoodsDestinationChoice): CarriedInvoiceVat {
  return choice.delivery_country
    ? { kind: 'stated', pair: { ...NO_VAT_STATEMENT, delivery_country: choice.delivery_country } }
    : { kind: 'customer' }
}

/**
 * The VAT statement an invoice carries for the customer it is now for.
 *
 * The same customer keeps the statement. For another one a goods delivery is
 * asked about, never assumed: where the goods are transported decides between
 * export, an intra-EU supply and Swedish VAT (ML 10 kap.), and the new
 * customer's card cannot say it. A statement without a country (Swedish VAT)
 * was about the old customer and is dropped.
 */
export function carriedInvoiceVat(
  source: { customer_id: string; vat_statement: InvoiceVatOverride | null },
  customerId: string,
  choice: GoodsDestinationChoice | null,
): CarriedInvoiceVat {
  const stated = source.vat_statement
  if (!carriesOwnVat(stated)) return { kind: 'customer' }
  if (stated.delivery_country && choice?.customer_id === customerId) {
    return answeredGoodsDestination(choice)
  }
  if (customerId === source.customer_id) return { kind: 'stated', pair: stated }
  return stated.delivery_country ? { kind: 'choose' } : { kind: 'customer' }
}

/**
 * A räntefaktura is never copied: its lines charge interest that was charged
 * once already. The same holds for an invoice that states outside_scope
 * itself, which today only dröjsmålsränta can.
 */
export function canCopyInvoice(
  invoice: Pick<Invoice, 'status' | 'document_type' | 'credited_invoice_id' | 'is_self_billed' | 'total' | 'is_late_interest_invoice' | 'vat_treatment_override'>,
): boolean {
  return (
    invoice.document_type === 'invoice' &&
    !isCreditNoteDocument(invoice) &&
    !invoice.is_self_billed &&
    invoice.is_late_interest_invoice !== true &&
    invoice.vat_treatment_override !== 'outside_scope' &&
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
    invoice_design_id: source.invoice_design_id ?? null,
    vat_statement: statedInvoiceVat(source),
    deduction_buyers: buyerFormRows(source.deduction_buyers, { copy: true }),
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
