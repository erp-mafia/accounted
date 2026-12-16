/**
 * Who decides about a charge above what is included, and who is asked when
 * somebody else wants it: the people on the side that pays.
 *
 *   byrå pays   the byrå's own people with the role below in the company: a
 *               client's own owner never accepts a price its byrå is billed
 *   otherwise   the company's people with the role below
 *
 * The role is owner or admin; for bank payments any member who may record
 * (the door holds that gate). The same rule turns a charge on and off.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveCompanyAdminRecipients } from '@/lib/notifications/member-email'
import { COMPANY_ADMIN_ROLES } from '@/lib/operations/access'
import type { CompanyRole } from '@/types'
import type { UsageKind } from './kinds'
import type { CompanyPayer } from './paying'

/** Whether the role accepts a price for the company: an owner or an admin, as the company's settings take. */
export function mayOpenUsageCharge(role: CompanyRole | null | undefined): boolean {
  return !!role && (COMPANY_ADMIN_ROLES as readonly string[]).includes(role)
}

/** Of `userIds`, those on the team the company belongs to. Throws on a failed read. */
async function onCompanyTeam(service: SupabaseClient, companyId: string, userIds: readonly string[]): Promise<Set<string>> {
  const company = await service.from('companies').select('team_id').eq('id', companyId).maybeSingle()
  if (company.error) throw new Error(`companies read failed: ${company.error.message}`)
  const teamId = (company.data as { team_id: string | null } | null)?.team_id
  if (!teamId || userIds.length === 0) return new Set()
  const { data, error } = await service.from('team_members').select('user_id').eq('team_id', teamId).in('user_id', [...userIds])
  if (error) throw new Error(`team_members read failed: ${error.message}`)
  return new Set(((data ?? []) as Array<{ user_id: string }>).map((row) => row.user_id))
}

/** Whether this person turns the charge on or off. SERVICE client: a byrå's team is not readable by its client. */
export async function mayDecideUsageCharge(
  service: SupabaseClient,
  person: { companyId: string; userId: string; role?: CompanyRole | null },
  kind: UsageKind,
  payer: CompanyPayer | null,
): Promise<boolean> {
  if (kind !== 'bank_payment' && !mayOpenUsageCharge(person.role)) return false
  if (payer?.kind !== 'byra') return true
  return (await onCompanyTeam(service, person.companyId, [person.userId])).has(person.userId)
}

/** The people told when a charge is turned on or off, and asked when somebody else wants it: the payer's owners and admins in the company. */
export async function usageChargeContacts(
  service: SupabaseClient,
  companyId: string,
  payer: CompanyPayer | null,
): Promise<Array<{ userId: string; email: string }>> {
  const admins = await resolveCompanyAdminRecipients(service, companyId)
  if (payer?.kind !== 'byra') return admins
  const staff = await onCompanyTeam(service, companyId, admins.map((person) => person.userId))
  return admins.filter((person) => staff.has(person.userId))
}
