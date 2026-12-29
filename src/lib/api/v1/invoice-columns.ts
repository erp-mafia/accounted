/**
 * Shared v1 invoice response projections.
 *
 * The create (POST), detail (GET), and draft-update (PATCH) endpoints all
 * return the same invoice shape; keeping the column lists in one module
 * prevents response-shape drift between them (a PATCH caller must see the
 * same fields a GET caller does). Explicit projection: excludes user_id,
 * company_id (internal scoping) and the encrypted personnummer blob
 * (deduction_personnummer_last4 is the display-safe representation).
 * Schema migrations adding columns must update these lists before the
 * field becomes visible on the public API.
 */
import { z } from 'zod'

// external_invoice_number + is_self_billed: a received self-billed sale has
// no invoice_number of ours; the customer's number is how it is found
// (crm#1367).
export const INVOICE_FULL_COLUMNS =
  'id, invoice_number, external_invoice_number, is_self_billed, customer_id, invoice_date, due_date, delivery_date, status, currency, exchange_rate, exchange_rate_date, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, ore_rounding, credited_ore_rounding, vat_treatment, vat_rate, moms_ruta, vat_treatment_override, delivery_country, vat_registration_id, seller_vat_number, your_reference, our_reference, invoice_marking, notes, payment_link_url, stripe_payment_link_id, payment_link_auto, payment_cash_account_id, payment_details, qr_mode, reverse_charge_text, credited_invoice_id, document_type, converted_from_id, valid_until, quote_status, quote_decided_at, paid_at, paid_amount, remaining_amount, default_dimensions, deduction_total, deduction_personnummer_last4, created_at, updated_at'

/**
 * Projection for the v1 PDF download route. Narrower than INVOICE_FULL_COLUMNS
 * (no Stripe/dimension internals), but it MUST contain every column the
 * render path reads to compute the customer-facing amount: getAmountToPay
 * derives "Att betala" from total, ore_rounding, credited_ore_rounding,
 * deduction_total and credited_invoice_id, and the same figure is locked into the Swish QR
 * (editmask 0). A column missing here silently zeroes that part of the
 * calculation for this surface only: the v1 PDF then disagrees with the
 * dashboard PDF and the sent email for the same invoice, which is exactly
 * the byte-equivalence this endpoint promises. delivery_date is statutory
 * content on top of that: ML 17 kap 24 § requires leveransdatum on the
 * invoice when it differs from the invoice date, and the template renders it
 * exactly then. Pinned by __tests__/invoice-columns.test.ts.
 */
export const INVOICE_PDF_COLUMNS =
  'id, invoice_number, customer_id, invoice_date, due_date, delivery_date, status, document_type, ' +
  'currency, subtotal, vat_amount, total, ore_rounding, credited_ore_rounding, vat_treatment, vat_rate, moms_ruta, ' +
  // The seller's number an invoice under a registration abroad prints.
  'vat_registration_id, seller_vat_number, ' +
  'reverse_charge_text, your_reference, our_reference, invoice_marking, notes, credited_invoice_id, ' +
  'paid_amount, remaining_amount, deduction_total, deduction_personnummer_last4, ' +
  // The frozen payee: an issued invoice that chose a bank account must print
  // that account, not today's company default.
  'payment_cash_account_id, payment_details, ' +
  // The one payment QR (lib/invoices/payment-qr.ts): the invoice's own QR
  // choice and the link the payment-link row and QR print, so this download
  // shows the same code as the dashboard one.
  'qr_mode, payment_link_url'

// article_number: the frozen copy the PDF and the e-invoice print (crm#1084);
// amount_only: the row prints its description and amount only. v1 send
// renders from this list.
export const INVOICE_ITEM_FULL_COLUMNS =
  'id, sort_order, line_type, description, quantity, unit, unit_price, discount_percent, amount_only, line_total, vat_rate, vat_amount, article_id, article_number, revenue_account, vat_account, deduction_type, deduction_amount, labor_hours, work_type, housing_designation, apartment_number, brf_org_number, accrual_period_start, accrual_period_end, accrual_balance_account, dimensions, sales_order_item_id, created_at'

/**
 * The buyers who share an invoice's skattereduktion, as the API returns them
 * (apiDeductionBuyers). Not a column of the lists above: the stored one holds
 * sealed numbers.
 */
export const DeductionBuyersResponse = z
  .array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      personnummer_last4: z.string(),
      share_percent: z.number().nullable().describe('Null: the buyers share equally.'),
      amount: z.number().nullable().describe('The part of deduction_total Skatteverket is asked for on this buyer, whole kronor.'),
    }),
  )
  .describe('The buyers who share the skattereduktion, two or more. Absent when the invoice has one buyer.')

/** The row INVOICE_ITEM_FULL_COLUMNS reads, as GET /invoices/{id}?expand=items documents it. */
export const InvoiceItemSchema = z.object({
  id: z.string().uuid().describe('The line_id of POST /invoices/{id}/credit.'),
  sort_order: z.number().int().nullable(),
  line_type: z.string().describe('product, or text for a row that is only a text and has no amount.'),
  description: z.string(),
  quantity: z.number().nullable(),
  unit: z.string().nullable(),
  unit_price: z.number().nullable().describe('Price per unit without VAT, before the discount.'),
  discount_percent: z.number().describe('0 when the row has no discount.'),
  amount_only: z.boolean().describe('true: the invoice prints only the description and the amount of the row.'),
  line_total: z
    .number()
    .nullable()
    .describe('The amount of the row without VAT, after the discount, in the currency of the invoice.'),
  vat_rate: z.number().describe('Percent: 25 is 25 %. Rows of supplier invoices have it as a fraction.'),
  vat_amount: z.number().describe('VAT of the row, in the currency of the invoice.'),
  article_id: z.string().uuid().nullable(),
  article_number: z.string().nullable().describe('As it was when the row was made: a later change of the article does not move it.'),
  revenue_account: z
    .string()
    .nullable()
    .describe('BAS account set for the row. Null: the account follows from the VAT treatment of the invoice.'),
  vat_account: z
    .string()
    .nullable()
    .describe('Account the VAT is booked on when the invoice is made under a VAT registration in another country, else null.'),
  deduction_type: z.string().nullable().describe('Skattereduktion on the row: rot, rut or gron_teknik.'),
  deduction_amount: z.number().describe('The skattereduktion: what Skatteverket pays instead of the customer. 0 when there is none.'),
  labor_hours: z.number().nullable().describe('Hours worked, for the skattereduktion.'),
  work_type: z.string().nullable().describe('Type of work, for the skattereduktion.'),
  housing_designation: z.string().nullable().describe('Fastighetsbeteckning, for the skattereduktion.'),
  apartment_number: z.string().nullable().describe('For the skattereduktion in a bostadsrätt, with brf_org_number.'),
  brf_org_number: z.string().nullable(),
  accrual_period_start: z
    .string()
    .nullable()
    .describe(
      'First day (YYYY-MM-DD) of the period the revenue is spread over under faktureringsmetoden, as set on the row. Null when it is booked at once. It is the setting, not proof that the months are planned.',
    ),
  accrual_period_end: z.string().nullable().describe('Last day of that period.'),
  accrual_balance_account: z
    .string()
    .nullable()
    .describe('29xx or 17xx account the revenue of such a row stands on until each month is booked.'),
  dimensions: z
    .record(z.string(), z.string())
    .describe('Dimension number to code: 1 is cost centre, 6 is project. Empty when the row has no tag of its own.'),
  sales_order_item_id: z.string().uuid().nullable().describe('The sales order row it was invoiced from.'),
  created_at: z.string(),
})
