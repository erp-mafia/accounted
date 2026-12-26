import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { checkAgentRateLimit, type AgentLimitResult } from '@/lib/rate-limits/agent'
import { createServiceClient } from '@/lib/supabase/server'

const log = createLogger('agent.support.rate-limit')

/**
 * How many questions one user may ask the support assistant.
 *
 * Every company has the assistant, a company on trial included, and a trial
 * is open to anyone, so the limit is what bounds what one account can cost:
 * 60 questions a day is far above what support needs (the old question box
 * saw about one question per company every five days).
 *
 * The questions have a count of their own (reserve_external_call, one row per
 * user and day). The counter every AI call of a user shares
 * (check_and_increment_agent_quota) cannot tell them apart: the transactions
 * page spends it on booking proposals it fetches on its own, so a day of
 * bookkeeping refused the first question. It is still asked first, with its
 * own limits, as the ceiling every AI call stays under.
 *
 * Counted by the server alone: a user can delete their own conversations, so
 * the stored questions are no count of what was asked. A user past a limit is
 * told so and keeps the form to a person.
 */
const DAY_MAX = 60

const PROVIDER = 'support_assistant'
const PURPOSE = 'questions'
/** The function asks for a cap on everyone's questions together; there is none, so the column's own ceiling. */
const NO_TOTAL_CAP = 2_147_483_647

export type SupportLimitResult = Pick<AgentLimitResult, 'ok' | 'scope'>

export async function checkSupportRateLimit(supabase: SupabaseClient, userId: string): Promise<SupportLimitResult> {
  const shared = await checkAgentRateLimit(supabase, userId)
  if (!shared.ok) return { ok: false, scope: shared.scope }

  const { data, error } = await createServiceClient().rpc('reserve_external_call', {
    p_provider: PROVIDER,
    p_cycle_start: todayIsoStockholm(),
    p_purpose: PURPOSE,
    p_purpose_cap: null,
    p_total_cap: NO_TOTAL_CAP,
    p_subject: userId,
    p_subject_day_cap: DAY_MAX,
  })
  if (error) {
    // Open on a failed count, as the shared limiter is: the limit bounds
    // spend, and a question that cannot be counted must not close support.
    log.warn('support question not counted', { error: error.message })
    return { ok: true }
  }
  return (data as { ok?: unknown } | null)?.ok === false ? { ok: false, scope: 'day' } : { ok: true }
}

export const SUPPORT_DAY_LIMIT_MESSAGE = {
  sv: 'Du har nått dagens gräns för frågor till AI-assistenten. Skriv till supporten i stället, eller försök igen i morgon.',
  en: 'You have reached today\'s limit for questions to the AI assistant. Write to support instead, or try again tomorrow.',
} as const
