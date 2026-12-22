import type { SupabaseClient } from '@supabase/supabase-js'
import {
  auditedAnswer,
  INK2_UPPLYSNING_PAIRS,
  preparedWithUppdragstagare,
  type Ink2DeclarationInputs,
  type Ink2Upplysning,
} from './inputs'

/**
 * Upplysningar om årsredovisningen on INK2S (SFL 31 kap. 9 §; SKV 294,
 * "Upplysning om årsredovisning"), both the company's own answers in the
 * year-end tax step (ink2_declaration_inputs):
 *
 *   - 8040/8041, the årsredovisning was prepared with an uppdragstagare.
 *   - 8044/8045, the årsredovisning "har varit föremål för revision" ("Här
 *     avses en granskning av en revisor som har utförts i enlighet med lag",
 *     SKV 294). The question is prefilled from the årsredovisning's auditor
 *     data (revisionSuggestion) for the user to confirm or change; the
 *     product files only the answer, so it decides nothing about which
 *     revisor counts.
 *
 * An unanswered question writes neither box of its pair and says so in a warning.
 */

export interface ArsredovisningUpplysningar {
  /** 8040 (true) or 8041 (false); null when not answered. */
  uppdragstagare: boolean | null
  /** 8044 (true) or 8045 (false); null when not answered. */
  revision: boolean | null
}

/** One ticked box of an answered pair: its code, the question and the answer it gives. */
export interface UpplysningBox {
  code: string
  upplysning: Ink2Upplysning
  answer: boolean
}

/**
 * The ticked box of each answered pair in the form's order, 8040 or 8041 then
 * 8044 or 8045; none for an unanswered one. What the SRU file and the XBRL
 * instance file (upplysningarBoxes) and the Granska step shows, from one rule.
 */
export function upplysningarTicked(upplysningar: ArsredovisningUpplysningar): UpplysningBox[] {
  return (Object.keys(INK2_UPPLYSNING_PAIRS) as Ink2Upplysning[]).flatMap((upplysning) => {
    const answer = upplysningar[upplysning]
    if (answer === null) return []
    const { yes, no } = INK2_UPPLYSNING_PAIRS[upplysning]
    return [{ code: answer ? yes : no, upplysning, answer }]
  })
}

/** Postgres and PostgREST codes for a column or table that is not there yet. */
const MISSING_SCHEMA = new Set(['42P01', 'PGRST205', '42703', 'PGRST204'])

/**
 * The prefill for the revision question: whether the årsredovisning's data
 * says a revisionsberättelse is required (annual_report_profiles); null when
 * that is not stated.
 */
export async function revisionSuggestion(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('annual_report_profiles')
    .select('auditor_report_required')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .maybeSingle()
  if (error) {
    if (error.code && MISSING_SCHEMA.has(error.code)) return null
    throw new Error(`Failed to load the annual report profile: ${error.message}`)
  }
  const required = (data as { auditor_report_required: boolean | null } | null)?.auditor_report_required
  return typeof required === 'boolean' ? required : null
}

/** The upplysningar from the saved inputs, with a warning for what is unanswered. */
export function arsredovisningUpplysningarFrom(
  inputs: Ink2DeclarationInputs,
): { upplysningar: ArsredovisningUpplysningar; warnings: string[] } {
  const upplysningar = { uppdragstagare: preparedWithUppdragstagare(inputs), revision: auditedAnswer(inputs) }
  const unanswered: string[] = []
  if (upplysningar.uppdragstagare === null) unanswered.push('om en uppdragstagare har biträtt vid upprättandet av årsredovisningen')
  if (upplysningar.revision === null) unanswered.push('om årsredovisningen har varit föremål för revision')
  const warnings =
    unanswered.length === 0
      ? []
      : [
          `Upplysningarna om årsredovisningen är inte besvarade i bokslutets skattesteg (${unanswered.join(' och ')}), så SRU-filen anger varken ja eller nej där (INK2S, SFL 31 kap. 9 §).`,
        ]
  return { upplysningar, warnings }
}
