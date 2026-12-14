import { z } from 'zod'
import { accountNumberSchema } from '@/lib/invariants/zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { SPEND_REPRESENTATION_NAME_LENGTH_MAX, SPEND_REPRESENTATION_NAMES_MAX, SPEND_REPRESENTATION_PARTICIPANTS_MAX } from './limits'
import { spendSettingsPatchSchema } from './settings'

/** Request contracts of the dashboard's spend routes (the operations declare their own, the same rules). */

// A real calendar date: a typed 2026-13-45 is a 400 here, not a database error.
const isoDate = saneIsoDateSchema

export const SpendConnectBodySchema = z.object({
  provider: z.string().trim().min(1).max(64),
})

export const SpendConnectKeyBodySchema = z.object({
  provider: z.string().trim().min(1).max(64),
  api_key: z.string().trim().min(8).max(512),
})

export const SpendSettingsBodySchema = z.object({ settings: spendSettingsPatchSchema })

export const SpendItemsQuerySchema = z.object({
  from: isoDate.optional(),
  to: isoDate.optional(),
  status: z.enum(['ready', 'review', 'rejected', 'no_entry', 'booked']).optional(),
  connection_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
})

/** Representation: everyone who took part, the company's own people included. */
export const representationParticipantsSchema = z.number().int().min(0).max(SPEND_REPRESENTATION_PARTICIPANTS_MAX)

/** Representation: the names of those who ate beyond the attendees the provider sent and the card holder. */
export const representationNamesSchema = z.array(z.string().trim().min(1).max(SPEND_REPRESENTATION_NAME_LENGTH_MAX)).max(SPEND_REPRESENTATION_NAMES_MAX)

export const SpendItemQuerySchema = z.object({
  // The proposal for another head count, or as a meal at a representation, before a person confirms them.
  // Digits only: an empty value is no head count, never 0.
  representation_participants: z
    .string()
    .regex(/^\d{1,4}$/)
    .transform(Number)
    .pipe(representationParticipantsSchema)
    .optional(),
  confirm_representation_meal: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  // One name per line; empty lines are no names.
  representation_participant_names: z
    .string()
    .max(SPEND_REPRESENTATION_NAMES_MAX * (SPEND_REPRESENTATION_NAME_LENGTH_MAX + 1))
    .transform((value) => value.split('\n').map((name) => name.trim()).filter(Boolean))
    .pipe(representationNamesSchema)
    .optional(),
  confirm_separate_occasion: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
})

export const SpendBookBodySchema = z.object({
  expected_raw_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  acknowledge_review: z.boolean().optional(),
  debit_account: accountNumberSchema.optional(),
  representation_participants: representationParticipantsSchema.optional(),
  confirm_representation_meal: z.boolean().optional(),
  representation_participant_names: representationNamesSchema.optional(),
  confirm_separate_occasion: z.boolean().optional(),
})

export const SpendBookManyBodySchema = z.object({
  item_ids: z.array(z.string().uuid()).min(1).max(50),
  // Per expense, the version the person was shown: with it only these
  // expenses book, each only as that version (SPEND_ITEM_CHANGED otherwise).
  expected_raw_sha256: z.record(z.string().uuid(), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
})

export const SpendLinkVoucherBodySchema = z.object({
  journal_entry_id: z.string().uuid(),
  expected_raw_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  // The verifikat the expense was linked to when the person looked: a reversed one, or none.
  expected_current_entry_id: z.string().uuid().nullable().optional(),
  confirm_amount_difference: z.boolean().optional(),
})

export const SpendVoucherCandidatesQuerySchema = z.object({
  voucher: z.string().trim().max(40).optional(),
})

export const SpendFetchBodySchema = z.object({
  connection_id: z.string().uuid().optional(),
})
