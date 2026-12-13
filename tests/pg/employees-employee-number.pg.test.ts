/**
 * pg-real tests for 20261211100000_employees_employee_number.sql (the
 * anställningsnummer another system names an employee by).
 *
 * Every door refuses a malformed or taken number first
 * (lib/salary/employee-commands.ts); the CHECK and the unique index are the
 * backstop for a direct write and for two writes at once.
 *
 * Verifies:
 *   - a number is trimmed and 1 to 30 characters, and null is allowed;
 *   - one number per company whatever its case, on INSERT and on UPDATE;
 *   - another company may use the same number;
 *   - any number of employees may have none.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

interface PgError extends Error {
  code?: string
  constraint?: string
}

async function seedCompany(): Promise<{ userId: string; companyId: string }> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  return { userId, companyId }
}

async function insertEmployee(seed: { companyId: string; userId: string }, employeeNumber: string | null): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
        employment_start, employee_number)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01', $5)`,
    // personnummer is unique per company; the ciphertext is never decrypted here.
    [id, seed.companyId, seed.userId, `enc-${id}`, employeeNumber],
  )
  return id
}

async function captureError(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  throw new Error('expected the statement to be rejected')
}

describe('employees employee_number', () => {
  it('stores a number, and leaves any number of employees without one', async () => {
    const seed = await seedCompany()
    const numbered = await insertEmployee(seed, 'A-1007')
    const first = await insertEmployee(seed, null)
    const second = await insertEmployee(seed, null)
    const res = await getPool().query<{ id: string; employee_number: string | null }>(
      `SELECT id, employee_number FROM public.employees WHERE id = ANY($1)`,
      [[numbered, first, second]],
    )
    const byId = new Map(res.rows.map((r) => [r.id, r.employee_number]))
    expect(byId.get(numbered)).toBe('A-1007')
    expect(byId.get(first)).toBeNull()
    expect(byId.get(second)).toBeNull()
  })

  it.each(['', ' 12', '12 ', 'x'.repeat(31)])('rejects the number %j', async (employeeNumber) => {
    const seed = await seedCompany()
    const err = await captureError(insertEmployee(seed, employeeNumber))
    expect(err.code).toBe('23514')
    expect(err.constraint).toBe('employees_employee_number_format_check')
  })

  it('keeps one number per company whatever its case, on insert and on update', async () => {
    const seed = await seedCompany()
    await insertEmployee(seed, 'a12')
    const insertErr = await captureError(insertEmployee(seed, 'A12'))
    expect(insertErr.code).toBe('23505')
    expect(insertErr.constraint).toBe('employees_company_employee_number_key')

    const other = await insertEmployee(seed, 'B7')
    const updateErr = await captureError(
      getPool().query(`UPDATE public.employees SET employee_number = 'A12' WHERE id = $1`, [other]),
    )
    expect(updateErr.code).toBe('23505')
    expect(updateErr.constraint).toBe('employees_company_employee_number_key')
  })

  it('lets another company use the same number', async () => {
    const first = await seedCompany()
    const second = await seedCompany()
    await insertEmployee(first, '1001')
    const id = await insertEmployee(second, '1001')
    const res = await getPool().query<{ employee_number: string }>(
      `SELECT employee_number FROM public.employees WHERE id = $1`,
      [id],
    )
    expect(res.rows[0].employee_number).toBe('1001')
  })
})
