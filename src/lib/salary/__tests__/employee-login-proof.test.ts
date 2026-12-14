/**
 * Unit tests for lib/salary/employee-login-proof.ts: whether a signed-in
 * account is the employee an invite is for. The invited email proves it, and
 * so does a proven BankID identity with the employee's personnummer; a
 * pending identity or another person's number does not, and a number that
 * could not be read is never answered as a number that differs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

// Every line the module logs: the test environment prints errors only, and
// what a warning carries is asserted here.
const logged = vi.hoisted(() => [] as { level: string; message: string; args: unknown[] }[])
vi.mock('@/lib/logger', () => {
  const at =
    (level: string) =>
    (message: string, ...args: unknown[]) => {
      logged.push({ level, message, args })
    }
  const logger = { info: at('info'), warn: at('warn'), error: at('error'), child: (): unknown => logger }
  return { createLogger: () => logger }
})

import { encryptPersonalNumberForStorage } from '@/lib/auth/bankid'
import { encryptPersonnummer } from '@/lib/salary/personnummer'
import {
  employeeLoginProof,
  normalizeEmail,
  openEmployeePersonalNumber,
  proveEmployeeInvite,
  provenBankIdPersonalNumber,
  readProvenBankIdPersonalNumber,
} from '@/lib/salary/employee-login-proof'

// Skatteverket's published test identities (TEST_IDENTITIES in scripts/checks/identity-in-tests.mjs).
const PERSONNUMMER = '199001012385'
const SAMORDNINGSNUMMER = '197801862397'
/** Another person with the same last four digits; not a valid number. */
const SAME_LAST4 = '199006152385'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const VERIFIED_AT = '2026-12-01T08:00:00Z'

const identity = (personalNumber: string, verifiedAt: string | null = VERIFIED_AT) => ({
  email_verified_at: verifiedAt,
  personal_number_enc: encryptPersonalNumberForStorage(personalNumber),
})

/** The warnings the proof module itself logged (the personnummer module logs its own). */
const proofWarnings = () => logged.filter((l) => l.level === 'warn' && /could not be opened|was not found/.test(l.message))

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  logged.length = 0
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
  vi.stubEnv('BANKID_ENCRYPTION_KEY', 'a'.repeat(64))
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('normalizeEmail', () => {
  it('trims and lower-cases, and reads an empty value as none', () => {
    expect(normalizeEmail(' Anna@Example.SE ')).toBe('anna@example.se')
    expect(normalizeEmail('   ')).toBeNull()
    expect(normalizeEmail(null)).toBeNull()
    expect(normalizeEmail(undefined)).toBeNull()
  })
})

describe('provenBankIdPersonalNumber', () => {
  it('opens the number of a proven identity as 12 digits', () => {
    expect(provenBankIdPersonalNumber(identity(PERSONNUMMER))).toBe(PERSONNUMMER)
  })

  it('brings a number stored with a separator to the same 12 digits', () => {
    expect(provenBankIdPersonalNumber(identity('19900101-2385'))).toBe(PERSONNUMMER)
  })

  it('answers null for a pending identity: an unconfirmed signup proves nothing', () => {
    expect(provenBankIdPersonalNumber(identity(PERSONNUMMER, null))).toBeNull()
  })

  it('answers null without an identity', () => {
    expect(provenBankIdPersonalNumber(null)).toBeNull()
    expect(provenBankIdPersonalNumber(undefined)).toBeNull()
  })

  it('answers null for a stored value that cannot be opened or is not a personnummer', () => {
    expect(provenBankIdPersonalNumber({ email_verified_at: VERIFIED_AT, personal_number_enc: '\\x00ff' })).toBeNull()
    expect(provenBankIdPersonalNumber({ email_verified_at: VERIFIED_AT, personal_number_enc: null })).toBeNull()
    expect(provenBankIdPersonalNumber(identity('12345'))).toBeNull()
  })

  it('answers null when the BankID key is not configured, with a warning', () => {
    const stored = identity(PERSONNUMMER)
    vi.stubEnv('BANKID_ENCRYPTION_KEY', '')
    expect(provenBankIdPersonalNumber(stored)).toBeNull()
    expect(proofWarnings()).toHaveLength(1)
    expect(JSON.stringify(logged)).not.toContain(PERSONNUMMER)
  })
})

describe('readProvenBankIdPersonalNumber', () => {
  it('reads the identity of the given user id only', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER) })
    expect(await readProvenBankIdPersonalNumber(client, USER_ID)).toEqual({ ok: true, data: PERSONNUMMER })
    expect(mock.findCalls('bankid_identities', 'eq')).toEqual([['user_id', USER_ID]])
  })

  it('answers null for an account without an identity and for a pending one', async () => {
    mock.enqueue({ data: null })
    expect(await readProvenBankIdPersonalNumber(client, USER_ID)).toEqual({ ok: true, data: null })
    mock.enqueue({ data: identity(PERSONNUMMER, null) })
    expect(await readProvenBankIdPersonalNumber(client, USER_ID)).toEqual({ ok: true, data: null })
  })

  it('answers INTERNAL_ERROR when the read fails', async () => {
    mock.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await readProvenBankIdPersonalNumber(client, USER_ID)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})

