import { z } from 'zod'
import { DimensionsBagSchema } from '@/lib/bookkeeping/dimension-resolver'
import { PACK_CATEGORIES, PACK_ENTITY_TYPES } from '@/lib/packs/schema'
import type { BookingTemplateAmountMode } from '@/types'
import { accountNumberSchema } from '@/lib/invariants/zod'

/**
 * Request-body schemas shared by the booking-template routes
 * (/api/settings/booking-templates, its [id] and import siblings).
 *
 * The category / entity_type enums mirror `booking_template_library`'s CHECK
 * constraints via the pack contract. The line schema is deliberately looser
 * than `PackLineSchema`: user templates may carry both `ratio` and `vat_rate`
 * on a line, which the pack validator rejects. A line may also carry a
 * dimensions bag, held to the journal lines' own rule (DimensionsBagSchema);
 * only a cost/revenue line's bag is booked (applyTemplate).
 *
 * A line's text is optional: missing, null or empty is stored as '' and the
 * line books and shows its account's name (templateLineLabel).
 */
export const BookingTemplateLineSchema = z.object({
  account: accountNumberSchema,
  label: z.string().nullish().transform((label) => label ?? ''),
  side: z.enum(['debit', 'credit']),
  type: z.enum(['business', 'vat', 'settlement']),
  ratio: z.number().min(0).max(10).optional(),
  vat_rate: z.number().min(0).max(1).optional(),
  dimensions: DimensionsBagSchema.optional(),
})

export const BookingTemplateCategorySchema = z.enum(PACK_CATEGORIES)

export const BookingTemplateEntityTypeSchema = z.enum(PACK_ENTITY_TYPES)

/** The booking_template_library.amount_mode CHECK (migration 20261130037000). */
export const BookingTemplateAmountModeSchema = z.enum(['ratio', 'per_line'] as const satisfies readonly BookingTemplateAmountMode[])
