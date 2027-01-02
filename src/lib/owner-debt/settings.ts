/**
 * Ägarskuld settings per company: where the interest computation starts,
 * which accounts make up the owner's debt, the margin over statslåneräntan
 * and the ledger adjustments (a line that is someone else's, or that belongs
 * to another day). Kept in extension_data under the module's own id, so no
 * table of its own is needed.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { accountNumberSchema } from '@/lib/invariants/zod'
import { DEFAULT_OWNER_DEBT_ACCOUNTS } from './ledger'

export const OWNER_DEBT_SETTINGS_ID = 'owner-debt'
const KEY = 'settings'

const isoDay = z.string().refine(isSaneDateString, 'Datum måste vara ÅÅÅÅ-MM-DD')
const account = accountNumberSchema

export const OwnerDebtSettingsSchema = z
  .object({
    /** Off by default: the step before the arbetsgivardeklaration (agi-step.ts) and the page's booking only once a company turns it on. */
    enabled: z.boolean().default(false),
    from: isoDay,
    accounts: z.array(account).min(1).max(20),
    margin_pct: z.number().min(0).max(20),
    /** Where the net is credited (the owner's account) and where the gross is booked. */
    credit_account: account.default('2893'),
    interest_account: z.string().regex(/^84\d\d$/, 'Räntekostnaden bokförs på 8400-8499').default('8400'),
    adjustments: z
      .array(
        z
          .object({
            entry_id: z.string().uuid(),
            account,
            exclude: z.boolean().optional(),
            effective_date: isoDay.optional(),
            note: z.string().max(200).optional(),
          })
          .refine((a) => a.exclude === true || a.effective_date !== undefined, 'Ange ett datum eller att raden inte räknas'),
      )
      .max(100),
  })
  .strict()

export type OwnerDebtSettings = z.output<typeof OwnerDebtSettingsSchema>

export function defaultOwnerDebtSettings(today: string): OwnerDebtSettings {
  return { enabled: false, from: `${Number(today.slice(0, 4)) - 1}-01-01`, accounts: [...DEFAULT_OWNER_DEBT_ACCOUNTS], margin_pct: 1, credit_account: '2893', interest_account: '8400', adjustments: [] }
}

/** The stored settings, or null when none are saved. Throws on a failed read; a stored value that no longer parses reads as null. */
export async function readOwnerDebtSettings(supabase: SupabaseClient, companyId: string): Promise<OwnerDebtSettings | null> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', OWNER_DEBT_SETTINGS_ID)
    .eq('key', KEY)
    .maybeSingle()
  if (error) throw new Error(`owner debt settings read failed: ${error.message}`)
  const parsed = OwnerDebtSettingsSchema.safeParse(data?.value)
  return parsed.success ? parsed.data : null
}

export async function saveOwnerDebtSettings(supabase: SupabaseClient, companyId: string, userId: string, settings: OwnerDebtSettings): Promise<void> {
  const { error } = await supabase
    .from('extension_data')
    .upsert(
      { company_id: companyId, user_id: userId, extension_id: OWNER_DEBT_SETTINGS_ID, key: KEY, value: settings, updated_at: new Date().toISOString() },
      { onConflict: 'company_id,extension_id,key' },
    )
  if (error) throw new Error(`owner debt settings write failed: ${error.message}`)
}
