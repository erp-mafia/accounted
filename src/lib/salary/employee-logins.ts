/**
 * A person's own login for what they report to a company (employee_logins):
 * an employee's, or that of a person who is not employed there and only
 * reports expenses (expense_submitters, lib/expenses/expense-submitters.ts).
 * Everything about the link is the same for both; what differs is whose it
 * is (LoginPerson), and that only the invited email proves the second kind.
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
 * company. It answers employees' links alone; the expense doors, which take
 * both kinds, ask resolveExpenseReporterForUser. Those doors run on the
 * service client, because the person has no RLS policy on any company table:
 * what they see is only what these functions select for them.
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

/** Whose login it is: an employee's, or a person's who only reports expenses. */
export type LoginPerson =
  | { employeeId: string; submitterId?: undefined }
  | { submitterId: string; employeeId?: undefined }

/**
 * The query narrowed to this person's rows, on employee_logins or
 * employee_expense_reports: the two tables that name either kind. It takes any
 * builder with an `eq` and hands the same type back; the constraint names the
 * method only, since its full signature makes tsc give up (TS2589).
 */
export function ofPerson<Q extends { eq: unknown }>(query: Q, person: LoginPerson): Q {
  const rows = query as unknown as { eq(column: string, value: string): unknown }
  return (
    person.submitterId !== undefined
      ? rows.eq('submitter_id', person.submitterId)
      : rows.eq('employee_id', person.employeeId)
  ) as Q
}

/** One company the signed-in person reports to, as their own page lists it. */
export interface Employment {
  id: string
  company_id: string
  company_name: string
  /** employee: everything an employee reports. member: expenses only, not employed there. */
  kind: 'employee' | 'member'
  /** The employee, or the person in expense_submitters. */
  person_id: string
  employee_name: string
}

/** The link a request is pinned to: found from the signed-in user id. */
export interface ResolvedEmployment {
  id: string
  companyId: string
  employeeId: string
  submitterId?: undefined
}

