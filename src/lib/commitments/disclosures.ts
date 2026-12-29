import type { SupabaseClient } from '@supabase/supabase-js'
import { effectiveDisclosureTexts } from '@/lib/bokslut/arsredovisning/register-disclosures'
import { getNarrative } from '@/lib/bokslut/arsredovisning/narrative-service'
import { commitmentsEnabledFor } from '@/lib/env/commitments-switch'
import { createLogger } from '@/lib/logger'
import { loadGroupLinkRows } from './group-links'
import { registerNoteTexts, securityNoteSums, type RegisterNoteTexts, type SecurityNoteSums } from './note-text'
import { loadSecurityRows } from './securities'

export interface RegisterNotes {
  texts: RegisterNoteTexts
  /** The amounts behind the säkerheter and eventualförpliktelser texts, which K3 specifies per type. */
  sums: SecurityNoteSums
}

/**
 * What the registers say in the årsredovisning on a balance date: the
 * ställda säkerheter and eventualförpliktelser note texts with the amounts
 * behind them, and the parent of the koncernförhållanden note. Null for a company outside the Bolaget
 * rollout, when nothing is registered, or when the registers cannot be read
 * (a table not yet migrated): the årsredovisning then reads the narrative
 * alone, as before.
 */
export async function loadRegisterNotes(
  supabase: SupabaseClient,
  companyId: string,
  balanceDate: string,
): Promise<RegisterNotes | null> {
  if (!commitmentsEnabledFor(companyId)) return null
  try {
    const [securities, groupLinks] = await Promise.all([
      loadSecurityRows({ supabase, companyId }),
      loadGroupLinkRows({ supabase, companyId }),
    ])
    const rows = securities.map((s) => ({ ...s, amount: Number(s.amount) }))
    const texts = registerNoteTexts(rows, groupLinks, balanceDate)
    if (!texts.securities_pledged && !texts.contingent_liabilities && !texts.parent_company) return null
    return { texts, sums: securityNoteSums(rows, balanceDate) }
  } catch (err) {
    // The årsredovisning must still build from the narrative alone (a table
    // not yet migrated, a read that failed): logged, never thrown.
    createLogger('commitments.disclosures').warn('register note texts not read', {
      company: companyId,
      reason: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

export type NoteTextSource = 'manual' | 'register' | null

/** The two notes as the årsredovisning prints them, and where each text comes from. */
export interface PrintedNoteTexts {
  securities_pledged: string | null
  contingent_liabilities: string | null
  /** manual: the text written in the årsredovisning, which goes first; register: the registers' text; null: nothing to state, so K2 prints no note and K3 "Inga.". */
  source: { securities_pledged: NoteTextSource; contingent_liabilities: NoteTextSource }
}

/**
 * What the årsredovisning of the fiscal year that holds `day` prints in the
 * ställda säkerheter and eventualförpliktelser notes: the text written in
 * the årsredovisning (arsredovisning_narratives) when there is one, else the
 * registers' (the one resolution, effectiveDisclosureTexts). Without a
 * fiscal year on that day, or when the narrative cannot be read, the
 * registers' texts.
 */
export async function printedNoteTexts(
  supabase: SupabaseClient,
  companyId: string,
  registers: Pick<RegisterNoteTexts, 'securities_pledged' | 'contingent_liabilities'>,
  day: string,
): Promise<PrintedNoteTexts> {
  let manual: { securities_pledged: string | null; contingent_liabilities: string | null } | null = null
  try {
    const { data, error } = await supabase
      .from('fiscal_periods')
      .select('id')
      .eq('company_id', companyId)
      .lte('period_start', day)
      .gte('period_end', day)
      .order('period_start', { ascending: false })
      .limit(1)
    if (error) throw error
    const periodId = ((data ?? []) as Array<{ id: string }>)[0]?.id
    manual = periodId ? await getNarrative(supabase, companyId, periodId) : null
  } catch (err) {
    createLogger('commitments.disclosures').warn('årsredovisning note texts not read', {
      company: companyId,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
  const printed = effectiveDisclosureTexts(manual, { ...registers, parent_company: null })
  const sourceOf = (key: 'securities_pledged' | 'contingent_liabilities'): NoteTextSource =>
    manual?.[key]?.trim() ? 'manual' : registers[key] ? 'register' : null
  return {
    securities_pledged: printed.securities_pledged,
    contingent_liabilities: printed.contingent_liabilities,
    source: { securities_pledged: sourceOf('securities_pledged'), contingent_liabilities: sourceOf('contingent_liabilities') },
  }
}
