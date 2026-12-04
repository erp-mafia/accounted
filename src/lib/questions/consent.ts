/**
 * The company's answer whether Accounted's question agent may ask it about
 * its books, in the app and on WhatsApp: company_settings
 * .agent_questions_allowed, with who answered and when. No until an owner or
 * admin says yes (on Hem, or under Inställningar › Datadelning och AI).
 *
 * What the answer decides here: a list question is sent on WhatsApp only to a
 * company that said yes (whatsapp-inbox/lib/list-question.ts), and the agent
 * briefing reports it (company.agent_questions), which Accounted's question
 * agent reads before it files anything. A company's own AI files questions
 * on its list whatever the answer.
 *
 * Only where the question list is switched on for the company
 * (lib/env/company-questions-switch.ts): outside it nothing is asked, read or
 * reported, and a yes cannot be given.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { dbError } from '@/lib/errors/db-error'
import { isCompanyQuestionsEnabled } from '@/lib/env/company-questions-switch'
import { createLogger } from '@/lib/logger'
import { COMPANY_ADMIN_ROLES } from '@/lib/operations/access'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { CompanySettings, UserUiState } from '@/types'

const log = createLogger('questions/consent')

/** The answer's columns on company_settings. */
const CONSENT_COLUMNS = 'agent_questions_allowed, agent_questions_decided_at, agent_questions_decided_by'

type ConsentRow = Pick<CompanySettings, 'agent_questions_allowed' | 'agent_questions_decided_at' | 'agent_questions_decided_by'>

/** The company's answer. */
export interface AgentQuestionsConsent {
  /** Yes: the agent may ask. */
  allowed: boolean
  /** When it was last answered, yes or no; null until someone has. */
  decidedAt: string | null
  /** Who last answered it; null until someone has. */
  decidedBy: string | null
}

/** The answer on a company_settings row; no row, or a row without the columns, is no answer. */
export function consentOf(row: object | null | undefined): AgentQuestionsConsent {
  const r = (row ?? {}) as Partial<ConsentRow>
  return {
    allowed: r.agent_questions_allowed === true,
    decidedAt: typeof r.agent_questions_decided_at === 'string' ? r.agent_questions_decided_at : null,
    decidedBy: typeof r.agent_questions_decided_by === 'string' ? r.agent_questions_decided_by : null,
  }
}

/**
 * The columns a person's answer writes: yes or no, by them, now. Written only
 * through writeCompanySettings (lib/company/settings-writer.ts), which asks
 * for the owner or admin role.
 */
export function answerColumns(allowed: boolean, userId: string, now: Date): Required<ConsentRow> {
  return {
    agent_questions_allowed: allowed,
    agent_questions_decided_at: now.toISOString(),
    agent_questions_decided_by: userId,
  }
}

/** The company's answer as it stands. Throws when the read fails. */
export async function readAgentQuestionsConsent(supabase: SupabaseClient, companyId: string): Promise<AgentQuestionsConsent> {
  const { data, error } = await supabase.from('company_settings').select(CONSENT_COLUMNS).eq('company_id', companyId).maybeSingle()
  if (error) throw dbError(error)
  return consentOf(data as Partial<ConsentRow> | null)
}

/**
 * The companies among these the agent may ask: the question list is switched
 * on for them and they said yes. Reads nothing when the list is switched on
 * for none of them. Throws when a read fails.
 */
export async function companiesAllowingAgentQuestions(
  supabase: SupabaseClient,
  companyIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const on = [...new Set(companyIds)].filter((id): id is string => isCompanyQuestionsEnabled(id))
  if (on.length === 0) return new Set()
  const { data, error } = await readInSlices<{ company_id: string }>(on, (slice) =>
    supabase.from('company_settings').select('company_id').in('company_id', slice).eq('agent_questions_allowed', true),
  )
  if (error) throw dbError(error)
  return new Set(data.map((row) => row.company_id))
}

/** The answer as the agent briefing hands it on (company.agent_questions). */
export interface BriefedAgentQuestions {
  allowed: boolean
  decided_at: string | null
}

/**
 * The answer for the agent briefing: null where the question list is switched
 * off for the company (nothing is read), and no when the read fails.
 */
export async function briefAgentQuestions(supabase: SupabaseClient, companyId: string): Promise<BriefedAgentQuestions | null> {
  if (!isCompanyQuestionsEnabled(companyId)) return null
  try {
    const consent = await readAgentQuestionsConsent(supabase, companyId)
    return { allowed: consent.allowed, decided_at: consent.decidedAt }
  } catch (error) {
    log.warn('the answer to the agent questions could not be read; briefed as no', {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    })
    return { allowed: false, decided_at: null }
  }
}

/**
 * Whether the company still has to be asked, and this person may answer: the
 * question list is switched on for it, they are its owner or an admin, and
 * nobody has answered. A settings row read before the columns existed (no
 * decided_at at all) asks nothing: the answer could not be saved.
 */
export function awaitsAgentQuestionsAnswer(input: {
  companyId: string
  role: string | null | undefined
  settings: object | null | undefined
}): boolean {
  if (!isCompanyQuestionsEnabled(input.companyId)) return false
  if (!input.role || !(COMPANY_ADMIN_ROLES as readonly string[]).includes(input.role)) return false
  if (!input.settings || !('agent_questions_decided_at' in input.settings)) return false
  return (input.settings as Partial<ConsentRow>).agent_questions_decided_at === null
}

/** This person put the ask off on Hem ("Inte nu"): only they stop seeing it. */
export function putOffAgentQuestions(uiState: UserUiState | null | undefined, companyId: string): boolean {
  return Boolean(uiState?.agent_questions_not_now?.[companyId])
}
