import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { ACTOR_HEADER, actorHeaderValue } from '@/lib/supabase/actor-header'
import type { CommitActor } from '@/lib/bookkeeping/actor-context'

/**
 * Covers 20261130036000_invoice_due_date_audit: a due date moved on an issued
 * customer invoice lands in audit_log with the old date, the new date, who
 * and when, in the same transaction as the update; only the due date, the
 * status and the number are logged, never the rest of the row; a draft's
 * date, an unchanged date and every other column write nothing; the actor is
 * resolved like write_audit_log (session, then the service-role request's
 * x-accounted-actor header, then the row's user_id).
 */

interface AuditRow {
  action: string
  user_id: string | null
  actor_id: string | null
  actor_type: string | null
  actor_label: string | null
  old_state: Record<string, unknown> | null
  new_state: Record<string, unknown> | null
  description: string | null
  created_at: Date
}

const SELECT_AUDIT = `SELECT action, user_id, actor_id, actor_type, actor_label, old_state, new_state, description, created_at
                        FROM public.audit_log
                       WHERE table_name = 'invoices' AND record_id = $1
                       ORDER BY created_at, id`

/** The invoice's audit rows: on the given client (inside its transaction), else committed. */
async function auditRows(invoiceId: string, client?: PoolClient): Promise<AuditRow[]> {
  const { rows } = client
    ? await client.query<AuditRow>(SELECT_AUDIT, [invoiceId])
    : await getPool().query<AuditRow>(SELECT_AUDIT, [invoiceId])
  return rows
}

