/**
 * pg-real tests for 20261213114634_employees_regional_support.sql (regionalt
 * stöd per employee, lib/salary/regional-support.ts).
 *
 * Verifies:
 *   - a new employee is not ticked;
 *   - the migration's carry-over ticks the employees of a company that has
 *     the setting on, and nobody else's;
 *   - a change of the tick is in the behandlingshistorik with who made it,
 *     since the tick decides the booked avdrag.
 */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

const MIGRATION = 'supabase/migrations/20261213114634_employees_regional_support.sql'

async function seedEmployee(): Promise<{ userId: string; companyId: string; employeeId: string }> {
  const { userId, companyId } = await seedCompany()
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [employeeId, companyId, userId, `enc-${employeeId}`],
  )
  return { userId, companyId, employeeId }
}

async function isTicked(employeeId: string): Promise<boolean> {
  const { rows } = await getPool().query('SELECT regional_support FROM public.employees WHERE id = $1', [employeeId])
  return rows[0].regional_support
}

describe('employees.regional_support', () => {
  it('is off until somebody says so', async () => {
    const { employeeId } = await seedEmployee()
    expect(await isTicked(employeeId)).toBe(false)
  })

  it('carries over the answer of a company that has the setting on, and no other', async () => {
    const on = await seedEmployee()
    const off = await seedEmployee()
    for (const [companyId, enabled] of [[on.companyId, true], [off.companyId, false]] as const) {
      const { rowCount } = await getPool().query(
        'UPDATE public.company_settings SET salary_regional_support = $2 WHERE company_id = $1',
        [companyId, enabled],
      )
      expect(rowCount).toBe(1)
    }

    const carryOver = readFileSync(MIGRATION, 'utf8').match(/^UPDATE public\.employees[\s\S]*?;/m)
    expect(carryOver).not.toBeNull()
    await getPool().query(carryOver![0])

    expect(await isTicked(on.employeeId)).toBe(true)
    expect(await isTicked(off.employeeId)).toBe(false)
  })

  it('logs who changed the tick', async () => {
    const { userId, employeeId } = await seedEmployee()
    const updates = await withUserContext(userId, async (client) => {
      await client.query('UPDATE public.employees SET regional_support = true WHERE id = $1', [employeeId])
      const { rows } = await client.query(
        `SELECT actor_id, old_state, new_state FROM public.audit_log
          WHERE table_name = 'employees' AND record_id = $1 AND action = 'UPDATE'`,
        [employeeId],
      )
      return rows
    })
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      actor_id: userId,
      old_state: { regional_support: false },
      new_state: { regional_support: true },
    })
  })
})
