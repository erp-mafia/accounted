import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { readLiveMembership } from '@/lib/company/company-access'
import { isMembershipActive } from '@/lib/entitlements/multi-user'

export type ApprovalStanding = 'may_approve' | 'not_member' | 'read_only' | 'dormant'

/**
 * Whether this person may approve a proposal of the company in Accounted
 * today: a membership of a company that is not archived, a role that keeps
 * the books (a viewer reads, an invoicer invoices), and a seat that is not
 * dormant. The same gates the app's approval route passes. The BankID link
 * asks it for the person who signed; the app's bulk approval asks it again
 * before each proposal it starts, as the run outlives the door's check.
 *
 * Role and seat only, as the app's payment approval checks today. When
 * per-person permissions are enforced (lib/permissions/shadow.ts runs them in
 * shadow mode; lib/permissions/doors.ts files this link door, /api/godkann,
 * under OUTSIDE.link), this check must also read the person's payment
 * permission (payments.prepare in lib/permissions/catalog.ts), or a member
 * without payment rights approves payments with BankID through the link.
 */
export async function approvalStanding(service: SupabaseClient, companyId: string, userId: string): Promise<ApprovalStanding> {
  const membership = await readLiveMembership(service, userId, companyId)
  if (!membership) return 'not_member'
  if (!isBookkeepingWriterRole(membership.role)) return 'read_only'
  if (!(await isMembershipActive(service, companyId, membership.role))) return 'dormant'
  return 'may_approve'
}