describe('openEmployeePersonalNumber', () => {
  it('opens a sealed number as 12 digits', () => {
    expect(openEmployeePersonalNumber(encryptPersonnummer(PERSONNUMMER))).toEqual({ ok: true, data: PERSONNUMMER })
  })

  it('reads a number stored as plain 12 digits, from before sealing', () => {
    expect(openEmployeePersonalNumber(PERSONNUMMER)).toEqual({ ok: true, data: PERSONNUMMER })
  })

  it('brings a number sealed with a separator to the same 12 digits', () => {
    expect(openEmployeePersonalNumber(encryptPersonnummer('19900101-2385'))).toEqual({ ok: true, data: PERSONNUMMER })
  })

  it('opens a samordningsnummer the same way', () => {
    expect(openEmployeePersonalNumber(encryptPersonnummer(SAMORDNINGSNUMMER))).toEqual({
      ok: true,
      data: SAMORDNINGSNUMMER,
    })
  })

  it('answers INTERNAL_ERROR for a value that will not open, and logs the reason without the value', () => {
    const stored = 'not-a-sealed-value'
    expect(openEmployeePersonalNumber(stored)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    const [warning] = proofWarnings()
    expect(warning.args).toEqual([{ reason: expect.any(String) }])
    expect((warning.args[0] as { reason: string }).reason).not.toBe('')
    expect(JSON.stringify(logged)).not.toContain(stored)
  })

  it('answers INTERNAL_ERROR for a missing value and for one that is no personnummer once opened', () => {
    expect(openEmployeePersonalNumber(null)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(openEmployeePersonalNumber('')).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(openEmployeePersonalNumber(encryptPersonnummer('12345'))).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(proofWarnings().map((w) => (w.args[0] as { reason: string }).reason)).toEqual([
      'the employee has no stored personnummer',
      'the employee has no stored personnummer',
      'the opened value is not a personnummer',
    ])
    expect(JSON.stringify(logged)).not.toContain('12345')
  })

  it('answers PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED on a deployment without the key', () => {
    const sealed = encryptPersonnummer(PERSONNUMMER)
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', '')
    expect(openEmployeePersonalNumber(sealed)).toEqual({ ok: false, code: 'PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED' })
  })
})

describe('employeeLoginProof', () => {
  const invite = { email: 'anna@example.se', employeePersonalNumber: PERSONNUMMER }

  it('is proven by the invited email, whatever its case', () => {
    expect(employeeLoginProof({ email: ' Anna@Example.SE ', bankIdPersonalNumber: null }, invite)).toBe('email')
  })

  it('is not proven by another email, or by none', () => {
    expect(employeeLoginProof({ email: 'someone@else.example', bankIdPersonalNumber: null }, invite)).toBeNull()
    expect(employeeLoginProof({ email: null, bankIdPersonalNumber: null }, invite)).toBeNull()
    expect(employeeLoginProof({ email: '', bankIdPersonalNumber: null }, { ...invite, email: '' })).toBeNull()
  })

  it('is proven by a BankID identity with the personnummer of the employee', () => {
    expect(employeeLoginProof({ email: 'someone@else.example', bankIdPersonalNumber: PERSONNUMMER }, invite)).toBe(
      'bankid',
    )
  })

  it('compares both numbers as 12 digits, whatever separator either was written with', () => {
    expect(
      employeeLoginProof(
        { email: null, bankIdPersonalNumber: '19900101-2385' },
        { email: 'anna@example.se', employeePersonalNumber: PERSONNUMMER },
      ),
    ).toBe('bankid')
    expect(
      employeeLoginProof(
        { email: null, bankIdPersonalNumber: PERSONNUMMER },
        { email: 'anna@example.se', employeePersonalNumber: '19900101-2385' },
      ),
    ).toBe('bankid')
  })

  it('is proven for a samordningsnummer the same way', () => {
    expect(
      employeeLoginProof(
        { email: null, bankIdPersonalNumber: SAMORDNINGSNUMMER },
        { email: 'anna@example.se', employeePersonalNumber: SAMORDNINGSNUMMER },
      ),
    ).toBe('bankid')
    expect(
      employeeLoginProof(
        { email: null, bankIdPersonalNumber: SAMORDNINGSNUMMER },
        { email: 'anna@example.se', employeePersonalNumber: PERSONNUMMER },
      ),
    ).toBeNull()
  })

  it('is not proven by the number of another person, the same last four digits included', () => {
    expect(employeeLoginProof({ email: 'someone@else.example', bankIdPersonalNumber: SAME_LAST4 }, invite)).toBeNull()
  })

  it('is not proven by a pending identity', () => {
    const pending = provenBankIdPersonalNumber(identity(PERSONNUMMER, null))
    expect(employeeLoginProof({ email: 'someone@else.example', bankIdPersonalNumber: pending }, invite)).toBeNull()
  })

  it('is not proven when either number is missing or is no personnummer', () => {
    const account = { email: 'someone@else.example', bankIdPersonalNumber: PERSONNUMMER }
    expect(employeeLoginProof(account, { email: 'anna@example.se', employeePersonalNumber: null })).toBeNull()
    expect(employeeLoginProof(account, { email: 'anna@example.se', employeePersonalNumber: '12345' })).toBeNull()
    expect(employeeLoginProof({ ...account, bankIdPersonalNumber: '12345' }, invite)).toBeNull()
  })

  it('names the email when both prove it', () => {
    expect(employeeLoginProof({ email: 'anna@example.se', bankIdPersonalNumber: PERSONNUMMER }, invite)).toBe('email')
  })
})

describe('proveEmployeeInvite', () => {
  const invite = { company_id: COMPANY_ID, employee_id: EMPLOYEE_ID, email: 'anna@example.se' }
  const prove = (email: string | null = 'someone@else.example') =>
    proveEmployeeInvite(client, { userId: USER_ID, email }, invite)

  it('is proven by the invited email without reading the identity or the employee', async () => {
    expect(await prove('Anna@Example.se')).toEqual({ ok: true, data: 'email' })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('answers EMPLOYEE_LOGIN_WRONG_EMAIL for another email and no BankID identity, without reading the employee', async () => {
    mock.enqueue({ data: null })
    expect(await prove()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' })
    expect(mock.findCall('employees', 'select')).toBeUndefined()
  })

  it('answers EMPLOYEE_LOGIN_WRONG_EMAIL for a pending identity and for one that cannot be opened', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER, null) })
    expect(await prove()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' })
    mock.enqueue({ data: { email_verified_at: VERIFIED_AT, personal_number_enc: '\\x00ff' } })
    expect(await prove()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' })
    expect(mock.findCall('employees', 'select')).toBeUndefined()
  })

  it('is proven by a BankID identity with the personnummer of the employee of the invite', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER) })
    mock.enqueue({ data: { personnummer: encryptPersonnummer(PERSONNUMMER) } })
    expect(await prove()).toEqual({ ok: true, data: 'bankid' })
    expect(mock.findCalls('employees', 'eq')).toEqual([
      ['id', EMPLOYEE_ID],
      ['company_id', COMPANY_ID],
    ])
  })

  it('answers EMPLOYEE_LOGIN_WRONG_PERSON only when both numbers were read and differ', async () => {
    mock.enqueue({ data: identity(SAME_LAST4) })
    mock.enqueue({ data: { personnummer: encryptPersonnummer(PERSONNUMMER) } })
    expect(await prove()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_PERSON' })
    expect(proofWarnings()).toEqual([])
  })

  it('answers INTERNAL_ERROR, not another person, when the employee row is missing', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER) })
    mock.enqueue({ data: null })
    expect(await prove()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    const [warning] = proofWarnings()
    expect(warning.args).toEqual([
      {
        reason: 'no employees row for the invite',
        companyId: COMPANY_ID,
        entityType: 'employee',
        entityId: EMPLOYEE_ID,
      },
    ])
    expect(JSON.stringify(logged)).not.toContain(PERSONNUMMER)
  })

  it('answers INTERNAL_ERROR, not another person, when the employee number will not open', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER) })
    mock.enqueue({ data: { personnummer: 'not-a-sealed-value' } })
    expect(await prove()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(proofWarnings()).toHaveLength(1)
    expect(JSON.stringify(logged)).not.toContain('not-a-sealed-value')
    expect(JSON.stringify(logged)).not.toContain(PERSONNUMMER)
  })

  it('answers PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED, not another person, without the personnummer key', async () => {
    mock.enqueue({ data: identity(PERSONNUMMER) })
    mock.enqueue({ data: { personnummer: encryptPersonnummer(PERSONNUMMER) } })
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('PERSONNUMMER_ENCRYPTION_KEY', '')
    expect(await prove()).toEqual({ ok: false, code: 'PERSONNUMMER_ENCRYPTION_NOT_CONFIGURED' })
  })

  it('answers INTERNAL_ERROR when the identity or the employee cannot be read', async () => {
    mock.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await prove()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    mock.enqueue({ data: identity(PERSONNUMMER) })
    mock.enqueue({ data: null, error: { code: '57014', message: 'timeout' } })
    expect(await prove()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })
})
