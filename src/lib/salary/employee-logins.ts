/**
 * An employee's own login for reporting absence (employee_logins).
 *
 * The employee is never a company member. The employer invites them from the
 * employee card; the invite holds a single-use token, stored only as its
 * SHA-256 (lib/auth/invite-tokens.ts) and alive for the invite lifetime
 * (getInviteExpiry). Accepting it binds the signed-in account, whose email
 * must be the invited one, and clears the token. Revoking ends the link.
 *
 * The employee's own doors (app/api/account/employments/**) resolve the link
 * with resolveEmploymentForUser: by the signed-in user id and nothing the
 * request names, so one person never reaches another's link, requests or
 * company. Those doors run on the service client, because the employee has
 * no RLS policy on any company table: what they see is only what these
 * functions select for them.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { generateInviteToken, getInviteExpiry, hashInviteToken } from '@/lib/auth/invite-tokens'

export type EmployeeLoginResult<T> = { ok: true; data: T } | { ok: false; code: string }

/** none: never invited or revoked; invited: the link waits; expired: it ran out; active: accepted. */
export type EmployeeLoginState = 'none' | 'invited' | 'expired' | 'active'

export interface EmployeeLoginStatus {
  state: EmployeeLoginState
  /** The address the live invite or login is for; null when there is none. */
  email: string | null
  invited_at: string | null
  expires_at: string | null
  accepted_at: string | null
  /** The employee card's current email, which a new invite goes to. */
  employee_email: string | null
}

/** One employer of the signed-in person, as their absence page lists it. */
export interface Employment {
  id: string
  company_id: string
  company_name: string
  employee_id: string
  employee_name: string
}

/** The link a request is pinned to: found from the signed-in user id. */
export interface ResolvedEmployment {
  id: string
  companyId: string
  employeeId: string
}

interface LiveLoginRow {
  id: string
  email: string
  user_id: string | null
  token_expires_at: string | null
  accepted_at: string | null
  created_at: string
  updated_at: string
}

function normalizeEmail(email: string | null | undefined): string | null {
  const trimmed = (email ?? '').trim().toLowerCase()
  return trimmed === '' ? null : trimmed
}

