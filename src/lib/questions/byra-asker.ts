/**
 * Who may put a question to a company in plain words on its question page: a
 * person at the company's accounting firm. That is a member of the company in
 * a role that keeps the books (owner, admin or member) who is in the team the
 * company belongs to (companies.team_id, team_members) where that team is an
 * accounting firm (teams.kind 'byra', isByraMemberOf). The company's own
 * people, a viewer and the invoicing role do not ask here.
 *
 * The team membership is read from team_members, not from the
 * company_members.source flag: a company's admin can write that flag, and
 * could otherwise have a question shown as asked by the firm.
 *
 * The firm's name (teams.name) is what the company is shown as the asker.
 *
 * Read with the service role: a member reads neither another person's
 * membership row nor, always, the team. Every read is filtered to this
 * company, its team and this person.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { isByraMemberOf } from '@/lib/company/client-profile'
import { dbError } from '@/lib/errors/db-error'

export interface ByraAsker {
  teamId: string
  /** The accounting firm's name, as the company is shown who asked. */
  byraName: string
}

/** The firm a person asks for, or null when the person may not ask the company. Throws when a read fails. */
export async function byraAskerOf(service: SupabaseClient, companyId: string, userId: string): Promise<ByraAsker | null> {
  const [membership, company] = await Promise.all([
    service.from('company_members').select('role').eq('company_id', companyId).eq('user_id', userId).maybeSingle(),
    service.from('companies').select('team_id, teams:team_id(name, kind)').eq('id', companyId).maybeSingle(),
  ])
  if (membership.error) throw dbError(membership.error)
  if (company.error) throw dbError(company.error)
  const member = membership.data as { role: string | null } | null
  if (!member || !isBookkeepingWriterRole(member.role)) return null
  const row = company.data as { team_id: string | null; teams?: unknown } | null
  const embedded = Array.isArray(row?.teams) ? row?.teams[0] : row?.teams
  const team = embedded as { name?: unknown; kind?: unknown } | null | undefined
  if (!row?.team_id || team?.kind !== 'byra') return null
  if (!(await isByraMemberOf(service, row.team_id, userId))) return null
  const name = typeof team.name === 'string' ? team.name.trim() : ''
  return { teamId: row.team_id, byraName: name || 'Byrån' }
}