/** The link an expense door is pinned to: an employee's, or a person's who only reports expenses. */
export type ResolvedExpenseReporter =
  | ResolvedEmployment
  | { id: string; companyId: string; submitterId: string; employeeId?: undefined }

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
  person: LoginPerson,
): Promise<EmployeeLoginResult<LiveLoginRow | null>> {
  const { data, error } = await ofPerson(
    supabase
      .from('employee_logins')
      .select('id, email, user_id, token_expires_at, accepted_at, invite_sent_at')
      .eq('company_id', companyId),
    person,
  )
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
  const live = await readLiveLogin(supabase, args.companyId, { employeeId: args.employeeId })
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
 * When the last invite mail for this person went out, over every link they
 * ever had (a revoked one included), so revoking and inviting again does not
 * get round the resend cooldown.
 */
async function lastInviteSentAt(
  service: SupabaseClient,
  companyId: string,
  person: LoginPerson,
): Promise<EmployeeLoginResult<string | null>> {
  const { data, error } = await ofPerson(
    service
      .from('employee_logins')
      .select('invite_sent_at')
      .eq('company_id', companyId),
    person,
  )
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
 * The answer for an invite write that found the person's link changed
 * under it: the cooldown when another invite mail has just gone out (two
 * invites at once), else CONFLICT (accepted or revoked meanwhile).
 */
async function inviteWriteRefusal(
  service: SupabaseClient,
  companyId: string,
  person: LoginPerson,
  now: Date,
): Promise<{ ok: false; code: string }> {
  const lastSent = await lastInviteSentAt(service, companyId, person)
  if (!lastSent.ok) return lastSent
  return { ok: false, code: inCooldown(lastSent.data, now) ? 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' : 'CONFLICT' }
}

/**
 * Whether the address already has a live login or invite in the company as
 * the other kind of person. An account holds one live login per company
 * (employee_logins_one_live_per_user_and_company), so a second invite could
 * never be accepted: it is refused here, where the company can be told why.
 */
export async function hasLoginAsOtherKind(
  service: SupabaseClient,
  args: { companyId: string; invitedAs: 'employee' | 'submitter'; email: string },
): Promise<EmployeeLoginResult<boolean>> {
  const logins = service
    .from('employee_logins')
    .select('id')
    .eq('company_id', args.companyId)
    .eq('email', args.email)
    .is('revoked_at', null)
  const { data, error } = await (
    args.invitedAs === 'employee' ? logins.is('employee_id', null) : logins.not('employee_id', 'is', null)
  ).limit(1)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: (data ?? []).length > 0 }
}

/**
 * Invite the employee, or send a waiting invite again (issueLoginInvite).
 * Refused for an inactive employee, and for one who has a login as a member
 * who sends in expenses (hasLoginAsOtherKind). Runs on the service client after the
 * route's write gate.
 */
export async function inviteEmployeeLogin(
  service: SupabaseClient,
  args: { companyId: string; employeeId: string; invitedBy: string; now?: Date },
): Promise<EmployeeLoginResult<IssuedLoginInvite & { employeeName: string }>> {
  const employee = await readEmployee(service, args.companyId, args.employeeId)
  if (!employee.ok) return employee
  if (!employee.data.is_active) return { ok: false, code: 'EMPLOYEE_LOGIN_EMPLOYEE_INACTIVE' }
  const email = normalizeEmail(employee.data.email)
  if (!email) return { ok: false, code: 'EMPLOYEE_LOGIN_EMAIL_MISSING' }
  const asMember = await hasLoginAsOtherKind(service, { companyId: args.companyId, invitedAs: 'employee', email })
  if (!asMember.ok) return asMember
  if (asMember.data) return { ok: false, code: 'EMPLOYEE_LOGIN_IS_SUBMITTER' }

  const invited = await issueLoginInvite(service, {
    companyId: args.companyId,
    person: { employeeId: args.employeeId },
    email,
    invitedBy: args.invitedBy,
    now: args.now,
  })
  if (!invited.ok) return invited
  return { ok: true, data: { ...invited.data, employeeName: `${employee.data.first_name} ${employee.data.last_name}`.trim() } }
}

/** An invite as it went out: the raw token is for the mail and the link, and is never stored. */
export interface IssuedLoginInvite {
  loginId: string
  token: string
  email: string
  expiresAt: string
}

/**
 * Give a person a login to accept, or send a waiting invite again with a
 * fresh token. The raw token is returned once, for the mail; only its hash is
 * stored. Refused within INVITE_RESEND_COOLDOWN_MINUTES of the person's last
 * invite mail. The caller has checked that the person is the company's and
 * may have a login.
 *
 * The cooldown is also part of the write, so of two invites at once exactly
 * one goes out and the other answers the cooldown: a waiting invite is
 * renewed only while its last mail is older than the cooldown (one
 * conditional update), and a new link is one insert the one-live-link index
 * lets through once.
 */
export async function issueLoginInvite(
  service: SupabaseClient,
  args: { companyId: string; person: LoginPerson; email: string; invitedBy: string; now?: Date },
): Promise<EmployeeLoginResult<IssuedLoginInvite>> {
  const { companyId, person, email } = args
  const live = await readLiveLogin(service, companyId, person)
  if (!live.ok) return live
  if (live.data?.accepted_at) return { ok: false, code: 'EMPLOYEE_LOGIN_ALREADY_ACTIVE' }

  const now = args.now ?? new Date()
  const lastSent = await lastInviteSentAt(service, companyId, person)
  if (!lastSent.ok) return lastSent
  if (inCooldown(lastSent.data, now)) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' }
  const sentAt = now.toISOString()
  const cooldownStart = new Date(now.getTime() - INVITE_RESEND_COOLDOWN_MINUTES * 60_000).toISOString()

  const { token, hash } = generateInviteToken()
  const expiresAt = getInviteExpiry().toISOString()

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
      .eq('company_id', companyId)
      .is('accepted_at', null)
      .is('revoked_at', null)
      // The cooldown in the write itself: a simultaneous invite that renewed
      // the link first leaves nothing for this one to match.
      .lte('invite_sent_at', cooldownStart)
      .select('id')
      .maybeSingle()
    if (error) return { ok: false, code: 'INTERNAL_ERROR' }
    if (!data) return inviteWriteRefusal(service, companyId, person, now)
    return { ok: true, data: { loginId: (data as { id: string }).id, token, email, expiresAt } }
  }

  // Written out for each kind: the payloads are literals (tests/schema reads
  // them statically), and an employee's names no column their table lacks.
  const { data, error } =
    person.submitterId !== undefined
      ? await service
          .from('employee_logins')
          .insert({
            company_id: companyId,
            submitter_id: person.submitterId,
            email,
            invited_by: args.invitedBy,
            token_hash: hash,
            token_expires_at: expiresAt,
            invite_sent_at: sentAt,
          })
          .select('id')
          .single()
      : await service
          .from('employee_logins')
          .insert({
            company_id: companyId,
            employee_id: person.employeeId,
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
    if (error.code === '23505') return inviteWriteRefusal(service, companyId, person, now)
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
  return { ok: true, data: { loginId: (data as { id: string }).id, token, email, expiresAt } }
}

/** End the employee's login or waiting invite (revokeLogin). */
export async function revokeEmployeeLogin(
  service: SupabaseClient,
  args: { companyId: string; employeeId: string; revokedBy: string },
): Promise<EmployeeLoginResult<{ loginId: string }>> {
  return revokeLogin(service, { companyId: args.companyId, person: { employeeId: args.employeeId }, revokedBy: args.revokedBy })
}

/** End the person's login or waiting invite. Runs on the service client after the route's write gate. */
export async function revokeLogin(
  service: SupabaseClient,
  args: { companyId: string; person: LoginPerson; revokedBy: string },
): Promise<EmployeeLoginResult<{ loginId: string }>> {
  const { data, error } = await ofPerson(
    service
      .from('employee_logins')
      .update({
        revoked_at: new Date().toISOString(),
        revoked_by: args.revokedBy,
        token_hash: null,
        token_expires_at: null,
      })
      .eq('company_id', args.companyId),
    args.person,
  )
    .is('revoked_at', null)
    .select('id')
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!data) return { ok: false, code: 'EMPLOYEE_LOGIN_NOT_FOUND' }
  return { ok: true, data: { loginId: (data as { id: string }).id } }
}

/**
 * Accept an invite as the signed-in account. The account must be the invited
 * person's (proveEmployeeInvite: the invited email, or for an employee a
 * BankID identity with their personnummer); the claim is one conditional update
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
    /** Null for a person who only reports expenses (expense_submitters). */
    employee_id: string | null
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
    // The account already holds another live login in the company.
    return { ok: false, code: claimError.code === '23505' ? 'EMPLOYEE_LOGIN_USER_TAKEN' : 'INTERNAL_ERROR' }
  }
  if (!claimed) return { ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' }
  const row = claimed as { id: string; company_id: string }
  return { ok: true, data: { loginId: row.id, companyId: row.company_id, proof: proof.data } }
}

interface LinkRow {
  id: string
  company_id: string
  person_id: string
}

/** The companies of these links that are not archived, by id, with their names. */
async function liveCompanyNames(service: SupabaseClient, links: LinkRow[]): Promise<EmployeeLoginResult<Map<string, string>>> {
  const { data, error } = await service
    .from('companies')
    .select('id, name')
    .in('id', [...new Set(links.map((l) => l.company_id))])
    .is('archived_at', null)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: new Map(((data ?? []) as Array<{ id: string; name: string | null }>).map((c) => [c.id, c.name ?? ''])) }
}

