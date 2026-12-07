import type { SupabaseClient } from '@supabase/supabase-js'
import { aktiebokSuggestsFamansforetag } from '@/lib/bolaget/capital/famans'
import { createLogger } from '@/lib/logger'

const log = createLogger('agent-skills.profile-knowledge')

/** The Fåmansbolag knowledge: 3:12, lön eller utdelning, K10. */
export const FAMANS_KNOWLEDGE = 'modifier/single-shareholder-ab-fmb'

export interface ProfileKnowledge {
  horizontal_atoms: string[]
  vertical_atoms: string[]
  modifier_atoms: string[]
}

/**
 * The knowledge items the company's agent profile names (agent_profiles),
 * with the company-form items the company's own records call for: Fåmansbolag
 * when the aktiebok shows a fåmansföretag (aktiebokSuggestsFamansforetag).
 * Nothing writes the profile of a new company, so without this the
 * company-form items stay off however the company is owned.
 *
 * One read for every place that says what the company's agent gets or shows
 * it: the briefing, the chat, the flows, the catalogue and the agent picture,
 * so they agree. Throws when the profile read fails: what the agent gets is
 * then not known. A failed aktiebok read only leaves Fåmansbolag to the
 * profile, and is logged, so it never takes the briefing or a flow down.
 */
export async function loadProfileKnowledge(supabase: SupabaseClient, companyId: string): Promise<ProfileKnowledge> {
  const [profile, famans] = await Promise.all([
    supabase.from('agent_profiles').select('horizontal_atoms, vertical_atoms, modifier_atoms').eq('company_id', companyId).maybeSingle(),
    aktiebokSuggestsFamansforetag(supabase, companyId).catch((error: unknown) => {
      log.warn('aktiebok read failed; Fåmansbolag follows the profile alone', { companyId, error: error instanceof Error ? error.message : String(error) })
      return false
    }),
  ])
  if (profile.error) throw new Error(`Failed to load agent profile: ${profile.error.message}`)
  const row = profile.data as { horizontal_atoms: string[] | null; vertical_atoms: string[] | null; modifier_atoms: string[] | null } | null
  const modifiers = row?.modifier_atoms ?? []
  return {
    horizontal_atoms: row?.horizontal_atoms ?? [],
    vertical_atoms: row?.vertical_atoms ?? [],
    modifier_atoms: famans && !modifiers.includes(FAMANS_KNOWLEDGE) ? [...modifiers, FAMANS_KNOWLEDGE] : modifiers,
  }
}
