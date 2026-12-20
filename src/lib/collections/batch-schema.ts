import { z } from 'zod'
import { isoDateSchema } from '@/lib/invariants/zod'
import { BATCH_EXCLUDED_REASONS, BATCH_ITEM_KINDS } from './batch'

/**
 * The stored shape of the daily collections batch (./batch.ts), checked where
 * its params are read back: the commit and the review route. Apart from
 * ./batch.ts so Hem, which reads the batch's type and items, does not load Zod.
 */

const isoDate = isoDateSchema

export const batchItemSchema = z.object({
  kind: z.enum(BATCH_ITEM_KINDS),
  invoice_id: z.uuid(),
  /** The open case for start and approve_step; null for open (its case id is derived at commit). */
  case_id: z.uuid().nullable(),
  invoice_number: z.string().nullable(),
  customer_name: z.string().nullable(),
  due_date: isoDate,
  /** What is still owed (the customer's share) when the batch was staged; a change skips the item. */
  remaining_amount: z.number(),
  /** Where the provider begins (open, start); null for approve_step. */
  start_step: z.enum(['reminder', 'collection']).nullable(),
  /** The decision an approve_step item answers. */
  decision_kind: z.enum(['approve_reminder', 'approve_collection_notice']).nullable(),
  /** A reminder fee agreed for this invoice; null where it does not apply (approve_step). */
  reminder_fee_agreed: z.boolean().nullable(),
  /** Only items whose bank check passed are staged. */
  bank_check: z.literal('pass'),
})
export type BatchItem = z.infer<typeof batchItemSchema>

export const batchExcludedSchema = z.object({
  kind: z.enum(BATCH_ITEM_KINDS),
  invoice_id: z.uuid(),
  invoice_number: z.string().nullable(),
  customer_name: z.string().nullable(),
  due_date: isoDate.nullable(),
  reason: z.enum(BATCH_EXCLUDED_REASONS),
  /** The first failed requirement for reason 'ineligible' (an eligibility block code). */
  block: z.string().nullable(),
})
export type BatchExcluded = z.infer<typeof batchExcludedSchema>

export const batchParamsSchema = z.object({
  /** The day the batch was gathered (Europe/Stockholm). */
  batch_date: isoDate,
  connection_id: z.uuid(),
  items: z.array(batchItemSchema),
  excluded: z.array(batchExcludedSchema),
})
export type BatchParams = z.infer<typeof batchParamsSchema>
