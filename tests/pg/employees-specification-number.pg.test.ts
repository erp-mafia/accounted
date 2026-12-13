/**
 * pg-real tests for 20261213160530_employees_specification_number_range.sql
 * and its VALIDATE in 20261213160531: every employee has a specification
 * number, and it is 1 to 99999.
 *
 * The number is the employee's specifikationsnummer in the AGI (FK570) and the
 * base of the utbetalningsnummer in a Bankgirot LB salary file, five digits
 * and a check digit (PAYEE_NUMBER_MAX in lib/salary/payment/bg-lb-generator.ts).
 * employees_assign_spec_number gives a new employee the next number of its
 * company; the constraints hold the rule for any other write.
 *
 * Verifies:
 *   - a new employee saved without a number, or with null, gets the next one
 *     of its company;
 *   - no write leaves an employee without one (23502);
 *   - 1 and 99999 are kept, 0, a negative number and 100000 are refused
 *     (23514, employees_specification_number_range), on INSERT and on UPDATE;
 *   - as the catalog has it: the column NOT NULL and one validated CHECK.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

const RANGE = 'employees_specification_number_range'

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

/** Saves an employee, with the number given or (undefined) none named; answers its id. */
async function insertEmployee(seed: { companyId: string; userId: string }, specificationNumber?: number | null): Promise<string> {
  const id = randomUUID()
  const named = specificationNumber !== undefined
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4,
        employment_start${named ? ', specification_number' : ''})
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01'${named ? ', $5' : ''})`,
    // personnummer is unique per company; the ciphertext is never decrypted here.
    [id, seed.companyId, seed.userId, `enc-${id}`, ...(named ? [specificationNumber] : [])],
  )
  return id
}

async function specificationNumberOf(id: string): Promise<number | null> {
  const res = await getPool().query<{ specification_number: number | null }>(
    'SELECT specification_number FROM public.employees WHERE id = $1',
    [id],
  )
  return res.rows[0].specification_number
}

async function captureError(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  throw new Error('expected the statement to be rejected')
}

describe('employees specification_number', () => {
  it('gives a new employee the next number of its company, also when null is sent', async () => {
    const seed = await seedCompany()
    const first = await insertEmployee(seed)
    const second = await insertEmployee(seed, null)
    expect(await specificationNumberOf(first)).toBe(1)
    expect(await specificationNumberOf(second)).toBe(2)
  })

  it('never leaves an employee without one', async () => {
    const id = await insertEmployee(await seedCompany())
    const err = await captureError(getPool().query('UPDATE public.employees SET specification_number = NULL WHERE id = $1', [id]))
    expect(err.code).toBe('23502')
    expect(await specificationNumberOf(id)).toBe(1)
  })

  it('keeps 1 and 99999', async () => {
    const seed = await seedCompany()
    expect(await specificationNumberOf(await insertEmployee(seed, 1))).toBe(1)
    expect(await specificationNumberOf(await insertEmployee(seed, 99999))).toBe(99999)
  })

  it.each([0, -1, 100000])('refuses %d, on insert and on update', async (specificationNumber) => {
    const seed = await seedCompany()
    const insertErr = await captureError(insertEmployee(seed, specificationNumber))
    expect(insertErr.code).toBe('23514')
    expect(insertErr.constraint).toBe(RANGE)

    const id = await insertEmployee(seed)
    const updateErr = await captureError(
      getPool().query('UPDATE public.employees SET specification_number = $1 WHERE id = $2', [specificationNumber, id]),
    )
    expect(updateErr.code).toBe('23514')
    expect(updateErr.constraint).toBe(RANGE)
    expect(await specificationNumberOf(id)).toBe(1)
  })

  it('is NOT NULL with one validated CHECK, as the catalog has it', async () => {
    const column = await getPool().query<{ attnotnull: boolean }>(
      `SELECT attnotnull FROM pg_attribute
        WHERE attrelid = 'public.employees'::regclass AND attname = 'specification_number'`,
    )
    expect(column.rows).toEqual([{ attnotnull: true }])

    const checks = await getPool().query<{ name: string; validated: boolean }>(
      `SELECT c.conname AS name, c.convalidated AS validated
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = 'public.employees'::regclass AND c.contype = 'c' AND a.attname = 'specification_number'`,
    )
    expect(checks.rows).toEqual([{ name: RANGE, validated: true }])
  })
})
