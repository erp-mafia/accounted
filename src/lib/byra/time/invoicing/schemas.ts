/**
 * The input contract of the byrå's time invoicing: the firm's own company and
 * price, a client's agreement, and which clients to make invoice drafts for.
 * Shared by the dashboard's routes, the v1 API and MCP.
 */
import { z } from 'zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { atMostTwoDecimals } from '@/lib/money'
import { AGREEMENT_MODELS, BILLING_INTERVALS, LINE_GROUPINGS, activityKey, clientKey } from './compute'

const amount = (max: number) => z.number().positive().max(max).refine(atMostTwoDecimals, 'At most two decimals.')
const hourlyRate = amount(100_000).nullable()

/** Who the work was for: a client company, or a customer outside Accounted by the name its hours carry. */
const clientShape = {
  company_id: z.string().uuid().optional().describe('The client company. Leave out for a customer outside Accounted.'),
  client_name: z.string().trim().min(1).max(300).optional().describe('A customer outside Accounted, as its hours name it.'),
}
const oneClient = (value: { company_id?: string; client_name?: string }) => (value.company_id === undefined) !== (value.client_name === undefined)
const ONE_CLIENT = { message: 'Name the client with company_id, or with client_name for a customer outside Accounted, not both.', path: ['company_id'] }

export const TimeInvoicingSettingsSchema = z
  .object({
    company_id: z.string().uuid(),
    default_hourly_rate: hourlyRate,
  })
  .strict()
export type TimeInvoicingSettingsInput = z.output<typeof TimeInvoicingSettingsSchema>

export const AgreementSchema = z
  .object({
    ...clientShape,
    model: z.enum(AGREEMENT_MODELS).describe('hourly, fixed (a price per interval) or capped (a price per interval up to included_hours).'),
    hourly_rate: hourlyRate.default(null).describe('SEK per hour, excluding VAT. Hourly: what an hour costs. Capped: the hours above included_hours. Null follows the firm\'s own price.'),
    fixed_price: amount(10_000_000).nullable().default(null).describe('Fixed and capped: SEK per interval, excluding VAT.'),
    billing_interval: z.enum(BILLING_INTERVALS).nullable().default(null).describe('Fixed and capped: month, quarter or year, counted from starts_on.'),
    included_hours: amount(9999).nullable().default(null).describe('Capped: the hours an interval covers.'),
    activity_prices: z
      .array(z.object({ activity: z.string().trim().min(1).max(120), hourly_rate: hourlyRate }).strict())
      .max(50)
      .default([])
      .describe('Activities with an hourly price of their own (null: the firm\'s price). Under a fixed price they are billed by the hour on top of it.'),
    customer_id: z.string().uuid().nullable().default(null).describe('The customer card in the firm\'s own company. Null: found by organisation number, or by name.'),
    starts_on: saneIsoDateSchema.optional().describe('YYYY-MM-DD, the first day of a month: where the intervals are counted from. Left out: kept, or the current month for a new agreement.'),
  })
  .strict()
  .refine(oneClient, ONE_CLIENT)
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (value.model !== 'hourly') {
      if (value.fixed_price === null) issue('fixed_price', 'A fixed price needs fixed_price.')
      if (value.billing_interval === null) issue('billing_interval', 'A fixed price needs billing_interval.')
    } else if (value.fixed_price !== null || value.billing_interval !== null) {
      issue('model', 'An hourly agreement has no fixed_price and no billing_interval.')
    }
    if ((value.model === 'capped') !== (value.included_hours !== null)) issue('included_hours', 'included_hours goes with the capped model, and only with it.')
    if (value.starts_on && !value.starts_on.endsWith('-01')) issue('starts_on', 'starts_on is the first day of a month.')
    const names = value.activity_prices.map((price) => activityKey(price.activity))
    if (new Set(names).size !== names.length) issue('activity_prices', 'An activity is named twice.')
  })
export type AgreementInput = z.output<typeof AgreementSchema>

const InvoicedClientSchema = z
  .object({
    ...clientShape,
    time_entry_ids: z.array(z.string().uuid()).max(2000).optional().describe('Only these hours; the rest wait for the next invoice. Left out: all of them.'),
    expected_amount: z.number().optional().describe('The amount you were shown. When the invoice would be another, nothing is made for the client.'),
    group_by: z.enum(LINE_GROUPINGS).default('activity').describe('One line per activity, per person or per day.'),
    customer_id: z.string().uuid().optional().describe('The customer card to invoice, instead of the one found.'),
  })
  .strict()
  .refine(oneClient, ONE_CLIENT)

export const TimeInvoicesSchema = z
  .object({
    through: saneIsoDateSchema.describe('YYYY-MM-DD: the last day whose hours are billed, usually the last of a month.'),
    invoice_date: saneIsoDateSchema.optional().describe('YYYY-MM-DD. Left out: today.'),
    clients: z
      .array(InvoicedClientSchema)
      .min(1)
      .max(100)
      // Two for one client would race for the same hours, and one asked for would go missing.
      .refine((clients) => new Set(clients.map(clientKey)).size === clients.length, { message: 'A client is named twice. Each gets one draft per call.' }),
  })
  .strict()
export type TimeInvoicesInput = z.output<typeof TimeInvoicesSchema>
export type InvoicedClientInput = TimeInvoicesInput['clients'][number]
