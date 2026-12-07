/**
 * Unit tests for lib/salary/employee-logins.ts: the employee's own login.
 * The invite stores only the token's hash, a waiting invite is renewed in
 * place, accepting needs the invited email and claims the token once, and a
 * link is found only from the signed-in user id (one person never reaches
 * another's link, nor an archived company's).
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  acceptEmployeeLogin,
  getEmployeeLoginStatus,
  inviteEmployeeLogin,
  listEmploymentsForUser,
  loginState,
  resolveEmploymentForUser,
  revokeEmployeeLogin,
} from '@/lib/salary/employee-logins'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_COMPANY_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const EMPLOYEE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const OTHER_LOGIN_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMPLOYER_ID = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-07T10:00:00Z')

const employee = { id: EMPLOYEE_ID, email: ' Anna@Example.se ', first_name: 'Anna', last_name: 'Andersson', is_active: true }

let mock: ReturnType<typeof createQueuedMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  mock = createQueuedMockSupabase()
  client = mock.supabase as unknown as SupabaseClient
})

describe('loginState', () => {
  it('reads none, invited, expired and active', () => {
    expect(loginState(null, NOW)).toBe('none')
    expect(loginState({ accepted_at: '2026-12-01T00:00:00Z', token_expires_at: null }, NOW)).toBe('active')
    expect(loginState({ accepted_at: null, token_expires_at: '2026-12-08T00:00:00Z' }, NOW)).toBe('invited')
    expect(loginState({ accepted_at: null, token_expires_at: '2026-12-06T00:00:00Z' }, NOW)).toBe('expired')
  })
})

describe('getEmployeeLoginStatus', () => {
  it('answers EMPLOYEE_NOT_FOUND for an employee outside the company', async () => {
    mock.enqueue({ data: null })
    const result = await getEmployeeLoginStatus(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_NOT_FOUND' })
    expect(mock.findCalls('employees', 'eq')).toContainEqual(['company_id', COMPANY_ID])
  })

  it('reports a waiting invite with the card email normalized', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({
      data: {
        id: LOGIN_ID,
        email: 'anna@example.se',
        user_id: null,
        token_expires_at: '2026-12-08T00:00:00Z',
        accepted_at: null,
        invite_sent_at: '2026-12-07T09:00:00Z',
      },
    })
    const result = await getEmployeeLoginStatus(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, now: NOW })
    expect(result).toEqual({
      ok: true,
      data: {
        state: 'invited',
        email: 'anna@example.se',
        invited_at: '2026-12-07T09:00:00Z',
        expires_at: '2026-12-08T00:00:00Z',
        accepted_at: null,
        employee_email: 'anna@example.se',
        employee_active: true,
      },
    })
  })
})

describe('inviteEmployeeLogin', () => {
  it('refuses an employee without an email', async () => {
    mock.enqueue({ data: { ...employee, email: '  ' } })
    const result = await inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_EMAIL_MISSING' })
  })

  it('refuses an employee who was removed (inactive), before anything else', async () => {
    mock.enqueue({ data: { ...employee, is_active: false } })
    const result = await inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_EMPLOYEE_INACTIVE' })
    expect(mock.findCall('employee_logins', 'insert')).toBeUndefined()
  })

  it('refuses another mail within ten minutes of the last one, over every link the employee had', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({ data: null }) // no live link: the last one was revoked
    mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:51:00Z' } })
    const result = await inviteEmployeeLogin(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      invitedBy: EMPLOYER_ID,
      now: NOW,
    })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' })
    expect(mock.findCall('employee_logins', 'insert')).toBeUndefined()
    expect(mock.findCalls('employee_logins', 'order')).toContainEqual(['invite_sent_at', { ascending: false }])
  })

  it('sends again once ten minutes have passed', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({ data: { id: LOGIN_ID, accepted_at: null } })
    mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:50:00Z' } })
    mock.enqueue({ data: { id: LOGIN_ID } })
    const result = await inviteEmployeeLogin(client, {
      companyId: COMPANY_ID,
      employeeId: EMPLOYEE_ID,
      invitedBy: EMPLOYER_ID,
      now: NOW,
    })
    expect(result).toMatchObject({ ok: true, data: { loginId: LOGIN_ID } })
    const [payload] = mock.findCall('employee_logins', 'update') as [Record<string, unknown>]
    expect(payload.invite_sent_at).toBe(NOW.toISOString())
  })

  it('refuses an employee who already has a login', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({ data: { id: LOGIN_ID, accepted_at: '2026-12-01T00:00:00Z' } })
    const result = await inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_ALREADY_ACTIVE' })
  })

  it('stores only the hash of the token it returns, for the card email', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({ data: null })
    mock.enqueue({ data: null }) // never invited before
    mock.enqueue({ data: { id: LOGIN_ID } })
    const result = await inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.data.email).toBe('anna@example.se')
    const [payload] = mock.findCall('employee_logins', 'insert') as [Record<string, unknown>]
    expect(payload).toMatchObject({
      company_id: COMPANY_ID,
      employee_id: EMPLOYEE_ID,
      email: 'anna@example.se',
      invited_by: EMPLOYER_ID,
      token_hash: createHash('sha256').update(result.data.token).digest('hex'),
    })
    expect(JSON.stringify(payload)).not.toContain(result.data.token)
  })

  it('renews a waiting invite in place with a fresh token', async () => {
    mock.enqueue({ data: employee })
    mock.enqueue({ data: { id: LOGIN_ID, accepted_at: null } })
    mock.enqueue({ data: { invite_sent_at: '2026-12-01T09:00:00Z' } })
    mock.enqueue({ data: { id: LOGIN_ID } })
    const result = await inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID })
    expect(result).toMatchObject({ ok: true, data: { loginId: LOGIN_ID } })
    expect(mock.findCall('employee_logins', 'insert')).toBeUndefined()
    expect(mock.findCalls('employee_logins', 'is')).toContainEqual(['accepted_at', null])
  })

  describe('two invites at once', () => {
    const invite = () =>
      inviteEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, invitedBy: EMPLOYER_ID, now: NOW })

    it('renews a waiting invite only while its last mail is older than the cooldown, in the write itself', async () => {
      mock.enqueue({ data: employee })
      mock.enqueue({ data: { id: LOGIN_ID, accepted_at: null } })
      mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:00:00Z' } })
      mock.enqueue({ data: { id: LOGIN_ID } })
      expect(await invite()).toMatchObject({ ok: true, data: { loginId: LOGIN_ID } })
      expect(mock.findCalls('employee_logins', 'lte')).toEqual([['invite_sent_at', '2026-12-07T09:50:00.000Z']])
    })

    it('the renewal that finds the other one done changes nothing and answers the cooldown', async () => {
      mock.enqueue({ data: employee })
      mock.enqueue({ data: { id: LOGIN_ID, accepted_at: null } })
      mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:00:00Z' } }) // read before the other invite wrote
      mock.enqueue({ data: null }) // the conditional update matches nothing
      mock.enqueue({ data: { invite_sent_at: NOW.toISOString() } }) // the other invite's mail
      expect(await invite()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' })
    })

    it('the first invite that loses the insert to the one-live-link index answers the cooldown', async () => {
      mock.enqueue({ data: employee })
      mock.enqueue({ data: null }) // no live link when read
      mock.enqueue({ data: null }) // never invited before
      mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate key' } })
      mock.enqueue({ data: { invite_sent_at: NOW.toISOString() } })
      expect(await invite()).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_COOLDOWN' })
    })

    it('a waiting invite accepted or revoked under the renewal still answers CONFLICT', async () => {
      mock.enqueue({ data: employee })
      mock.enqueue({ data: { id: LOGIN_ID, accepted_at: null } })
      mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:00:00Z' } })
      mock.enqueue({ data: null })
      mock.enqueue({ data: { invite_sent_at: '2026-12-07T09:00:00Z' } }) // no new mail since
      expect(await invite()).toEqual({ ok: false, code: 'CONFLICT' })
    })
  })
})

describe('revokeEmployeeLogin', () => {
  it('answers EMPLOYEE_LOGIN_NOT_FOUND when there is nothing live', async () => {
    mock.enqueue({ data: null })
    const result = await revokeEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, revokedBy: EMPLOYER_ID })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_NOT_FOUND' })
  })

  it('clears the token as it revokes', async () => {
    mock.enqueue({ data: { id: LOGIN_ID } })
    const result = await revokeEmployeeLogin(client, { companyId: COMPANY_ID, employeeId: EMPLOYEE_ID, revokedBy: EMPLOYER_ID })
    expect(result).toEqual({ ok: true, data: { loginId: LOGIN_ID } })
    const [payload] = mock.findCall('employee_logins', 'update') as [Record<string, unknown>]
    expect(payload).toMatchObject({ revoked_by: EMPLOYER_ID, token_hash: null, token_expires_at: null })
  })
})

describe('acceptEmployeeLogin', () => {
  const TOKEN = 'gnubok_inv_test-token'
  const invite = { id: LOGIN_ID, company_id: COMPANY_ID, email: 'anna@example.se', token_expires_at: '2026-12-08T00:00:00Z' }

  it('answers EMPLOYEE_LOGIN_INVITE_INVALID for an unknown or used token', async () => {
    mock.enqueue({ data: null })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'anna@example.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' })
    expect(mock.findCalls('employee_logins', 'eq')).toContainEqual([
      'token_hash',
      createHash('sha256').update(TOKEN).digest('hex'),
    ])
  })

  it('answers EMPLOYEE_LOGIN_INVITE_INVALID for an archived company', async () => {
    mock.enqueue({ data: invite })
    mock.enqueue({ data: null })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'anna@example.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' })
  })

  it('answers EMPLOYEE_LOGIN_INVITE_EXPIRED once the link ran out', async () => {
    mock.enqueue({ data: { ...invite, token_expires_at: '2026-12-07T09:59:59Z' } })
    mock.enqueue({ data: { id: COMPANY_ID } })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'anna@example.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_EXPIRED' })
  })

  it('refuses another email and claims nothing', async () => {
    mock.enqueue({ data: invite })
    mock.enqueue({ data: { id: COMPANY_ID } })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'someone@else.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_WRONG_EMAIL' })
    expect(mock.findCall('employee_logins', 'update')).toBeUndefined()
  })

  it('binds the signed-in account and clears the token, matching the email case-insensitively', async () => {
    mock.enqueue({ data: invite })
    mock.enqueue({ data: { id: COMPANY_ID } })
    mock.enqueue({ data: { id: LOGIN_ID, company_id: COMPANY_ID } })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'Anna@Example.SE', now: NOW })
    expect(result).toEqual({ ok: true, data: { loginId: LOGIN_ID, companyId: COMPANY_ID } })
    const [payload] = mock.findCall('employee_logins', 'update') as [Record<string, unknown>]
    expect(payload).toMatchObject({ user_id: USER_ID, token_hash: null, token_expires_at: null })
  })

  it('answers EMPLOYEE_LOGIN_USER_TAKEN when the account already holds another employee of the company', async () => {
    mock.enqueue({ data: invite })
    mock.enqueue({ data: { id: COMPANY_ID } })
    mock.enqueue({ data: null, error: { code: '23505', message: 'duplicate key' } })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'anna@example.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_USER_TAKEN' })
  })

  it('answers EMPLOYEE_LOGIN_INVITE_INVALID when a concurrent accept took the token first', async () => {
    mock.enqueue({ data: invite })
    mock.enqueue({ data: { id: COMPANY_ID } })
    mock.enqueue({ data: null })
    const result = await acceptEmployeeLogin(client, { token: TOKEN, userId: USER_ID, userEmail: 'anna@example.se', now: NOW })
    expect(result).toEqual({ ok: false, code: 'EMPLOYEE_LOGIN_INVITE_INVALID' })
  })
})

describe('resolveEmploymentForUser', () => {
  it('finds the link only among the live links of the signed-in user', async () => {
    mock.enqueue({ data: [{ id: LOGIN_ID, company_id: COMPANY_ID, employee_id: EMPLOYEE_ID }] })
    mock.enqueue({ data: [{ id: COMPANY_ID, name: 'Exempel AB' }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, company_id: COMPANY_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const own = await resolveEmploymentForUser(client, USER_ID, LOGIN_ID)
    expect(own).toEqual({ ok: true, data: { id: LOGIN_ID, companyId: COMPANY_ID, employeeId: EMPLOYEE_ID } })
    expect(mock.findCalls('employee_logins', 'eq')).toContainEqual(['user_id', USER_ID])
    expect(mock.findCalls('employee_logins', 'is')).toContainEqual(['revoked_at', null])
    expect(mock.findCalls('employees', 'eq')).toContainEqual(['is_active', true])
  })

  it('answers null for a link to an employee who was removed (inactive)', async () => {
    mock.enqueue({ data: [{ id: LOGIN_ID, company_id: COMPANY_ID, employee_id: EMPLOYEE_ID }] })
    mock.enqueue({ data: [{ id: COMPANY_ID, name: 'Exempel AB' }] })
    mock.enqueue({ data: [] }) // the active-employee read finds nobody
    expect(await resolveEmploymentForUser(client, USER_ID, LOGIN_ID)).toEqual({ ok: true, data: null })
  })

  it('answers null for the link id of another person', async () => {
    mock.enqueue({ data: [{ id: LOGIN_ID, company_id: COMPANY_ID, employee_id: EMPLOYEE_ID }] })
    mock.enqueue({ data: [{ id: COMPANY_ID, name: 'Exempel AB' }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, company_id: COMPANY_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    expect(await resolveEmploymentForUser(client, USER_ID, OTHER_LOGIN_ID)).toEqual({ ok: true, data: null })
  })

  it('answers null for a link in an archived company', async () => {
    mock.enqueue({ data: [{ id: LOGIN_ID, company_id: OTHER_COMPANY_ID, employee_id: EMPLOYEE_ID }] })
    mock.enqueue({ data: [] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, company_id: OTHER_COMPANY_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    expect(await resolveEmploymentForUser(client, USER_ID, LOGIN_ID)).toEqual({ ok: true, data: null })
  })
})

describe('listEmploymentsForUser', () => {
  it('names each employer and the employee row, nothing more', async () => {
    mock.enqueue({ data: [{ id: LOGIN_ID, company_id: COMPANY_ID, employee_id: EMPLOYEE_ID }] })
    mock.enqueue({ data: [{ id: COMPANY_ID, name: 'Exempel AB' }] })
    mock.enqueue({ data: [{ id: EMPLOYEE_ID, company_id: COMPANY_ID, first_name: 'Anna', last_name: 'Andersson' }] })
    const result = await listEmploymentsForUser(client, USER_ID)
    expect(result).toEqual({
      ok: true,
      data: [
        {
          id: LOGIN_ID,
          company_id: COMPANY_ID,
          company_name: 'Exempel AB',
          employee_id: EMPLOYEE_ID,
          employee_name: 'Anna Andersson',
        },
      ],
    })
  })

  it('answers an empty list for a person without links', async () => {
    mock.enqueue({ data: [] })
    expect(await listEmploymentsForUser(client, USER_ID)).toEqual({ ok: true, data: [] })
  })
})