/** The links whose company and person are both live, with the names the page shows. `people` is keyed company:person. */
function namedLinks(
  kind: Employment['kind'],
  links: LinkRow[],
  companies: Map<string, string>,
  people: Map<string, string>,
): Employment[] {
  return links
    .filter((l) => companies.has(l.company_id) && people.has(`${l.company_id}:${l.person_id}`))
    .map((l) => ({
      id: l.id,
      company_id: l.company_id,
      company_name: companies.get(l.company_id) ?? '',
      kind,
      person_id: l.person_id,
      employee_name: people.get(`${l.company_id}:${l.person_id}`) ?? '',
    }))
}

/**
 * The signed-in person's live, accepted links as an employee, each to an
 * active employee in a company that is not archived.
 */
async function employeeLinksOf(service: SupabaseClient, userId: string): Promise<EmployeeLoginResult<Employment[]>> {
  const { data, error } = await service
    .from('employee_logins')
    .select('id, company_id, employee_id')
    .eq('user_id', userId)
    .not('employee_id', 'is', null)
    .not('accepted_at', 'is', null)
    .is('revoked_at', null)
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  const links = ((data ?? []) as Array<{ id: string; company_id: string; employee_id: string }>).map(
    (l): LinkRow => ({ id: l.id, company_id: l.company_id, person_id: l.employee_id }),
  )
  if (links.length === 0) return { ok: true, data: [] }

  const [companies, employees] = await Promise.all([
    liveCompanyNames(service, links),
    service
      .from('employees')
      .select('id, company_id, first_name, last_name')
      .in('id', links.map((l) => l.person_id))
      .eq('is_active', true),
  ])
  if (!companies.ok) return companies
  if (employees.error) return { ok: false, code: 'INTERNAL_ERROR' }
  const names = new Map(
    ((employees.data ?? []) as Array<{ id: string; company_id: string; first_name: string; last_name: string }>).map(
      (e) => [`${e.company_id}:${e.id}`, `${e.first_name} ${e.last_name}`.trim()],
    ),
  )
  return { ok: true, data: namedLinks('employee', links, companies.data, names) }
}