/** A company whose owner created a sent invoice, and an admin who did not create it. */
async function companyWithInvoice(status: 'sent' | 'draft' = 'sent'): Promise<{
  creatorId: string
  adminId: string
  invoiceId: string
  invoiceNumber: string | null
}> {
  const { userId: creatorId, companyId } = await seedCompany()
  const adminId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: adminId, role: 'admin' })
  await setActiveCompany(adminId, companyId)
  const customerId = randomUUID()
  await getPool().query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [customerId, creatorId, companyId],
  )
  const invoiceId = randomUUID()
  const invoiceNumber = status === 'sent' ? `F-${invoiceId.slice(0, 8)}` : null
  await getPool().query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, total, status, creation_complete, notes)
     VALUES ($1, $2, $3, $4, $5, '2026-11-02', '2026-12-02', 1250, $6, true, 'privat anteckning')`,
    [invoiceId, creatorId, companyId, customerId, invoiceNumber, status],
  )
  return { creatorId, adminId, invoiceId, invoiceNumber }
}

/** A service-role request carrying these headers, as PostgREST runs it (committed). */
function serviceRoleRequest<T>(headers: Record<string, string>, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return runAsServiceRole(async (client) => {
    await client.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify(headers)])
    return fn(client)
  })
}

function actingFor(actor: CommitActor): Record<string, string> {
  return { [ACTOR_HEADER]: actorHeaderValue(actor)!, 'user-agent': 'supabase-js-node' }
}

describe('audit_invoice_due_date', () => {
  it('a signed-in admin moving the due date of a sent invoice is logged under the admin, old and new date, nothing else', async () => {
    const { creatorId, adminId, invoiceId, invoiceNumber } = await companyWithInvoice()

    const rows = await withUserContext(adminId, async (client) => {
      const res = await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId])
      expect(res.rowCount).toBe(1)
      return auditRows(invoiceId, client)
    })

    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row).toMatchObject({ action: 'UPDATE', user_id: adminId, actor_id: adminId, actor_type: 'user', actor_label: null })
    expect(row.old_state).toEqual({ due_date: '2026-12-02', status: 'sent', invoice_number: invoiceNumber })
    expect(row.new_state).toEqual({ due_date: '2027-01-15', status: 'sent', invoice_number: invoiceNumber })
    expect(row.description).toBe(`Changed due date of invoice ${invoiceNumber}`)
    expect(row.created_at).toBeInstanceOf(Date)
    expect(JSON.stringify(row)).not.toMatch(/privat anteckning/)
    expect(creatorId).not.toBe(adminId)
  })

  it('a partly paid invoice is logged too, and each move is its own row', async () => {
    const { adminId, invoiceId } = await companyWithInvoice()
    await getPool().query(
      `UPDATE public.invoices SET status = 'partially_paid', paid_amount = 250, remaining_amount = 1000 WHERE id = $1`,
      [invoiceId],
    )

    const rows = await withUserContext(adminId, async (client) => {
      await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId])
      await client.query(`UPDATE public.invoices SET due_date = '2027-02-01' WHERE id = $1`, [invoiceId])
      return auditRows(invoiceId, client)
    })

    // Both moves share one transaction, so created_at (now()) is equal:
    // compare the moves in date order, not in row order.
    const moves = rows
      .map((r) => [String(r.old_state?.due_date), String(r.new_state?.due_date)])
      .sort((a, b) => a[0].localeCompare(b[0]))
    expect(moves).toEqual([
      ['2026-12-02', '2027-01-15'],
      ['2027-01-15', '2027-02-01'],
    ])
  })

  it('writes nothing for a draft, for the same date, or for any other column', async () => {
    const draft = await companyWithInvoice('draft')
    const draftRows = await withUserContext(draft.adminId, async (client) => {
      await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [draft.invoiceId])
      return auditRows(draft.invoiceId, client)
    })
    expect(draftRows).toEqual([])

    const sent = await companyWithInvoice()
    const sentRows = await withUserContext(sent.adminId, async (client) => {
      await client.query(`UPDATE public.invoices SET due_date = '2026-12-02' WHERE id = $1`, [sent.invoiceId])
      await client.query(`UPDATE public.invoices SET notes = 'ny anteckning', your_reference = 'Ref' WHERE id = $1`, [sent.invoiceId])
      return auditRows(sent.invoiceId, client)
    })
    expect(sentRows).toEqual([])
  })

  it('an MCP connector moving the date for an admin names the admin and the connector', async () => {
    const { adminId, invoiceId } = await companyWithInvoice()

    await serviceRoleRequest(actingFor({ type: 'mcp_oauth', label: 'Claude (Anthropic)', userId: adminId }), async (client) => {
      const res = await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId])
      expect(res.rowCount).toBe(1)
    })

    const [row] = await auditRows(invoiceId)
    expect(row).toMatchObject({ user_id: adminId, actor_id: adminId, actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)' })
    expect(row.new_state).toMatchObject({ due_date: '2027-01-15' })
  })

  it('a service-role write that names nobody falls back to the row user_id, as write_audit_log does', async () => {
    const { creatorId, invoiceId } = await companyWithInvoice()

    await serviceRoleRequest({ 'user-agent': 'supabase-js-node' }, (client) =>
      client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId]),
    )

    const [row] = await auditRows(invoiceId)
    expect(row).toMatchObject({ user_id: creatorId, actor_id: creatorId, actor_type: 'user', actor_label: null })
  })

  it('a refused update leaves no row behind: the log is written in the same transaction', async () => {
    const { adminId, invoiceId } = await companyWithInvoice()

    const rows = await withUserContext(adminId, async (client) => {
      await client.query('SAVEPOINT before_move')
      await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId])
      await client.query('ROLLBACK TO SAVEPOINT before_move')
      return auditRows(invoiceId, client)
    })

    expect(rows).toEqual([])
  })

  it('stays out of the sandbox teardown', async () => {
    const { invoiceId } = await companyWithInvoice()

    const client = await getPool().connect()
    let rows: AuditRow[]
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('gnubok.sandbox_cleanup', 'true', true)`)
      await client.query(`UPDATE public.invoices SET due_date = '2027-01-15' WHERE id = $1`, [invoiceId])
      rows = await auditRows(invoiceId, client)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
    expect(rows).toEqual([])
  })
})
