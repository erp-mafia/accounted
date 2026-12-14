/**
 * An employee's own login for reporting absence (employee_logins).
 *
 * The employee is never a company member. The employer invites them from the
 * employee card; the invite holds a single-use token, stored only as its
 * SHA-256 (lib/auth/invite-tokens.ts) and alive for the invite lifetime
 * (getInviteExpiry). Accepting it binds the signed-in account and clears the
 * token; the account must be the invited employee's, by the invited email or
 * by a BankID identity with the employee's personnummer
 * (lib/salary/employee-login-proof.ts). An invite is taken only with its
 * token, by the person accepting it. Revoking ends the link.
 *
 * An inactive employee (the soft delete every door uses) has no login: a
 * database trigger revokes the live link when the employee is made inactive,
 * no invite is made for one, and a link is resolved only for an active
 * employee.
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
import { normalizeEmail, proveEmployeeInvite, type EmployeeLoginProof } from './employee-login-proof'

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
  /** False for an employee who was removed (made inactive): no invite is offered. */
  employee_active: boolean
}

/** How long after an invite mail the same employee can be sent another. */
export const INVITE_RESEND_COOLDOWN_MINUTES = 10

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
  invite_sent_at: string
}

interface EmployeeRow {
  id: string
  email: string | null
  first_name: string
  last_name: string
  is_active: boolean
}

async function readEmployee(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<EmployeeLoginResult<EmployeeRow>> {
  const { data, error } = await supabase
    .from('employees')
    .select('id, email, first_name, last_name, is_active')
    .eq('id', employeeId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!data) return { ok: false, code: 'EMPLOYEE_NOT_FOUND' }
  return { ok: true, data: data as EmployeeRow }
}

async function readLiveLogin(
  supabase: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<EmployeeLoginResult<LiveLoginRow | null>> {
  const { data, error } = await supabase
    .from('employee_logins')
    .select('id, email, user_id, token_expires_at, accepted_at, invite_sent_at')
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
      invited_at: row ? row.invite_sent_at : null,
      expires_at: row && !row.accepted_at ? row.token_expires_at : null,
      accepted_at: row?.accepted_at ?? null,
      employee_email: normalizeEmail(employee.data.email),
      employee_active: employee.data.is_active,
    },
  }
}

/**
 * When the last invite mail for this employee went out, over every link it
 * ever had (a revoked one included), so revoking and inviting again does not
 * get round the resend cooldown.
 */
