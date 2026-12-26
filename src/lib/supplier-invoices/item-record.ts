/**
 * A supplier invoice's row, defined once for the v1 doors that answer rows:
 * GET /supplier-invoices/{id}?expand=items, the create answer and the
 * mark-paid dry run.
 *
 * Each kept its own copy of the column list, and none of the copies had the
 * periodisering fields, so a caller could write them and never read them
 * back. expand-answers-documented.test.ts holds the select to the schema's
 * fields.
 */
import { z } from 'zod'

export const SupplierInvoiceItemRecordSchema = z.object({
  id: z.string().uuid().describe('The itemId of PATCH /supplier-invoices/{id}/items/{itemId}.'),
  sort_order: z.number().int(),
  description: z.string(),
  quantity: z.number(),
  unit: z.string(),
  unit_price: z.number().describe('Price per unit without VAT.'),
  line_total: z
    .number()
    .describe('The amount of the row without VAT, in the currency of the invoice: what `amount` is when you create one.'),
  account_number: z.string().describe('BAS account the row is booked on, e.g. 5410. PATCH /supplier-invoices/{id}/items/{itemId} changes it.'),
  vat_code: z.string().nullable().describe('As it was sent when the invoice was created.'),
  vat_rate: z.number().describe('A fraction: 0.25 is 25 %. Rows of customer invoices have it in percent.'),
  vat_amount: z.number().describe('VAT of the row, in the currency of the invoice.'),
  reverse_charge_rate: z
    .number()
    .nullable()
    .describe(
      'The rate of the VAT you account for yourself, as a fraction. Null on an invoice with reverse_charge means 0.25; on any other there is no such VAT.',
    ),
  reverse_charge_deduction_share: z
    .number()
    .nullable()
    .describe('How much of the VAT you account for yourself is deducted, as a share from 0 to below 1. Null means all of it.'),
  vat_account: z
    .string()
    .nullable()
    .describe('Account the deducted VAT is booked on when the invoice has a vat_registration_id (a VAT registration in another country), else null.'),
  self_assessed_vat_account: z
    .string()
    .nullable()
    .describe('Account the VAT you account for yourself is booked on when the invoice has a vat_registration_id, else null.'),
  apply_slp: z.boolean().describe('true: särskild löneskatt is booked on the row, a pension cost.'),
  dimensions: z
    .record(z.string(), z.string())
    .describe('Dimension number to code: 1 is cost centre, 6 is project. Empty when the row has no tag of its own.'),
  accrual_period_start: z
    .string()
    .nullable()
    .describe(
      'First day (YYYY-MM-DD) of the period the cost is spread over under faktureringsmetoden, as set when the invoice was created. Null when it is booked at once. It is the setting, not proof that the months are planned: a create that could not plan them answers with the warning ACCRUAL_SCHEDULE_FAILED.',
    ),
  accrual_period_end: z.string().nullable().describe('Last day of that period.'),
  accrual_balance_account: z
    .string()
    .nullable()
    .describe('17xx or 29xx account the cost of such a row stands on until each month is booked on account_number.'),
})

/**
 * A literal, not built from the schema's keys, so supabase-js still types the
 * rows and the phantom-column guard still reads it.
 */
export const SUPPLIER_INVOICE_ITEM_RECORD_COLUMNS =
  'id, sort_order, description, quantity, unit, unit_price, line_total, account_number, vat_code, vat_rate, vat_amount, reverse_charge_rate, reverse_charge_deduction_share, vat_account, self_assessed_vat_account, apply_slp, dimensions, accrual_period_start, accrual_period_end, accrual_balance_account'
