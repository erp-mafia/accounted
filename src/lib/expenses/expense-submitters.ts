/**
 * The people who may report expenses (utlägg) to a company without being
 * employed there: an association's members (expense_submitters, migration
 * 20261217172300). A name and an email address, never payroll data, and
 * never a company membership.
 *
 * Each has a login of their own (employee_logins.submitter_id), made,
 * accepted and ended exactly as an employee's is
 * (lib/salary/employee-logins.ts), and reports on the same page through the
 * same doors (./employee-expense-reports.ts). The report is approved and
 * booked as every other: the claim names no employee, so it is owed to them
 * by name on the account of the company's form (ownerSettlementAccount), the
 * way a claim a writer types for a member is.
 *
 * Offered to a form with members and no owners only (takesExpenseSubmitters
 * in ./payer.ts).
 *
 * The list is read on the member's own session (RLS); the writes run on the
 * service client after the route's write gate, since nobody's session writes
 * either table.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { normalizeEmail } from '@/lib/salary/employee-login-proof'
import {
  hasLoginAsOtherKind,
  issueLoginInvite,
  loginState,
  revokeLogin,
  type EmployeeLoginResult,
  type EmployeeLoginState,
  type IssuedLoginInvite,
} from '@/lib/salary/employee-logins'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { takesExpenseSubmitters } from './payer'

const log = createLogger('expenses/submitters')

/** A read or write the database refused: logged with its cause, answered without it. */
function failed(what: string, error: unknown, companyId: string): { ok: false; code: string } {
  log.error(`${what} failed`, toError(error), { company_id: companyId })
  return { ok: false, code: 'INTERNAL_ERROR' }
}

/** The table (42P01, PGRST205) or its column on employee_logins (42703) is not there yet. */
const NOT_MIGRATED = new Set(['42P01', 'PGRST205', '42703'])

/** A person on the list, with where their login stands. */
export interface ExpenseSubmitter {
  id: string
  name: string
  email: string
  /** none: the invite never went out, or ran into an error; they can be invited again. */
  state: EmployeeLoginState
}

/**
 * The people on the company's list, by name. The code is deployed before its
 * migration runs, and for those minutes nobody is on it.
 */