async function lastInviteSentAt(
  service: SupabaseClient,
  companyId: string,
  employeeId: string,
): Promise<EmployeeLoginResult<string | null>> {
  const { data, error } = await service
    .from('employee_logins')
    .select('invite_sent_at')
    .eq('company_id', companyId)
    .eq('employee_id', employeeId)
    .order('invite_sent_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: (data as { invite_sent_at: string } | null)?.invite_sent_at ?? null }
}

/** Whether an invite mail sent at `sentAt` is still inside the resend cooldown at `now`. */
function inCooldown(sentAt: string | null, now: Date): boolean {
  return sentAt !== null && now.getTime() - new Date(sentAt).getTime() < INVITE_RESEND_COOLDOWN_MINUTES * 60_000
}

/**
 * The answer for an invite write that found the employee's link changed
 * under it: the cooldown when another invite mail has just gone out (two
 * invites at once), else CONFLICT (accepted or revoked meanwhile).
 */
async function inviteWriteRefusal(
  service: SupabaseClient,
  companyId: string,
  employeeId: string,
  now: Date,
): Promise<{ ok: false; code: string }> {
  const lastSent = await lastInviteSentAt(service, companyId, employeeId)
  if (!lastSent.ok) return lastSent
  return { ok: false, code: inCooldown(lastSent.data, now) ? 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' : 'CONFLICT' }
}

/**
 * Invite the employee, or send a waiting invite again with a fresh token.
 * The raw token is returned once, for the mail; only its hash is stored.
 * Refused for an inactive employee, and within INVITE_RESEND_COOLDOWN_MINUTES
 * of the employee's last invite mail. Runs on the service client after the
 * route's write gate.
 *
 * The cooldown is also part of the write, so of two invites at once exactly
 * one goes out and the other answers the cooldown: a waiting invite is
 * renewed only while its last mail is older than the cooldown (one
 * conditional update), and a new link is one insert the one-live-link index
 * lets through once.
 */
export async function inviteEmployeeLogin(
  service: SupabaseClient,
  args: { companyId: string; employeeId: string; invitedBy: string; now?: Date },
): Promise<
  EmployeeLoginResult<{ loginId: string; token: string; email: string; employeeName: string; expiresAt: string }>
> {
  const employee = await readEmployee(service, args.companyId, args.employeeId)
  if (!employee.ok) return employee
  if (!employee.data.is_active) return { ok: false, code: 'EMPLOYEE_LOGIN_EMPLOYEE_INACTIVE' }
  const email = normalizeEmail(employee.data.email)
  if (!email) return { ok: false, code: 'EMPLOYEE_LOGIN_EMAIL_MISSING' }

  const live = await readLiveLogin(service, args.companyId, args.employeeId)
  if (!live.ok) return live
  if (live.data?.accepted_at) return { ok: false, code: 'EMPLOYEE_LOGIN_ALREADY_ACTIVE' }

  const now = args.now ?? new Date()
  const lastSent = await lastInviteSentAt(service, args.companyId, args.employeeId)
  if (!lastSent.ok) return lastSent
  if (inCooldown(lastSent.data, now)) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' }
  const sentAt = now.toISOString()
  const cooldownStart = new Date(now.getTime() - INVITE_RESEND_COOLDOWN_MINUTES * 60_000).toISOString()

  const { token, hash } = generateInviteToken()
  const expiresAt = getInviteExpiry().toISOString()
  const employeeName = `${employee.data.first_name} ${employee.data.last_name}`.trim()

  if (live.data) {
    // A waiting invite: a fresh token in place (the old link stops working).
    const { data, error } = await service
      .from('employee_logins')
      .update({
        email,
        invited_by: args.invitedBy,
        token_hash: hash,
        token_expires_at: expiresAt,
        invite_sent_at: sentAt,
      })
      .eq('id', live.data.id)
      .eq('company_id', args.companyId)
      .is('accepted_at', null)
      .is('revoked_at', null)
      // The cooldown in the write itself: a simultaneous invite that renewed
      // the link first leaves nothing for this one to match.
      .lte('invite_sent_at', cooldownStart)
      .select('id')
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR' }
    if (!data) return inviteWriteRefusal(service, args.companyId, args.employeeId, now)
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
      invite_sent_at: sentAt,
    })
    .select('id')
    .single()
  if (error) {
    // A live link appeared since the read: a simultaneous invite made it.
    if (error.code === '23505') return inviteWriteRefusal(service, args.companyId, args.employeeId, now)
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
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
 * Accept an invite as the signed-in account. The account must be the invited
 * employee's (proveEmployeeInvite: the invited email, or a BankID identity
 * with the employee's personnummer); the claim is one conditional update
 * (still open, unexpired, the same token), so a token is used once. The
 * answer names the proof the link was given on. Runs on the service client.
 */
export async function acceptEmployeeLogin(
  service: SupabaseClient,
  args: { token: string; userId: string; userEmail: string | null | undefined; now?: Date },
): Promise<EmployeeLoginResult<{ loginId: string; companyId: string; proof: EmployeeLoginProof }>> {
  const now = args.now ?? new Date()
  const hash = hashInviteToken(args.token)
  const { data: found, error: findError } = await service
    .from('employee_logins')
    .select('id, company_id, employee_id, email, token_expires_at')
    .eq('token_hash', hash)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .maybeSingle()
  if (findError) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!found) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' }
  const invite = found as {
    id: string
    company_id: string
    employee_id: string
    email: string
    token_expires_at: string | null
  }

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
  const proof = await proveEmployeeInvite(service, { userId: args.userId, email: args.userEmail }, invite)
  if (!proof.ok) return proof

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
  return { ok: true, data: { loginId: row.id, companyId: row.company_id, proof: proof.data } }
}

/**
 * The signed-in person's live, accepted links, each to an active employee in
 * a company that is not archived, with the names the page shows.
 */
async function liveLinksOf(service: SupabaseClient, userId: string): Promise<EmployeeLoginResult<Employment[]>> {
  const { data, error } = await service
    .from('employee_logins')
    .select('id, company_id, employee_id')
    .eq('user_id', userId)
    .not('accepted_at', 'is', null)
    .is('revoked_at', null)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  const links = (data ?? []) as Array<{ id: string; company_id: string; employee_id: string }>
  if (links.length === 0) return { ok: true, data: [] }

  const [companies, employees] = await Promise.all([
    service
      .from('companies')
      .select('id, name')
      .in('id', [...new Set(links.map((l) => l.company_id))])
      .is('archived_at', null),
    service
      .from('employees')
      .select('id, company_id, first_name, last_name')
      .in('id', links.map((l) => l.employee_id))
      .eq('is_active', true),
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
    data: links
      .filter((l) => companyName.has(l.company_id) && employeeName.has(`${l.company_id}:${l.employee_id}`))
      .map((l) => ({
        id: l.id,
        company_id: l.company_id,
        company_name: companyName.get(l.company_id) ?? '',
        employee_id: l.employee_id,
        employee_name: employeeName.get(`${l.company_id}:${l.employee_id}`) ?? '',
      })),
  }
}

/** The employers the signed-in person reports absence to. */
export async function listEmploymentsForUser(
  service: SupabaseClient,
  userId: string,
): Promise<EmployeeLoginResult<Employment[]>> {
  const links = await liveLinksOf(service, userId)
  if (!links.ok) return links
  return { ok: true, data: [...links.data].sort((a, b) => a.company_name.localeCompare(b.company_name, 'sv')) }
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