/**
 * The signed-in person's live, accepted links as someone who only reports
 * expenses, each to a person still on the company's list in a company that is
 * not archived. A read of its own, beside the employees' links: the code is
 * deployed before its migration, and for those minutes the column is not
 * there (42703) and nobody has such a link.
 */
async function submitterLinksOf(service: SupabaseClient, userId: string): Promise<EmployeeLoginResult<Employment[]>> {
  const { data, error } = await service
    .from('employee_logins')
    .select('id, company_id, submitter_id')
    .eq('user_id', userId)
    .not('submitter_id', 'is', null)
    .not('accepted_at', 'is', null)
    .is('revoked_at', null)
  if (error) return error.code === '42703' ? { ok: true, data: [] } : { ok: false, code: 'INTERNAL_ERROR' }
  const links = ((data ?? []) as Array<{ id: string; company_id: string; submitter_id: string }>).map(
    (l): LinkRow => ({ id: l.id, company_id: l.company_id, person_id: l.submitter_id }),
  )
  if (links.length === 0) return { ok: true, data: [] }

  const [companies, submitters] = await Promise.all([
    liveCompanyNames(service, links),
    service
      .from('expense_submitters')
      .select('id, company_id, name')
      .in('id', links.map((l) => l.person_id))
      .is('removed_at', null),
  ])
  if (!companies.ok) return companies
  if (submitters.error) return { ok: false, code: 'INTERNAL_ERROR' }
  const names = new Map(
    ((submitters.data ?? []) as Array<{ id: string; company_id: string; name: string }>).map((p) => [`${p.company_id}:${p.id}`, p.name]),
  )
  return { ok: true, data: namedLinks('member', links, companies.data, names) }
}

/** The companies the signed-in person reports to, as an employee or as someone who only reports expenses. */
export async function listEmploymentsForUser(
  service: SupabaseClient,
  userId: string,
): Promise<EmployeeLoginResult<Employment[]>> {
  const [employees, submitters] = await Promise.all([employeeLinksOf(service, userId), submitterLinksOf(service, userId)])
  if (!employees.ok) return employees
  if (!submitters.ok) return submitters
  return {
    ok: true,
    data: [...employees.data, ...submitters.data].sort((a, b) => a.company_name.localeCompare(b.company_name, 'sv')),
  }
}

/**
 * The signed-in person's link as an employee with this id, or null: the id
 * comes from the request, the owner check from the session. Every employee
 * door goes through this before it reads or writes anything. The link of
 * someone who only reports expenses is null here, so absence, worked time and
 * pay additions are closed to them without any of those doors asking.
 */
export async function resolveEmploymentForUser(
  service: SupabaseClient,
  userId: string,
  loginId: string,
): Promise<EmployeeLoginResult<ResolvedEmployment | null>> {
  const links = await employeeLinksOf(service, userId)
  if (!links.ok) return links
  const link = links.data.find((l) => l.id === loginId)
  return { ok: true, data: link ? { id: link.id, companyId: link.company_id, employeeId: link.person_id } : null }
}

/** As resolveEmploymentForUser, for the expense doors: either kind of link, or null. */
export async function resolveExpenseReporterForUser(
  service: SupabaseClient,
  userId: string,
  loginId: string,
): Promise<EmployeeLoginResult<ResolvedExpenseReporter | null>> {
  const employment = await resolveEmploymentForUser(service, userId, loginId)
  if (!employment.ok || employment.data) return employment
  const links = await submitterLinksOf(service, userId)
  if (!links.ok) return links
  const link = links.data.find((l) => l.id === loginId)
  return { ok: true, data: link ? { id: link.id, companyId: link.company_id, submitterId: link.person_id } : null }
}
