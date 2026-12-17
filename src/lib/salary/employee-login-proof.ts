/**
 * Whether a signed-in account is the employee an invite is for
 * (employee_logins, lib/salary/employee-logins.ts). The one definition the
 * door that hands an invite to an account asks: employeeLoginProof, and
 * proveEmployeeInvite, which reads what the proof needs and answers the
 * refusal.
 *
 * Two proofs, and either is enough:
 *   email   the account's email is the address the invite went to;
 *   bankid  the account holds a proven BankID identity (bankid_identities
 *           with email_verified_at set) whose personnummer is the employee's.
 * A person who is not employed and only reports expenses (expense_submitters)
 * has no personnummer in the company, so for them only the email is.
 *
 * A pending BankID identity (a signup whose address was never confirmed)
 * proves nothing. Both personnummer are brought to the 12-digit form
 * (YYYYMMDDNNNN, a samordningsnummer included) and compared through
 * hashPersonalNumber, the hash a BankID identity is stored and found by.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptStoredPersonalNumber, hashPersonalNumber } from '@/lib/auth/bankid'
import { createLogger } from '@/lib/logger'
import { decryptPersonnummer, PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED } from './personnummer'
import { expandPersonnummerTo12 } from './personnummer-format'
import type { EmployeeLoginResult } from './employee-logins'

const logger = createLogger('salary/employee-login-proof')

/** What a failed open logs: why it failed, never the value. */
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** How an account proved it is the invited employee. */
export type EmployeeLoginProof = 'email' | 'bankid'

/** The columns of an account's bankid_identities row the proof reads. */
export interface StoredBankIdIdentity {
  email_verified_at: string | null
  personal_number_enc: unknown
}

/** An email address as employee_logins stores it: trimmed and lower case, null when empty. */
export function normalizeEmail(email: string | null | undefined): string | null {
  const trimmed = (email ?? '').trim().toLowerCase()
  return trimmed === '' ? null : trimmed
}

/**
 * The personnummer a BankID identity proves, as 12 digits, or null: no
 * identity, a pending one, or one whose stored number cannot be opened or is
 * not a personnummer.
 */
export function provenBankIdPersonalNumber(identity: StoredBankIdIdentity | null | undefined): string | null {
  if (!identity?.email_verified_at || !identity.personal_number_enc) return null
  try {
    return expandPersonnummerTo12(decryptStoredPersonalNumber(identity.personal_number_enc as string))
  } catch (err) {
    logger.warn('a BankID identity could not be opened: it proves nothing', { reason: reasonOf(err) })
    return null
  }
}

/** The proven BankID personnummer of an account (provenBankIdPersonalNumber), read on the service client. */
export async function readProvenBankIdPersonalNumber(
  service: SupabaseClient,
  userId: string,
): Promise<EmployeeLoginResult<string | null>> {
  const { data, error } = await service
    .from('bankid_identities')
    .select('email_verified_at, personal_number_enc')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  return { ok: true, data: provenBankIdPersonalNumber(data as StoredBankIdIdentity | null) }
}

/**
 * employees.personnummer opened to 12 digits. The stored value is sealed, or
 * a plain 12 digits on a row from before sealing (decryptPersonnummer reads
 * both).
 *
 * A number that could not be read is never a number that differs: a
 * deployment without the personnummer key answers
 * PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED, and a value that is missing, will
 * not open or is not a personnummer once opened answers INTERNAL_ERROR, with
 * the reason logged and never the value.
 */
export function openEmployeePersonalNumber(stored: string | null | undefined): EmployeeLoginResult<string> {
  let reason = 'the employee has no stored personnummer'
  if (stored) {
    try {
      const opened = expandPersonnummerTo12(decryptPersonnummer(stored))
      if (opened) return { ok: true, data: opened }
      reason = 'the opened value is not a personnummer'
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED) {
        return { ok: false, code: PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED }
      }
      reason = reasonOf(err)
    }
  }
  logger.warn('an employee personnummer could not be opened: no BankID identity can be compared with it', { reason })
  return { ok: false, code: 'INTERNAL_ERROR' }
}

