import { z } from 'zod'
import { DEDUCTION_BUYERS_MAX } from '@/lib/invoices/deduction-buyers'

/**
 * The buyers of a staged create_invoice or update_invoice, as
 * sealDeductionBuyers leaves them: the number is ciphertext, never digits
 * (staging-pii-guard.ts refuses a plaintext key). Which buyers and shares hold
 * together is decided by the invoice builder, at staging and at approval.
 */
export const StagedDeductionBuyersSchema = z
  .array(
    z
      .object({
        id: z.string().uuid().optional(),
        name: z.string().trim().min(1).max(200).optional(),
        personnummer_encrypted: z.string().max(200).optional(),
        share_percent: z.number().positive().max(100).nullish(),
      })
      .strict(),
  )
  .min(1)
  .max(DEDUCTION_BUYERS_MAX)
