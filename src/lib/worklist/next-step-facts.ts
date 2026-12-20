import type { SupabaseClient } from '@supabase/supabase-js'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { isHemNextStepEnabled } from '@/lib/env/hem-next-step-switch'
import { pickConnectedAiClient } from '@/lib/onboarding/ai-clients'
import { loadAiClientsBoundTo } from '@/lib/onboarding/ai-clients.server'
import { createServiceClient } from '@/lib/supabase/server'
import type { UserUiState } from '@/types'
import { readAgentPreparation } from './agent-preparation'
import { DECISION_INBOX_PATH, DECISION_INBOX_PLACE_PARAM } from './decision-inbox-address'
import type { HemNextStepFacts } from './hem-step'

/**
 * What the next step (hem-step.ts pickHemStep) is picked from besides the
 * counts, where it is switched on (lib/env/hem-next-step-switch.ts); nothing
 * is read for any other company. Hem and the Inkorg both read it here, so
 * they name the same step. Only a client whose connection starts in this
 * company is named: the run's prompt names none (lib/onboarding/ai-clients.ts
 * aiClientsBoundTo). Server only.
 */
export async function readNextStepFacts(supabase: SupabaseClient, companyId: string, userId: string, now: Date): Promise<HemNextStepFacts | null> {
  if (!isHemNextStepEnabled(companyId)) return null
  const [clients, preparation, { data: preferences }] = await Promise.all([
    loadAiClientsBoundTo(createServiceClient(), userId, companyId),
    readAgentPreparation(supabase, companyId, now),
    supabase.from('user_preferences').select('ui_state').eq('user_id', userId).maybeSingle(),
  ])
  const weeklyAnsweredAt = (preferences?.ui_state as UserUiState | null | undefined)?.weekly_run_answered?.[companyId] ?? null
  // Where the decision inbox is the company's one inbox, proposals are approved in its Godkänn group.
  const approveHref = isDecisionInboxEnabled(companyId) ? `${DECISION_INBOX_PATH}?${DECISION_INBOX_PLACE_PARAM}=godkann` : '/pending'
  return { client: pickConnectedAiClient(clients), preparation, approveHref, weeklyAnsweredAt, now: now.toISOString() }
}
