/**
 * The sole trader's own GLN, set by Accounted support.
 *
 * Kept apart from the settings doors on purpose: sending as a Peppol
 * participant is an identity claim, so the company never writes its GLN
 * itself (no settings schema carries it). Support checks that the GLN is the
 * firm's and sets it with the service role through the operator script.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isValidGln, sendsPeppolAsGln } from '@/lib/invoices/peppol-identifiers'

export type SetPeppolGlnResult =
  | { ok: true; gln: string | null }
  | { ok: false; reason: 'invalid' | 'not_sole_trader' | 'taken' | 'not_found' }

/**
 * Support sets a sole trader's own GLN, its Peppol id when it sends
 * (peppolSenderParticipant), once it has checked that the GLN is the
 * firm's. Sending as a participant is an identity claim, so no settings door
 * writes it: the service role does, through the operator script
 * (scripts/peppol/access.ts gln). Null clears it.
 *
 * Refused: a GLN that fails the GS1 check digit, a company that sends as its
 * organisationsnummer (the GLN would never be read), and a GLN another
 * company holds (the unique index, company_settings_peppol_gln_unique).
 */
export async function setCompanyPeppolGln(
  service: SupabaseClient,
  companyId: string,
  input: string | null,
): Promise<SetPeppolGlnResult> {
  const gln = input === null ? null : input.replace(/[\s-]/g, '')
  if (gln !== null && !isValidGln(gln)) return { ok: false, reason: 'invalid' }
  const { data, error } = await service
    .from('company_settings')
    .select('org_number, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(`Failed to read company settings: ${error.message}`)
  if (!data) return { ok: false, reason: 'not_found' }
  if (gln !== null && !sendsPeppolAsGln(data as { org_number: string | null; entity_type: string | null })) {
    return { ok: false, reason: 'not_sole_trader' }
  }
  const { data: updated, error: updateError } = await service
    .from('company_settings')
    .update({ peppol_gln: gln })
    .eq('company_id', companyId)
    .select('company_id')
  if (updateError?.code === '23505') return { ok: false, reason: 'taken' }
  if (updateError) throw new Error(`Failed to set the GLN: ${updateError.message}`)
  if ((updated ?? []).length === 0) return { ok: false, reason: 'not_found' }
  return { ok: true, gln }
}
