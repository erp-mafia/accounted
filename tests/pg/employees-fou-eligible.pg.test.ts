/**
 * pg-real tests for 20261216080000_employee_fou_eligible.sql (FoU-avdrag per
 * employee, lib/salary/fou-avdrag.ts).
 *
 * Verifies:
 *   - a new employee is not attested;
 *   - a change of the attestation is in the behandlingshistorik with who
 *     made it, since it decides the booked avdrag.
 */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { seedCompany } from './fixtures'
import { getPool, withUserContext } from './setup'

async function seedEmployee(): Promise<{ userId: string; employeeId: string }> {
  const { userId, companyId } = await seedCompany()
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', $4, '0000', '2026-01-01')`,
    [employeeId, companyId, userId, `enc-${employeeId}`],
  )
  return { userId, employeeId }
}

describe('employees.fou_eligible', () => {
  it('is off until somebody says so', async () => {
    const { employeeId } = await seedEmployee()
    const { rows } = await getPool().query('SELECT fou_eligible FROM public.employees WHERE id = $1', [employeeId])
    expect(rows[0].fou_eligible).toBe(false)
  })

  it('logs who changed the attestation', async () => {
    const { userId, employeeId } = await seedEmployee()
    const updates = await withUserContext(userId, async (client) => {
      await client.query('UPDATE public.employees SET fou_eligible = true WHERE id = $1', [employeeId])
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
      old_state: { fou_eligible: false },
      new_state: { fou_eligible: true },
    })
  })
})
