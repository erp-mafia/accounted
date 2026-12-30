import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember, setActiveCompany } from './fixtures'

/**
 * The mail provider's report on a payslip email (migration
 * 20261230013000_payslip_delivery_reports.sql): recorded on the row that
 * carries the message id, never replacing a worse one, by the service role only.
 */

async function sentPayslip(over: { status?: string } = {}) {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  const runId = randomUUID()
  const employeeId = randomUUID()
  await getPool().query(
    `INSERT INTO public.salary_runs (id, company_id, user_id, period_year, period_month, payment_date)
     VALUES ($1, $2, $3, 2026, 6, '2026-06-25')`,
    [runId, companyId, userId],
  )
  await getPool().query(
    `INSERT INTO public.employees
       (id, company_id, user_id, first_name, last_name, personnummer, personnummer_last4, employment_start)
     VALUES ($1, $2, $3, 'Test', 'Testsson', 'enc-payload', '1234', '2026-01-01')`,
    [employeeId, companyId, userId],
  )
  const id = randomUUID()
  const messageId = `msg-${id}`
  await getPool().query(
    `INSERT INTO public.salary_payslip_deliveries
       (id, company_id, salary_run_id, employee_id, user_id, email_address, status, provider, provider_message_id)
     VALUES ($1, $2, $3, $4, $5, 'anstalld@example.test', $6, 'resend', $7)`,
    [id, companyId, runId, employeeId, userId, over.status ?? 'sent', messageId],
  )
  return { id, messageId, userId, companyId }
}

async function report(messageId: string, status: string, occurredAt: string, detail: string | null = null): Promise<string | null> {
  return runAsServiceRole(async (client) => {
    const { rows } = await client.query<{ id: string | null }>(
      `SELECT public.apply_payslip_delivery_provider_status('resend', $1, $2, $3, $4) AS id`,
      [messageId, status, occurredAt, detail],
    )
    return rows[0]!.id
  })
}

async function rowOf(id: string) {
  const { rows } = await getPool().query<{
    status: string
    delivered_at: Date | null
    bounced_at: Date | null
    complained_at: Date | null
    error_message: string | null
  }>(`SELECT status, delivered_at, bounced_at, complained_at, error_message FROM public.salary_payslip_deliveries WHERE id = $1`, [id])
  return rows[0]!
}

describe('apply_payslip_delivery_provider_status (pg)', () => {
  it('records a delivered, a complained and a bounced payslip, each with its moment', async () => {
    const at = '2026-06-24T10:00:00Z'
    for (const [status, column] of [['delivered', 'delivered_at'], ['complained', 'complained_at'], ['bounced', 'bounced_at']] as const) {
      const { id, messageId } = await sentPayslip()
      expect(await report(messageId, status, at)).toBe(id)
      const row = await rowOf(id)
      expect(row.status).toBe(status)
      expect(row[column]?.toISOString()).toBe(new Date(at).toISOString())
    }
  })

  it('keeps the reason of a bounce, and reads a suppressed address as bounced', async () => {
    const { id, messageId } = await sentPayslip()
    await report(messageId, 'suppressed', '2026-06-24T10:00:00Z', 'Address   bounced before')
    expect(await rowOf(id)).toMatchObject({ status: 'bounced', error_message: 'Address bounced before' })
  })

  it('leaves a delayed payslip sent until the next report', async () => {
    const { id, messageId } = await sentPayslip()
    expect(await report(messageId, 'delayed', '2026-06-24T10:00:00Z')).toBe(id)
    expect((await rowOf(id)).status).toBe('sent')
    await report(messageId, 'delivered', '2026-06-24T11:00:00Z')
    expect((await rowOf(id)).status).toBe('delivered')
  })

  it('never lets a later or milder report hide a bounce', async () => {
    const { id, messageId } = await sentPayslip()
    await report(messageId, 'bounced', '2026-06-24T10:00:00Z')
    expect(await report(messageId, 'delivered', '2026-06-24T11:00:00Z')).toBe(id)
    expect(await rowOf(id)).toMatchObject({ status: 'bounced', delivered_at: null })
  })

  it('matches nothing for an unknown id', async () => {
    expect(await report(`msg-${randomUUID()}`, 'bounced', '2026-06-24T10:00:00Z')).toBeNull()
  })

  it('refuses an unknown status, and every caller but the service role', async () => {
    const { messageId, userId, companyId } = await sentPayslip()
    await expect(report(messageId, 'opened', '2026-06-24T10:00:00Z')).rejects.toMatchObject({ code: '22023' })
    await insertCompanyMember({ companyId, userId, role: 'owner' }).catch(() => undefined)
    await setActiveCompany(userId, companyId)
    await expect(
      withUserContext(userId, (client) =>
        client.query(`SELECT public.apply_payslip_delivery_provider_status('resend', $1, 'bounced', now(), null)`, [messageId]),
      ),
    ).rejects.toMatchObject({ code: '42501' })
  })
})
