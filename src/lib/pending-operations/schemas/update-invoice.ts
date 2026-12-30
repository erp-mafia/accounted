import { z } from 'zod'
import { CreateInvoiceItemSchema, InvoiceDesignIdSchema, InvoiceQrModeSchema, OwnDeductionAmountSchema } from '@/lib/api/schemas'
import { DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import { InvoiceDeliveryAddressSchema } from '@/lib/invoices/delivery-address'
import { isoDateSchema } from '@/lib/invariants/zod'
import { StagedDeductionBuyersSchema } from './deduction-buyers'

/**
 * Staged update_invoice params: { invoice_id, changes }.
 *
 * Deliberately excludes customer_id, currency, document_type, invoice_number,
 * and status: those are structural or server-controlled, and a draft that
 * needs a different customer or currency is recreated instead. `items` is a
 * FULL REPLACE: when present, every existing invoice_items row is deleted and
 * the array becomes the new line set. The item shape reuses the web API's
 * CreateInvoiceItemSchema so accrual, ROT/RUT, and posting-account rules
 * cannot drift between the surfaces.
 */
const InvoiceChangesSchema = z
  .object({
    notes: z.string().optional(),
    invoice_date: isoDateSchema.optional(),
    due_date: isoDateSchema.optional(),
    delivery_date: isoDateSchema.nullable().optional(),
    your_reference: z.string().optional(),
    our_reference: z.string().optional(),
    // Fakturamärkning: buyer-required marking, separate from your_reference.
    invoice_marking: z.string().max(200).optional(),
    // Leveransadress (crm#1547); null or {} clears it.
    delivery_address: InvoiceDeliveryAddressSchema.nullable().optional(),
    // The one payment QR code on the PDF; null = back to the company's
    // invoice_qr_mode.
    qr_mode: InvoiceQrModeSchema.nullable().optional(),
    invoice_design_id: InvoiceDesignIdSchema.optional(),
    items: z.array(CreateInvoiceItemSchema).min(1, 'At least one item is required').optional(),
    // The buyers who share the skattereduktion; omitted keeps the draft's.
    deduction_buyers: StagedDeductionBuyersSchema.optional(),
    // A lower ROT or RUT than the lines give; null = the full deduction again.
    deduction_amount: OwnDeductionAmountSchema.nullable().optional(),
    // Replaces the whole bag; {} clears all tags.
    default_dimensions: DimensionsBagSchema.optional(),
  })
  .strict()
  .superRefine((changes, ctx) => {
    if (Object.keys(changes).length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one invoice field must be supplied',
      })
    }
  })

export const UpdateInvoiceParamsSchema = z
  .object({
    invoice_id: z.string().uuid(),
    changes: InvoiceChangesSchema,
  })
  .strict()