async function readEmployee(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<EmployeeLoginResult<{ id: string; email: string | null; first_name: string; last_name: string }>> {
  const { data, error } = await supabase
    .from('employees')
    .select('id, email, first_name, last_name')
    .eq('id', employeeId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!data) return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  return { ok: true, data: data as { id: string; email: string | null; first_name: string; last_name: string } }
}

async function readLiveLogin(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<EmployeeLoginResult<LiveLoginRow | null>> {
  const { data, error } = await supabase
    .from('employee_logins')
    .select('id, email, user_id, token_expires_at, accepted_at, created_at, updated_at')
    .eq('company_id', companyId)
    .eq('employee_id', employeeId)
    .is('revoked_at', null)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: (data as LiveLoginRow | null) ?? null }
}

/** Where a live login stands at `now`. */
export function loginState(row: Pick<LiveLoginRow, 'accepted_at' | 'token_expires_at'> | null, now: Date): EmployeeLoginState {
  if (!row) return 'none'
  if (row.accepted_at) return 'active'
  if (row.token_expires_at && new Date(row.token_expires_at) > now) return 'invited'
  return 'expired'
}

/** The employee card's view of the login. Runs on the member's own session. */
export async function getEmployeeLoginStatus(
  supabase: SupabaseClient,
  args: { companyId: string; employeeId: string; now?: Date },
): Promise<EmployeeLoginResult<EmployeeLoginStatus>> {
  const employee = await readEmployee(supabase, args.companyId, args.employeeId)
  if (!employee.ok) return employee
  const live = await readLiveLogin(supabase, args.companyId, args.employeeId)
  if (!live.ok) return live
  const row = live.data
  return {
    ok: true,
    data: {
      state: loginState(row, args.now ?? new Date()),
      email: row?.email ?? null,
      invited_at: row ? row.updated_at : null,
      expires_at: row && !row.accepted_at ? row.token_expires_at : null,
      accepted_at: row?.accepted_at ?? null,
      employee_email: normalizeEmail(employee.data.email),
    },
  }
}

/**
 * Invite the employee, or send a waiting invite again with a fresh token.
 * The raw token is returned once, for the mail; only its hash is stored.
 * Runs on the service client after the route's write gate.
 */
export async function inviteEmployeeLogin(
  service: SupabaseClient,
  args: { companyId: string; employeeId: string; invitedBy: string },
): Promise<
  EmployeeLoginResult<{ loginId: string; token: string; email: string; employeeName: string; expiresAt: string }>
> {
  const employee = await readEmployee(service, args.companyId, args.employeeId)
  if (!employee.ok) return employee
  const email = normalizeEmail(employee.data.email)
  if (!email) return { ok: false, code: 'EMPLOYEE_LOGIN_EMAIL_MISSING' }

  const live = await readLiveLogin(service, args.companyId, args.employeeId)
  if (!live.ok) return live
  if (live.data?.accepted_at) return { ok: false, code: 'EMPLOYEE_LOGIN_ALREADY_ACTIVE' }

  const { token, hash } = generateInviteToken()
  const expiresAt = getInviteExpiry().toISOString()
  const employeeName = `${employee.data.first_name} ${employee.data.last_name}`.trim()

  if (live.data) {
    // A waiting invite: a fresh token in place (the old link stops working).
    const { data, error } = await service
      .from('employee_logins')
      .update({ email, invited_by: args.invitedBy, token_hash: hash, token_expires_at: expiresAt })
      .eq('id', live.data.id)
      .eq('company_id', args.companyId)
      .is('accepted_at', null)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR' }
    if (!data) return { ok: false, code: 'CONFLICT' }
    return { ok: true, data: { loginId: (data as { id: string }).id, token, email, employeeName, expiresAt } }
  }

  const { data, error } = await service
    .from('employee_logins')
    .insert({
      company_id: args.companyId,
      employee_id: args.employeeId,
      email,
      invited_by: args.invitedBy,
      token_hash: hash,
      token_expires_at: expiresAt,
    })
    .select('id')
    .single()
  if (error) return { ok: false, code: error.code === '23505' ? 'CONFLICT' : 'INTERNAL_ERROR' }
  return { ok: true, data: { loginId: (data as { id: string }).id, token, email, employeeName, expiresAt } }
}

/** End the employee's login or waiting invite. Runs on the service client after the route's write gate. */
export async function revokeEmployeeLogin(
  service: SupabaseClient,
  args: { companyId: string; employeeId: string; revokedBy: string },
): Promise<EmployeeLoginResult<{ loginId: string }>> {
  const { data, error } = await service
    .from('employee_logins')
    .update({
      revoked_at: new Date().toISOString(),
      revoked_by: args.revokedBy,
      token_hash: null,
      token_expires_at: null,
    })
    .eq('company_id', args.companyId)
    .eq('employee_id', args.employeeId)
    .is('revoked_at', null)
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!data) return { ok: false, code: 'EMPLOYEE_LOGIN_NOT_FOUND' }
  return { ok: true, data: { loginId: (data as { id: string }).id } }
}

/**
 * Accept an invite as the signed-in account. The account's email must be the
 * invited one; the claim is one conditional update (still open, unexpired, the
 * same token), so a token is used once. Runs on the service client.
 */
