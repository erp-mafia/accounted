/**
 * Unit tests for lib/expenses/expense-submitters.ts: the people who report
 * expenses without being employed. Only an association has them; the same
 * address is the same person; two people on the list never share a name; a
 * removed person's login ends before the list lets them go; and every read
 * and write is pinned to the company.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  addExpenseSubmitter,
  inviteExpenseSubmitter,
  listExpenseSubmitters,
  removeExpenseSubmitter,
  submittersOfReports,
} from '../expense-submitters'
import { takesExpenseSubmitters } from '../payer'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERSON_ID = '99999999-9999-4999-8999-999999999999'
const LOGIN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const NOW = new Date('2026-12-17T10:00:00Z')

let mock: ReturnType<typeof createTableMockSupabase>
let client: SupabaseClient

beforeEach(() => {
  mock = createTableMockSupabase({ companies: { data: { entity_type: 'ideell_forening' } } })
  client = mock.supabase as unknown as SupabaseClient
})

const add = (overrides: Partial<{ name: string; email: string }> = {}) =>
  addExpenseSubmitter(client, { companyId: COMPANY_ID, name: ' Mia Medlem ', email: ' Mia@Example.se ', invitedBy: USER_ID, ...overrides })

describe('takesExpenseSubmitters', () => {
  it('is for a form with members and no owners', () => {
    for (const form of ['ideell_forening', 'ekonomisk_forening', 'bostadsrattsforening']) {
      expect(takesExpenseSubmitters(form), form).toBe(true)
    }
    for (const form of ['aktiebolag', 'enskild_firma', 'handelsbolag', null, undefined, 'okänd']) {
      expect(takesExpenseSubmitters(form), String(form)).toBe(false)
    }
  })
})

describe('listExpenseSubmitters', () => {
  it('lists who is on the list with where each login stands', async () => {
    mock.setTable('expense_submitters', {
      data: [
        { id: 'p1', name: 'Anna', email: 'anna@example.se' },
        { id: 'p2', name: 'Bo', email: 'bo@example.se' },
        { id: 'p3', name: 'Cia', email: 'cia@example.se' },
        { id: 'p4', name: 'Dan', email: 'dan@example.se' },
      ],
    })
    mock.setTable('employee_logins', {
      data: [
        { submitter_id: 'p1', accepted_at: '2026-12-01T08:00:00Z', token_expires_at: null },
        { submitter_id: 'p2', accepted_at: null, token_expires_at: '2026-12-18T10:00:00Z' },
        { submitter_id: 'p3', accepted_at: null, token_expires_at: '2026-12-16T10:00:00Z' },
      ],
    })
    const result = await listExpenseSubmitters(client, COMPANY_ID, NOW)
    expect(result.ok && result.data.map((person) => [person.name, person.state])).toEqual([
      ['Anna', 'active'],
      ['Bo', 'invited'],
      ['Cia', 'expired'],
      ['Dan', 'none'],
    ])
    expect(mock.findCalls('expense_submitters', 'eq')).toEqual([['company_id', COMPANY_ID]])
    expect(mock.findCalls('expense_submitters', 'is')).toEqual([['removed_at', null]])
    expect(mock.findCalls('employee_logins', 'eq')).toEqual([['company_id', COMPANY_ID]])
  })

  it('a failed read answers INTERNAL_ERROR, never an empty list', async () => {
    mock.setTable('expense_submitters', { data: null, error: { message: 'boom' } })
    expect(await listExpenseSubmitters(client, COMPANY_ID, NOW)).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
  })

  it.each(['42P01', 'PGRST205', '42703'])('is empty before the migration has run (%s)', async (code) => {
    mock.setTable('expense_submitters', { data: null, error: { code, message: 'not there' } })
    expect(await listExpenseSubmitters(client, COMPANY_ID, NOW)).toEqual({ ok: true, data: [] })
  })
})

describe('addExpenseSubmitter', () => {
  it('puts a new person on the list and gives them an invite, with the address as it is signed in with', async () => {
    mock.setTable('expense_submitters', [{ data: null }, { data: { id: PERSON_ID } }])
    // No login as an employee, no live link, never invited, the new link.
    mock.setTable('employee_logins', [{ data: [] }, { data: null }, { data: null }, { data: { id: LOGIN_ID } }])
    const result = await add()
    expect(result).toMatchObject({ ok: true, data: { loginId: LOGIN_ID, email: 'mia@example.se' } })
    expect(mock.payloads('expense_submitters', 'insert')).toEqual([
      { company_id: COMPANY_ID, name: 'Mia Medlem', email: 'mia@example.se' },
    ])
    const [login] = mock.payloads('employee_logins', 'insert') as Array<Record<string, unknown>>
    expect(login).toMatchObject({ company_id: COMPANY_ID, submitter_id: PERSON_ID, email: 'mia@example.se', invited_by: USER_ID })
    expect(login).not.toHaveProperty('employee_id')
    // Only the hash of the token is stored.
    expect(JSON.stringify(login)).not.toContain((result as { data: { token: string } }).data.token)
  })

  it.each(['aktiebolag', 'enskild_firma'])('is not offered to a company with owners (%s)', async (entity_type) => {
    mock.setTable('companies', { data: { entity_type } })
    expect(await add()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTERS_NOT_OFFERED' })
    expect(mock.payloads('expense_submitters', 'insert')).toEqual([])
  })

  it('refuses an address that is on the list already, and writes nothing', async () => {
    mock.setTable('expense_submitters', { data: { id: PERSON_ID, removed_at: null } })
    expect(await add()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_EMAIL_TAKEN' })
    expect(mock.payloads('expense_submitters', 'insert')).toEqual([])
    expect(mock.payloads('employee_logins', 'insert')).toEqual([])
  })

  it('refuses an address that has a login as an employee, before the list is touched', async () => {
    mock.setTable('employee_logins', { data: [{ id: LOGIN_ID }] })
    expect(await add()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_IS_EMPLOYEE' })
    expect(mock.findCalls('employee_logins', 'eq')).toEqual([
      ['company_id', COMPANY_ID],
      ['email', 'mia@example.se'],
    ])
    expect(mock.findCalls('employee_logins', 'not')).toEqual([['employee_id', 'is', null]])
    expect(mock.tables()).not.toContain('expense_submitters')
  })

  it('puts a person who was removed back as the same person, with the name given now', async () => {
    mock.setTable('expense_submitters', [
      { data: { id: PERSON_ID, removed_at: '2026-11-01T08:00:00Z' } },
      { data: { id: PERSON_ID } },
    ])
    mock.setTable('employee_logins', [{ data: [] }, { data: null }, { data: null }, { data: { id: LOGIN_ID } }])
    expect(await add({ name: 'Mia Ny' })).toMatchObject({ ok: true })
    expect(mock.payloads('expense_submitters', 'update')).toEqual([{ name: 'Mia Ny', removed_at: null }])
    expect(mock.payloads('expense_submitters', 'insert')).toEqual([])
  })

  it('refuses the name of another person on the list: what is owed to each is paid out by name', async () => {
    const duplicate = (constraint: string) => ({
      data: null,
      error: { code: '23505', message: `duplicate key value violates unique constraint "${constraint}"` },
    })
    mock.setTable('expense_submitters', [{ data: null }, duplicate('expense_submitters_one_listed_per_name')])
    expect(await add()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_NAME_TAKEN' })
    // Someone else added the address a moment ago.
    mock.setTable('expense_submitters', [{ data: null }, duplicate('expense_submitters_company_email_key')])
    expect(await add()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_EMAIL_TAKEN' })
  })
})

describe('inviteExpenseSubmitter', () => {
  it("answers 404 for a person who is not on this company's list, and sends nothing", async () => {
    mock.setTable('expense_submitters', { data: null })
    expect(await inviteExpenseSubmitter(client, { companyId: COMPANY_ID, submitterId: PERSON_ID, invitedBy: USER_ID })).toEqual({
      ok: false,
      code: 'EXPENSE_SUBMITTER_NOT_FOUND',
    })
    expect(mock.findCalls('expense_submitters', 'eq')).toEqual([
      ['id', PERSON_ID],
      ['company_id', COMPANY_ID],
    ])
    expect(mock.payloads('employee_logins', 'insert')).toEqual([])
  })
})

describe('removeExpenseSubmitter', () => {
  const remove = () => removeExpenseSubmitter(client, { companyId: COMPANY_ID, submitterId: PERSON_ID, removedBy: USER_ID })

  it('ends the login and then marks the person removed; their row stays', async () => {
    mock.setTable('expense_submitters', { data: { id: PERSON_ID } })
    mock.setTable('employee_logins', { data: { id: LOGIN_ID } })
    expect(await remove()).toEqual({ ok: true, data: { id: PERSON_ID } })
    expect(mock.payloads('employee_logins', 'update')).toEqual([
      expect.objectContaining({ revoked_at: expect.any(String), revoked_by: USER_ID, token_hash: null }),
    ])
    expect(mock.payloads('expense_submitters', 'update')).toEqual([{ removed_at: expect.any(String) }])
    expect(mock.findCalls('expense_submitters', 'delete')).toEqual([])
  })

  it('keeps the person on the list when their login could not be ended', async () => {
    mock.setTable('expense_submitters', { data: { id: PERSON_ID } })
    mock.setTable('employee_logins', { data: null, error: { message: 'boom' } })
    expect(await remove()).toEqual({ ok: false, code: 'INTERNAL_ERROR' })
    expect(mock.payloads('expense_submitters', 'update')).toEqual([])
  })

  it('removes a person whose invite never went out', async () => {
    mock.setTable('expense_submitters', { data: { id: PERSON_ID } })
    mock.setTable('employee_logins', { data: null })
    expect(await remove()).toEqual({ ok: true, data: { id: PERSON_ID } })
  })

  it("answers 404 for a person who is not on this company's list", async () => {
    mock.setTable('expense_submitters', { data: null })
    expect(await remove()).toEqual({ ok: false, code: 'EXPENSE_SUBMITTER_NOT_FOUND' })
    expect(mock.payloads('employee_logins', 'update')).toEqual([])
  })
})

describe('submittersOfReports', () => {
  it('asks nothing for no reports', async () => {
    expect(await submittersOfReports(client, COMPANY_ID, [])).toEqual({ ok: true, data: new Map() })
    expect(mock.tables()).toEqual([])
  })

  it('names who each report is from, also someone removed since', async () => {
    mock.setTable('employee_expense_reports', { data: [{ id: 'r1', submitter_id: PERSON_ID }, { id: 'r2', submitter_id: null }] })
    mock.setTable('expense_submitters', { data: [{ id: PERSON_ID, name: 'Mia Medlem' }] })
    const result = await submittersOfReports(client, COMPANY_ID, ['r1', 'r2'])
    expect(result.ok && [...result.data]).toEqual([['r1', { id: PERSON_ID, name: 'Mia Medlem' }]])
    expect(mock.findCalls('expense_submitters', 'is')).toEqual([])
  })
})