export async function listExpenseSubmitters(
  supabase: SupabaseClient,
  companyId: string,
  now: Date = new Date(),
): Promise<EmployeeLoginResult<ExpenseSubmitter[]>> {
  type Login = { submitter_id: string; accepted_at: string | null; token_expires_at: string | null }
  try {
    const [people, logins] = await Promise.all([
      fetchAllRows<{ id: string; name: string; email: string }>(({ from, to }) =>
        supabase
          .from('expense_submitters')
          .select('id, name, email')
          .eq('company_id', companyId)
          .is('removed_at', null)
          .order('name', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      ),
      fetchAllRows<Login>(({ from, to }) =>
        supabase
          .from('employee_logins')
          .select('submitter_id, accepted_at, token_expires_at')
          .eq('company_id', companyId)
          .not('submitter_id', 'is', null)
          .is('revoked_at', null)
          .order('id', { ascending: true })
          .range(from, to),
      ),
    ])
    const loginOf = new Map(logins.map((login) => [login.submitter_id, login]))
    return { ok: true, data: people.map((person) => ({ ...person, state: loginState(loginOf.get(person.id) ?? null, now) })) }
  } catch (error) {
    if (NOT_MIGRATED.has((error as { code?: string }).code ?? '')) return { ok: true, data: [] }
    return failed('reading the list', error, companyId)
  }
}

/**
 * Put a person on the list and invite them. The same address again is the
 * same person: refused while they are on the list, and put back on it, with
 * the name given now, when they had been removed. Two people on the list
 * never share a name, since what is owed to each is paid out by name.
 * Refused for an address with a login as an employee (hasLoginAsOtherKind).
 *
 * The person stays on the list when the invite is refused (the resend
 * cooldown, for someone removed and added within minutes): it is sent again
 * from there.
 */
export async function addExpenseSubmitter(
  service: SupabaseClient,
  args: { companyId: string; name: string; email: string; invitedBy: string },
): Promise<EmployeeLoginResult<IssuedLoginInvite>> {
  const name = args.name.trim()
  const email = normalizeEmail(args.email)
  if (!name || !email) return { ok: false, code: 'VALIDATION_ERROR' }

  const { data: company, error: companyError } = await service
    .from('companies')
    .select('entity_type')
    .eq('id', args.companyId)
    .maybeSingle()
  if (companyError) return failed('reading the company', companyError, args.companyId)
  if (!takesExpenseSubmitters((company as { entity_type: string | null } | null)?.entity_type)) {
    return { ok: false, code: 'EXPENSE_SUBMITTERS_NOT_OFFERED' }
  }
  // Before the list is touched: an employee has a login to send expenses in with.
  const asEmployee = await hasLoginAsOtherKind(service, { companyId: args.companyId, invitedAs: 'submitter', email })
  if (!asEmployee.ok) return asEmployee
  if (asEmployee.data) return { ok: false, code: 'EXPENSE_SUBMITTER_IS_EMPLOYEE' }

  const { data: known, error: readError } = await service
    .from('expense_submitters')
    .select('id, removed_at')
    .eq('company_id', args.companyId)
    .eq('email', email)
    .maybeSingle()
  if (readError) return failed('reading the address', readError, args.companyId)
  const before = known as { id: string; removed_at: string | null } | null
  if (before && before.removed_at === null) return { ok: false, code: 'EXPENSE_SUBMITTER_EMAIL_TAKEN' }

  const { data: listed, error } = before
    ? await service
        .from('expense_submitters')
        .update({ name, removed_at: null })
        .eq('id', before.id)
        .eq('company_id', args.companyId)
        .select('id')
        .single()
    : await service.from('expense_submitters').insert({ company_id: args.companyId, name, email }).select('id').single()
  if (error) {
    if (error.code !== '23505') return failed('adding a person', error, args.companyId)
    // The two unique keys: the address (someone added it a moment ago), or the name of another person on the list.
    const byEmail = (error.message ?? '').includes('expense_submitters_company_email_key')
    return { ok: false, code: byEmail ? 'EXPENSE_SUBMITTER_EMAIL_TAKEN' : 'EXPENSE_SUBMITTER_NAME_TAKEN' }
  }
  return issueLoginInvite(service, {
    companyId: args.companyId,
    person: { submitterId: (listed as { id: string }).id },
    email,
    invitedBy: args.invitedBy,
  })
}

/** Send a person on the list their invite again. */
export async function inviteExpenseSubmitter(
  service: SupabaseClient,
  args: { companyId: string; submitterId: string; invitedBy: string },
): Promise<EmployeeLoginResult<IssuedLoginInvite>> {
  const { data, error } = await service
    .from('expense_submitters')
    .select('email')
    .eq('id', args.submitterId)
    .eq('company_id', args.companyId)
    .is('removed_at', null)
    .maybeSingle()
  if (error) return failed('reading the person', error, args.companyId)
  if (!data) return { ok: false, code: 'EXPENSE_SUBMITTER_NOT_FOUND' }
  const { email } = data as { email: string }
  const asEmployee = await hasLoginAsOtherKind(service, { companyId: args.companyId, invitedAs: 'submitter', email })
  if (!asEmployee.ok) return asEmployee
  if (asEmployee.data) return { ok: false, code: 'EXPENSE_SUBMITTER_IS_EMPLOYEE' }
  return issueLoginInvite(service, {
    companyId: args.companyId,
    person: { submitterId: args.submitterId },
    email,
    invitedBy: args.invitedBy,
  })
}

/**
 * Take a person off the list: their login or waiting invite ends, and then
 * the row is marked removed. What they reported, and what they are owed,
 * stays.
 */
export async function removeExpenseSubmitter(
  service: SupabaseClient,
  args: { companyId: string; submitterId: string; removedBy: string },
): Promise<EmployeeLoginResult<{ id: string }>> {
  const { data: person, error: readError } = await service
    .from('expense_submitters')
    .select('id')
    .eq('id', args.submitterId)
    .eq('company_id', args.companyId)
    .is('removed_at', null)
    .maybeSingle()
  if (readError) return failed('reading the person', readError, args.companyId)
  if (!person) return { ok: false, code: 'EXPENSE_SUBMITTER_NOT_FOUND' }

  const revoked = await revokeLogin(service, {
    companyId: args.companyId,
    person: { submitterId: args.submitterId },
    revokedBy: args.removedBy,
  })
  // Nobody to sign out: the invite never went out.
  if (!revoked.ok && revoked.code !== 'EMPLOYEE_LOGIN_NOT_FOUND') return revoked

  const { error } = await service
    .from('expense_submitters')
    .update({ removed_at: new Date().toISOString() })
    .eq('id', args.submitterId)
    .eq('company_id', args.companyId)
  if (error) return failed('taking a person off the list', error, args.companyId)
  return { ok: true, data: { id: args.submitterId } }
}

/**
 * Who each of these reports is from, by report id, for the reports that name
 * no employee. Read on the member's session, also for a person who has been
 * removed since.
 */
export async function submittersOfReports(
  supabase: SupabaseClient,
  companyId: string,
  reportIds: string[],
): Promise<EmployeeLoginResult<Map<string, { id: string; name: string }>>> {
  if (reportIds.length === 0) return { ok: true, data: new Map() }
  const reports = await readInSlices<{ id: string; submitter_id: string | null }>(reportIds, (slice) =>
    supabase.from('employee_expense_reports').select('id, submitter_id').eq('company_id', companyId).in('id', slice),
  )
  if (reports.error) return failed('reading whose reports they are', reports.error, companyId)
  const ids = [...new Set(reports.data.map((report) => report.submitter_id).filter((id): id is string => id !== null))]
  const people = await readInSlices<{ id: string; name: string }>(ids, (slice) =>
    supabase.from('expense_submitters').select('id, name').eq('company_id', companyId).in('id', slice),
  )
  if (people.error) return failed('reading who reported', people.error, companyId)
  const byId = new Map(people.data.map((person) => [person.id, person]))
  const out = new Map<string, { id: string; name: string }>()
  for (const report of reports.data) {
    const person = report.submitter_id === null ? undefined : byId.get(report.submitter_id)
    if (person) out.set(report.id, person)
  }
  return { ok: true, data: out }
}
