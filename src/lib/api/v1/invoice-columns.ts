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
  'id, invoice_number, external_invoice_number, is_self_billed, customer_id, invoice_date, due_date, delivery_date, status, currency, exchange_rate, exchange_rate_date, subtotal, subtotal_sek, vat_amount, vat_amount_sek, total, total_sek, ore_rounding, credited_ore_rounding, vat_treatment, vat_rate, moms_ruta, vat_treatment_override, delivery_country, vat_registration_id, seller_vat_number, your_reference, our_reference, invoice_marking, notes, payment_link_url, stripe_payment_link_id, payment_link_auto, payment_cash_account_id, payment_details, qr_mode, invoice_design_id, reverse_charge_text, credited_invoice_id, document_type, converted_from_id, valid_until, quote_status, quote_decided_at, paid_at, paid_amount, remaining_amount, default_dimensions, deduction_total, deduction_personnummer_last4, created_at, updated_at'

// article_number: the frozen copy the PDF and the e-invoice print (crm#1084);
// amount_only: the row prints its description and amount only. v1 send
// renders from this list.
export const INVOICE_ITEM_FULL_COLUMNS =
  'id, sort_order, line_type, description, quantity, unit, unit_price, discount_percent, amount_only, line_total, vat_rate, vat_amount, article_id, article_number, revenue_account, vat_account, deduction_type, deduction_amount, labor_hours, work_type, housing_designation, apartment_number, brf_org_number, accrual_period_start, accrual_period_end, accrual_balance_account, dimensions, sales_order_item_id, created_at'

/**
 * The row INVOICE_FULL_COLUMNS reads, with the amount to pay computed from it,
 * as POST /invoices, GET /invoices/{id} and PATCH /invoices/{id} document it.
 * The spec publishes `additionalProperties: false`, so a column that is
 * answered and not documented reads as a field the API does not have, and a
 * strict generated client refuses the answer. Held against the column list in
 * __tests__/invoice-answers-documented.test.ts, and against the table in
 * __tests__/expand-row-types.pg.test.ts.
 */
export const InvoiceRowShape = {
  id: z.string().uuid(),
  invoice_number: z.string().nullable(),
  // Self-billed sales: the customer's number; invoice_number stays null.
  external_invoice_number: z.string().nullable().optional(),
  is_self_billed: z.boolean().optional(),
  customer_id: z.string().uuid(),
  invoice_date: z.string(),
  due_date: z.string(),
  delivery_date: z.string().nullable().describe('The day of the supply, when the invoice states one.'),
  status: z.string(),
  currency: z.string(),
  exchange_rate: z
    .number()
    .nullable()
    .describe('SEK per unit of currency. Null on an invoice in SEK, and while the rate could not be read.'),
  exchange_rate_date: z.string().nullable().describe('The day the rate is from.'),
  subtotal: z.number().nullable().describe('Without VAT, in the currency of the invoice.'),
  subtotal_sek: z.number().nullable().describe('In kronor. Null while the exchange rate is not known, and on a delivery note.'),
  vat_amount: z.number().nullable().describe('In the currency of the invoice.'),
  vat_amount_sek: z.number().nullable().describe('In kronor, null as subtotal_sek is.'),
  total: z.number(),
  total_sek: z.number().nullable().describe('In kronor, null as subtotal_sek is.'),
  // The invoice's own "Att betala" (crm#1487): total after öresavrundning and
  // any ROT/RUT deduction, as its PDF prints it. Negative on a credit note.
  amount_to_pay: z.number(),
  // The öresavrundning row the PDF prints, 0 when none (SEK only).
  ore_rounding_amount: z.number(),
  // The invoice's rounding choice. Frozen when it is issued; null only on a
  // draft (it follows the company setting until issued).
  ore_rounding: z.boolean().nullable().optional(),
  // On the partial credit note that credits the last of its invoice, and on
  // the credit note of a whole paid one (0 when the payment left none): the
  // öresavrundning of the invoice it takes back. Null on any other document.
  credited_ore_rounding: z.number().nullable().optional(),
  vat_treatment: z
    .string()
    .nullable()
    .describe('The VAT treatment of the invoice as decided, e.g. standard_25, reverse_charge or export.'),
  vat_rate: z.number().nullable().describe('Percent. Null when the rows have different rates: each row has its own.'),
  moms_ruta: z.string().nullable().describe('The box of the momsdeklaration the sale is reported in.'),
  vat_treatment_override: z
    .string()
    .nullable()
    .describe('The treatment the invoice itself states: the vat_treatment of the request. Null when the customer decides.'),
  delivery_country: z.string().nullable().describe('ISO code of the country the goods are transported to, when the invoice states it.'),
  // Made under a VAT registration in another country: which one, and the
  // number the invoice prints. Null under the Swedish number.
  vat_registration_id: z.string().uuid().nullable().optional(),
  seller_vat_number: z.string().nullable().optional(),
  your_reference: z.string().nullable().describe('Er referens.'),
  our_reference: z.string().nullable().describe('Vår referens.'),
  invoice_marking: z
    .string()
    .nullable()
    .describe('Märkning: the marking the buyer wants on the invoice, e.g. an order or project number.'),
  notes: z.string().nullable(),
  payment_link_url: z.string().nullable().describe('The online payment link the invoice prints.'),
  stripe_payment_link_id: z.string().nullable().describe('Set when Accounted made the link at Stripe.'),
  payment_link_auto: z.boolean().describe('false: no payment link is made for this invoice when it is sent.'),
  payment_cash_account_id: z
    .string()
    .uuid()
    .nullable()
    .describe('The bank account chosen for the payment. Null: the company default for the currency.'),
  payment_details: z
    .record(z.string(), z.string().nullable())
    .nullable()
    .describe(
      'The payee as the invoice prints it: bank_name, clearing_number, account_number, bankgiro, plusgiro, swish, iban, bic, bank_code and foreign_account_number. Null: the company default is printed.',
    ),
  qr_mode: z.string().nullable().describe('The payment QR code chosen for this invoice. Null: the company default.'),
  invoice_design_id: z.string().uuid().nullable().describe('The design it prints in. Null: the standard one.'),
  reverse_charge_text: z.string().nullable().describe('The notice the invoice prints when it carries no Swedish VAT.'),
  credited_invoice_id: z.string().uuid().nullable().describe('On a credit note: the invoice it credits.'),
  document_type: z.string(),
  converted_from_id: z.string().uuid().nullable().describe('The document it was made from, e.g. a quote.'),
  // Quotes only (null otherwise). quote_status is the EFFECTIVE decision:
  // open | accepted | declined | expired, where expired is derived from
  // valid_until and never stored. A fresh quote is numbered OF-nnn and open.
  valid_until: z.string().nullable().optional(),
  quote_status: z.string().nullable().optional(),
  quote_decided_at: z.string().nullable().optional(),
  paid_at: z.string().nullable(),
  paid_amount: z.number().nullable().describe('What is paid so far, in the currency of the invoice.'),
  remaining_amount: z.number(),
  default_dimensions: z
    .record(z.string(), z.string())
    .describe('Dimension number to code: 1 is cost centre, 6 is project. Empty when the invoice has no tag.'),
  deduction_total: z.number().describe('The skattereduktion (ROT, RUT or grön teknik) of the whole invoice. 0 when there is none.'),
  deduction_personnummer_last4: z
    .string()
    .nullable()
    .describe('The last four digits of the personnummer the skattereduktion is asked for. The full number is never answered.'),
  created_at: z.string(),
  updated_at: z.string(),
}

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