/** Two 12-digit personnummer are the same person's when their hashes are equal. */
function samePersonalNumber(a: string, b: string): boolean {
  return hashPersonalNumber(a) === hashPersonalNumber(b)
}

/**
 * How the account proves it may take the invite, or null when it does not.
 *
 * `bankIdPersonalNumber` is the account's proven BankID personnummer
 * (provenBankIdPersonalNumber), null without one. `employeePersonalNumber`
 * is the employee's personnummer, opened (openEmployeePersonalNumber). A
 * caller that has not read one of them passes null, and that proof is then
 * not given.
 */
export function employeeLoginProof(
  account: { email: string | null | undefined; bankIdPersonalNumber: string | null },
  invite: { email: string | null | undefined; employeePersonalNumber: string | null },
): EmployeeLoginProof | null {
  const accountEmail = normalizeEmail(account.email)
  if (accountEmail !== null && accountEmail === normalizeEmail(invite.email)) return 'email'

  const own = account.bankIdPersonalNumber ? expandPersonnummerTo12(account.bankIdPersonalNumber) : null
  const employee = invite.employeePersonalNumber ? expandPersonnummerTo12(invite.employeePersonalNumber) : null
  if (own && employee && samePersonalNumber(own, employee)) return 'bankid'
  return null
}

/**
 * Whether the account may take the invite (employeeLoginProof), with the
 * refusal when it may not. The BankID identity and the employee's
 * personnummer are read only when the email did not prove it.
 *
 * The refusals say what is known and nothing more:
 *   EXPENSE_SUBMITTER_WRONG_EMAIL  another email, on the invite of a person
 *                                who is not employed;
 *   EMPLOYEE_LOGIN_WRONG_EMAIL   the account has no proven BankID identity
 *                                and another email;
 *   EMPLOYEE_LOGIN_WRONG_PERSON  both personnummer were read and they
 *                                differ, and the email is another too;
 *   otherwise the employee's number could not be read (the row is gone, the
 *   value will not open, the key is not configured): the answer is
 *   openEmployeePersonalNumber's, never that the person is the wrong one.
 */
export async function proveEmployeeInvite(
  service: SupabaseClient,
  account: { userId: string; email: string | null | undefined },
  invite: { company_id: string; employee_id: string | null; email: string },
): Promise<EmployeeLoginResult<EmployeeLoginProof>> {
  const byEmail = employeeLoginProof(
    { email: account.email, bankIdPersonalNumber: null },
    { email: invite.email, employeePersonalNumber: null },
  )
  if (byEmail) return { ok: true, data: byEmail }
  // Not an employee's invite: the company holds no personnummer to compare with.
  if (invite.employee_id === null) return { ok: false, code: 'EXPENSE_SUBMITTER_WRONG_EMAIL' }

  const own = await readProvenBankIdPersonalNumber(service, account.userId)
  if (!own.ok) return own
  if (!own.data) return { ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' }

  const { data: employee, error } = await service
    .from('employees')
    .select('personnummer')
    .eq('id', invite.employee_id)
    .eq('company_id', invite.company_id)
    .maybeSingle()
  if (error) return { ok: false, code: 'INTERNAL_ERROR' }
  if (!employee) {
    logger.warn('the employee of an invite was not found: no BankID identity can be compared with it', {
      reason: 'no employees row for the invite',
      companyId: invite.company_id,
      entityType: 'employee',
      entityId: invite.employee_id,
    })
    return { ok: false, code: 'INTERNAL_ERROR' }
  }
  const opened = openEmployeePersonalNumber((employee as { personnummer: string | null }).personnummer)
  if (!opened.ok) return opened

  const proof = employeeLoginProof(
    { email: account.email, bankIdPersonalNumber: own.data },
    { email: invite.email, employeePersonalNumber: opened.data },
  )
  return proof ? { ok: true, data: proof } : { ok: false, code: 'EMPLOYEE_LOGIN_WRONG_PERSON' }
}
