import type { SupabaseClient } from '@supabase/supabase-js'
import { creatorOf, resolveCreators } from '@/lib/attribution/person-names'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { readCompanyDataChoices } from '@/lib/legal/data-choices-store'
import { readAgentQuestionsConsent } from '@/lib/questions/consent'
import { createServiceClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { DataSharingSettingsContent } from '@/components/settings/sections/DataSharingSettingsContent'
import type { AgentQuestionsAnswer } from '@/components/settings/AgentQuestionsRow'
import { getDashboardAuthContext, getDashboardCompanyId, redirectInvoicerOffPage } from '../../request-context'

const log = createLogger('settings/data-sharing')

/**
 * The company's answer to the agent's questions (lib/questions/consent.ts),
 * with the name of who gave it: null where the question list is switched off
 * for the company, or when the answer could not be read (the row is then
 * left out). profiles is self-only under RLS, so the name is read with the
 * service role, for the one id the company's row names.
 */
async function readAgentQuestionsAnswer(supabase: SupabaseClient, companyId: string): Promise<AgentQuestionsAnswer | null> {
  if (!isCompanyQuestionsEnabled(companyId)) return null
  const consent = await readAgentQuestionsConsent(supabase, companyId).catch((error: unknown) => {
    log.warn('the answer to the agent questions could not be read; the row is left out', {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  })
  if (!consent) return null
  const decidedBy = consent.decidedBy
    ? creatorOf(await resolveCreators(createServiceClient(), [consent.decidedBy]), consent.decidedBy)
    : null
  return { allowed: consent.allowed, decidedAt: consent.decidedAt, decidedByName: decidedBy?.name ?? null }
}

/**
 * Kopplingar → Datadelning och AI: the company's AI switch and what it
 * lets us do with its data (lib/legal/data-choices.ts), and, where the
 * question list is switched on, whether the agent may ask the company. Read
 * on the server so the switches render in their real state; a failed read
 * renders the retry state rather than a guess.
 */
export default async function DataSharingSettingsPage() {
  // An invoicer goes to the invoices before the data-choices read below.
  const [{ supabase }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId(), redirectInvoicerOffPage()])
  const [choices, agentQuestions] = companyId
    ? await Promise.all([
        readCompanyDataChoices(supabase, companyId).catch(() => null), // null renders the retry state, never a guessed switch
        readAgentQuestionsAnswer(supabase, companyId),
      ])
    : [null, null]
  return <DataSharingSettingsContent initialChoices={choices} agentQuestions={agentQuestions} />
}
