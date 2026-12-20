import { z } from 'zod'
import { isoDateSchema } from '@/lib/invariants/zod'
import { REMINDER_BATCH_BANK_STATES, REMINDER_BATCH_EXCLUDED_REASONS, REMINDER_BATCH_ITEM_KIND } from './batch'

/**
 * The stored shape of the daily reminder batch (./batch.ts), checked where
 * its params are read back: the commit and the review route. Apart from
 * ./batch.ts so Hem, which reads the batch's type and items, does not load Zod.
 */

const levelSchema = z.union([z.literal(1), z.literal(2), z.literal(3)])

export const reminderBatchItemSchema = z.object({
  kind: z.literal(REMINDER_BATCH_ITEM_KIND),
  invoice_id: z.uuid(),
  invoice_number: z.string().nullable(),
  customer_name: z.string().nullable(),
  /** The customer's invoice address the reminder goes to (copies per the invoice settings come on top). */
  recipient: z.string(),
  due_date: isoDateSchema,
  level: levelSchema,
  /** What was left to pay when the batch was staged, in `currency`. */
  remaining_amount: z.number(),
  currency: z.string(),
  bank: z.enum(REMINDER_BATCH_BANK_STATES),
})
export type ReminderBatchItem = z.infer<typeof reminderBatchItemSchema>

export const reminderBatchExcludedSchema = z.object({
  invoice_id: z.uuid(),
  invoice_number: z.string().nullable(),
  customer_name: z.string().nullable(),
  due_date: isoDateSchema,
  reason: z.enum(REMINDER_BATCH_EXCLUDED_REASONS),
})
export type ReminderBatchExcluded = z.infer<typeof reminderBatchExcludedSchema>

export const reminderBatchParamsSchema = z.object({
  /** The day the batch was gathered (Europe/Stockholm). */
  batch_date: isoDateSchema,
  items: z.array(reminderBatchItemSchema),
  excluded: z.array(reminderBatchExcludedSchema),
})
export type ReminderBatchParams = z.infer<typeof reminderBatchParamsSchema>
