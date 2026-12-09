/**
 * Who may put a question to a company in plain words on its question page: a
 * person at the company's accounting firm. That is a person whose membership
 * of the company comes from the company's team (company_members.source
 * 'team') where that team is an accounting firm (teams.kind 'byra'), in a
 * role that keeps the books (owner, admin or member). The company's own
 * people, a viewer and the invoicing role do not ask here.
 *
 * The firm's name (teams.name) is what the company is shown as the asker.
 *
 * Read with the service role: a member reads neither another person's
 * membership row nor, always, the team. Every read is filtered to this
 * company and this person.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { dbError } from '@/lib/errors/db-error'

export interface ByraAsker {
  teamId: string
  /** The accounting firm's name, as the company is shown who asked. */
  byraName: string
}

/** The firm a person asks for, or null when the person may not ask the company. Throws when a read fails. */
export async function byraAskerOf(service: SupabaseClient, companyId: string, userId: string): Promise<ByraAsker | null> {
  const [membership, company] = await Promise.all([
    service.from('company_members').select('source, role').eq('company_id', companyId).eq('user_id', userId).maybeSingle(),
    service.from('companies').select('team_id, teams:team_id(name, kind)').eq('id', companyId).maybeSingle(),
  ])
  if (membership.error) throw dbError(membership.error)
  if (company.error) throw dbError(company.error)
  const member = membership.data as { source: string | null; role: string | null } | null
  if (!member || member.source !== 'team' || !isBookkeepingWriterRole(member.role)) return null
  const row = company.data as { team_id: string | null; teams?: unknown } | null
  const embedded = Array.isArray(row?.teams) ? row?.teams[0] : row?.teams
  const team = embedded as { name?: unknown; kind?: unknown } | null | undefined
  if (!row?.team_id || team?.kind !== 'byra') return null
  const name = typeof team.name === 'string' ? team.name.trim() : ''
  return { teamId: row.team_id, byraName: name || 'Byrån' }
}
