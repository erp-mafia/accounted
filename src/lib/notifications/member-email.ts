/**
 * Recipient resolution for notification emails.
 *
 * Every outbound notification restricts its recipient to active members of
 * the company: a token owner, schedule owner, or configured contact who has
 * since been removed must never receive company mail (the bare existence of
 * some notifications is sensitive financial signal).
 *
 * The lookup is deliberately two queries. `company_members.user_id`
 * references auth.users, not public.profiles, so the PostgREST embed
 * `profiles!inner(email)` has no foreign-key relationship to traverse and
 * fails the whole query with a 400. That embed shipped in four notification
 * senders and silently killed all of them: the recipient resolved to null
 * and every mail was skipped as "no recipient". Adding the FK instead would
 * mean a migration on a core tenancy table for zero functional gain
 * (see DECISIONS.md 2026-08-25).
 *
 * The lookup is best-effort and never throws: a failed lookup logs and
 * resolves to "no recipient", because notification delivery must never fail
 * the sync/cron/reconciliation that triggered it. Logging alone is not the
 * safety net (the embed bug WAS logged by one caller and nobody read it):
 * callers verify delivery end to end after deploy.
 *
 * SERVICE-ROLE CLIENT REQUIRED. Under an RLS user client this lookup
 * silently degrades: company_members is readable company-wide, but the
 * profiles SELECT policy is own-row-only, so resolveMemberEmail(other user)
 * would always be null. Every current caller is a service-role cron path;
 * keep it that way or widen the profiles policy first.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import type { CompanyRole } from '@/types'

const log = createLogger('member-email')

/**
 * The roles that get the company's mail about what they started there. An
 * attester is not among them: the role is told of the invoices that wait for
 * it (attest-mail-run.ts) and of nothing else, also where the person had
 * another role when they started it.
 */
const MAILED_ROLES = ['owner', 'admin', 'member', 'viewer', 'invoicer'] as const satisfies readonly CompanyRole[]

/**
 * Resolve one user's email, only if they are still an active member of the
 * company with a role that gets its mail (MAILED_ROLES). Returns null (never
 * throws) when they are not, have no profile email, or a query fails.
 */
export async function resolveMemberEmail(
  supabase: SupabaseClient,
  companyId: string,
  userId: string
): Promise<string | null> {
  const { data: member, error: memberError } = await supabase
    .from('company_members')
    .select('user_id')
    .eq('company_id', companyId)
    .eq('user_id', userId)
    .in('role', MAILED_ROLES)
    .maybeSingle()
  if (memberError) {
    log.warn('could not read company members for notification recipient', {
      companyId,
      userId,
      error: memberError.message,
    })
    return null
  }
  if (!member) return null

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('email')
    .eq('id', userId)
    .maybeSingle()
  if (profileError) {
    log.warn('could not read profile email for notification recipient', {
      companyId,
      userId,
      error: profileError.message,
    })
    return null
  }
  return (profile as { email?: string | null } | null)?.email ?? null
}

/**
 * The emails of a company's owners and admins who are still active members:
 * the recipients of company-wide notification mail (the bank switch
 * campaign). Same two-query shape and the same service-role requirement as
 * resolveMemberEmail. Profiles of deleted accounts (profiles.deleted_at set)
 * and members without a profile email are left out; duplicates collapse.
 * Best-effort: a failed read logs and resolves to no recipients.
 */
export async function resolveCompanyAdminEmails(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  return [...new Set((await resolveCompanyAdminRecipients(supabase, companyId)).map((recipient) => recipient.email))]
}

/**
 * The same people as resolveCompanyAdminEmails, each with their user id: for
 * a mail that asks something of the person first (their own mail setting).
 * One entry per person; two people who share an address are both listed.
 */
export async function resolveCompanyAdminRecipients(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Array<{ userId: string; email: string }>> {
  const { data: members, error: memberError } = await supabase
    .from('company_members')
    .select('user_id, role')
    .eq('company_id', companyId)
    .in('role', ['owner', 'admin'])
  if (memberError) {
    log.warn('could not read company members for notification recipients', { companyId, error: memberError.message })
    return []
  }
  const userIds = [...new Set(((members ?? []) as Array<{ user_id: string }>).map((m) => m.user_id))]
  if (userIds.length === 0) return []

  const { data: profiles, error: profileError } = await supabase
    .from('profiles')
    .select('id, email, deleted_at')
    .in('id', userIds)
  if (profileError) {
    log.warn('could not read profile emails for notification recipients', { companyId, error: profileError.message })
    return []
  }
  const recipients: Array<{ userId: string; email: string }> = []
  for (const profile of (profiles ?? []) as Array<{ id: string; email: string | null; deleted_at: string | null }>) {
    if (profile.deleted_at) continue
    const email = profile.email?.trim().toLowerCase()
    if (email) recipients.push({ userId: profile.id, email })
  }
  return recipients
}

/**
 * The emails of several people, each only while an active member of the
 * company: resolveMemberEmail for a batch (the payment failed mail tells
 * everyone behind one payment). Keyed by user id; someone who is not a
 * member with a role that gets the mail, whose account is deleted or who has
 * no profile email is left out.
 * Same two-query shape and service-role requirement. Best-effort: a failed
 * read logs and resolves to nobody.
 */
export async function resolveMemberEmails(supabase: SupabaseClient, companyId: string, userIds: readonly string[]): Promise<Map<string, string>> {
  const emails = new Map<string, string>()
  if (userIds.length === 0) return emails
  const { data: members, error: memberError } = await supabase
    .from('company_members')
    .select('user_id')
    .eq('company_id', companyId)
    .in('user_id', [...userIds])
    .in('role', MAILED_ROLES)
  if (memberError) {
    log.warn('could not read company members for notification recipients', { companyId, error: memberError.message })
    return emails
  }
  const memberIds = [...new Set(((members ?? []) as Array<{ user_id: string }>).map((m) => m.user_id))]
  if (memberIds.length === 0) return emails

  const { data: profiles, error: profileError } = await supabase.from('profiles').select('id, email, deleted_at').in('id', memberIds)
  if (profileError) {
    log.warn('could not read profile emails for notification recipients', { companyId, error: profileError.message })
    return emails
  }
  for (const profile of (profiles ?? []) as Array<{ id: string; email: string | null; deleted_at: string | null }>) {
    const email = profile.email?.trim()
    if (!profile.deleted_at && email) emails.set(profile.id, email)
  }
  return emails
}
