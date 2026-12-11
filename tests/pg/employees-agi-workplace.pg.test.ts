/**
 * pg-real tests for 20261211104417_employees_agi_workplace.sql (where the
 * employee works, for the arbetsgivardeklaration: fält 245, 246 and 060).
 *
 * The employee doors refuse a malformed or half address first
 * (lib/api/schemas.ts, lib/salary/employee-update-rules.ts); the CHECKs are
 * the backstop for a direct write.
 *
 * Verifies:
 *   - an employee is unanswered by default (no address, not several);
 *   - street and ort are stored together, never one alone (S_186, S_187);
 *   - several tjänsteställen carry no address;
 *   - an address is trimmed, 1 to 50 characters, without < or > (TEXT50);
 *   - an arbetsställenummer is 0 to 99999.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember } from './fixtures'

interface PgError extends Error {
  code?: string
  constraint?: string
}

async function seedEmployee(): Promise<string> {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [id, companyId, userId, `enc-${id}`],
  )
  return id
}

async function update(id: string, set: string, values: unknown[]): Promise<void> {
  await getPool().query(`UPDATE public.employees SET ${set} WHERE id = $1`, [id, ...values])
}

async function captureError(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise
  } catch (err) {
    return err as PgError
  }
  throw new Error('expected the statement to be rejected')
}

describe('employees agi workplace', () => {
  it('starts unanswered, and stores one tjänsteställe with its ort, or several without an address', async () => {
    const id = await seedEmployee()
    const read = async () =>
      (await getPool().query('SELECT workplace_street, workplace_city, workplace_several, arbetsstallenummer FROM public.employees WHERE id = $1', [id])).rows[0]
    expect(await read()).toEqual({ workplace_street: null, workplace_city: null, workplace_several: false, arbetsstallenummer: null })

    await update(id, 'workplace_street = $2, workplace_city = $3, arbetsstallenummer = $4', ['Storgatan 1', 'Sundsvall', 12345])
    expect(await read()).toEqual({ workplace_street: 'Storgatan 1', workplace_city: 'Sundsvall', workplace_several: false, arbetsstallenummer: 12345 })

    await update(id, 'workplace_street = NULL, workplace_city = NULL, workplace_several = true', [])
    expect(await read()).toMatchObject({ workplace_street: null, workplace_city: null, workplace_several: true })
  })

  it('refuses a street without its ort and an ort without its street', async () => {
    const id = await seedEmployee()
    expect((await captureError(update(id, 'workplace_street = $2', ['Storgatan 1']))).constraint).toBe('employees_workplace_both_or_neither_check')
    expect((await captureError(update(id, 'workplace_city = $2', ['Sundsvall']))).constraint).toBe('employees_workplace_both_or_neither_check')
  })

  it('refuses an address next to several tjänsteställen', async () => {
    const id = await seedEmployee()
    const err = await captureError(update(id, 'workplace_street = $2, workplace_city = $3, workplace_several = true', ['Storgatan 1', 'Sundsvall']))
    expect(err.constraint).toBe('employees_workplace_several_no_address_check')
  })

  it('holds an address to TEXT50: trimmed, 1 to 50 characters, no < or >', async () => {
    const id = await seedEmployee()
    for (const [street, constraint] of [
      [' Storgatan 1', 'employees_workplace_street_format_check'],
      ['', 'employees_workplace_street_format_check'],
      ['x'.repeat(51), 'employees_workplace_street_format_check'],
      ['<Storgatan>', 'employees_workplace_street_format_check'],
    ] as const) {
      const err = await captureError(update(id, 'workplace_street = $2, workplace_city = $3', [street, 'Sundsvall']))
      expect(err.constraint, street).toBe(constraint)
    }
    await update(id, 'workplace_street = $2, workplace_city = $3', ['x'.repeat(50), 'Sundsvall'])
  })

  it('holds an arbetsställenummer to 0-99999', async () => {
    const id = await seedEmployee()
    for (const value of [-1, 100000]) {
      expect((await captureError(update(id, 'arbetsstallenummer = $2', [value]))).constraint).toBe('employees_arbetsstallenummer_range_check')
    }
    await update(id, 'arbetsstallenummer = $2', [0])
  })
})