export async function acceptEmployeeLogin(
  service: SupabaseClient,
  args: { token: string; userId: string; userEmail: string | null | undefined; now?: Date },
): Promise<EmployeeLoginResult<{ loginId: string; companyId: string }>> {
  const now = args.now ?? new Date()
  const hash = hashInviteToken(args.token)
  const { data: found, error: findError } = await service
    .from('employee_logins')
    .select('id, company_id, email, token_expires_at')
    .eq('token_hash', hash)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .maybeSingle()
  if (findError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!found) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' }
  const invite = found as { id: string; company_id: string; email: string; token_expires_at: string | null }

  const { data: company, error: companyError } = await service
    .from('companies')
    .select('id')
    .eq('id', invite.company_id)
    .is('archived_at', null)
    .maybeSingle()
  if (companyError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!company) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' }

  if (!invite.token_expires_at || new Date(invite.token_expires_at) <= now) {
    return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_EXPIRED' }
  }
  if (normalizeEmail(args.userEmail) !== invite.email) {
    return { ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' }
  }

  const { data: claimed, error: claimError } = await service
    .from('employee_logins')
    .update({ user_id: args.userId, accepted_at: now.toISOString(), token_hash: null, token_expires_at: null })
    .eq('id', invite.id)
    .eq('token_hash', hash)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('token_expires_at', now.toISOString())
    .select('id, company_id')
    .maybeSingle()
  if (claimError) {
    // The account already holds a live login for another employee of the company.
    return { ok: false, code: claimError.code === '23505' ? 'EMPLOYEE_LOGIN_USER_TAKEN' : 'INTERNAL_ERROR' }
  }
  if (!claimed) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' }
  const row = claimed as { id: string; company_id: string }
  return { ok: true, data: { loginId: row.id, companyId: row.company_id } }
}

/** The signed-in person's live, accepted links in companies that are not archived. */
async function liveLinksOf(
  service: SupabaseClient,
  userId: string,
): Promise<EmployeeLoginResult<Array<{ id: string; company_id: string; employee_id: string }>>> {
  const { data, error } = await service
    .from('employee_logins')
    .select('id, company_id, employee_id')
    .eq('user_id', userId)
    .not('accepted_at', 'is', null)
    .is('revoked_at', null)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  const links = (data ?? []) as Array<{ id: string; company_id: string; employee_id: string }>
  if (links.length === 0) return { ok: true, data: [] }

  const { data: companies, error: companiesError } = await service
    .from('companies')
    .select('id')
    .in('id', [...new Set(links.map((l) => l.company_id))])
    .is('archived_at', null)
  if (companiesError) return { ok: false, code: 'INTERNAL_ERROR' }
  const live = new Set(((companies ?? []) as Array<{ id: string }>).map((c) => c.id))
  return { ok: true, data: links.filter((l) => live.has(l.company_id)) }
}

/** The employers the signed-in person reports absence to. */
export async function listEmploymentsForUser(
  service: SupabaseClient,
  userId: string,
): Promise<EmployeeLoginResult<Employment[]>> {
  const links = await liveLinksOf(service, userId)
  if (!links.ok) return links
  if (links.data.length === 0) return { ok: true, data: [] }

  const [companies, employees] = await Promise.all([
    service
      .from('companies')
      .select('id, name')
      .in('id', [...new Set(links.data.map((l) => l.company_id))]),
    service
      .from('employees')
      .select('id, company_id, first_name, last_name')
      .in('id', links.data.map((l) => l.employee_id)),
  ])
  if (companies.error || employees.error) return { ok: false, code: 'INTERNAL_ERROR' }

  const companyName = new Map(
    ((companies.data ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? '']),
  )
  const employeeName = new Map(
    ((employees.data ?? []) as Array<{ id: string; company_id: string; first_name: string; last_name: string }>).map(
      (e) => [`${e.company_id}:${e.id}`, `${e.first_name} ${e.last_name}`.trim()],
    ),
  )
  return {
    ok: true,
    data: links.data
      .filter((l) => employeeName.has(`${l.company_id}:${l.employee_id}`))
      .map((l) => ({
        id: l.id,
        company_id: l.company_id,
        company_name: companyName.get(l.company_id) ?? '',
        employee_id: l.employee_id,
        employee_name: employeeName.get(`${l.company_id}:${l.employee_id}`) ?? '',
      }))
      .sort((a, b) => a.company_name.localeCompare(b.company_name, 'sv')),
  }
}

/**
 * The signed-in person's link with this id, or null: the id comes from the
 * request, the owner check from the session. Every employee door goes
 * through this before it reads or writes anything.
 */
export async function resolveEmploymentForUser(
  service: SupabaseClient,
  userId: string,
  loginId: string,
): Promise<EmployeeLoginResult<ResolvedEmployment | null>> {
  const links = await liveLinksOf(service, userId)
  if (!links.ok) return links
  const link = links.data.find((l) => l.id === loginId)
  return { ok: true, data: link ? { id: link.id, companyId: link.company_id, employeeId: link.employee_id } : null }
}
