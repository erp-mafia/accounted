import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

const EVIDENCE = JSON.stringify({ given_name: 'Anna', surname: 'Andersson', personnummer_hash: 'a'.repeat(64) })

async function seedOperation(companyId: string, userId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.pending_operations (user_id, company_id, operation_type, title, params)
     VALUES ($1, $2, 'confirm_supplier_payee', 'Godkänn nya bankuppgifter', jsonb_build_object('supplier_invoice_id', gen_random_uuid()))
     RETURNING id`,
    [userId, companyId],
  )
  return rows[0]!.id
}

async function seedLink(companyId: string, operationId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.pending_operation_bankid_links (company_id, pending_operation_id) VALUES ($1, $2) RETURNING id`,
    [companyId, operationId],
  )
  return rows[0]!.id
}

async function decide(linkId: string, userId: string): Promise<void> {
  await getPool().query(
    `UPDATE public.pending_operation_bankid_links
        SET decided_at = now(), decision = 'approve', decided_by = $2, evidence = $3::jsonb
      WHERE id = $1`,
    [linkId, userId, EVIDENCE],
  )
}

describe('pending_operation_bankid_links.pg: the BankID link of a proposal only a person approves', () => {
  it('is out of reach for every browser session, members of the company included, and for anon', async () => {
    const { userId: ownerId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, ownerId)
    const linkId = await seedLink(companyId, operationId)
    const memberId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: memberId, role: 'admin' })
    for (const userId of [ownerId, memberId]) {
      // One context per statement: a refused statement aborts its transaction.
      await withUserContext(userId, async (client) => {
        await expect(client.query(`SELECT id FROM public.pending_operation_bankid_links WHERE id = $1`, [linkId])).rejects.toThrow(/permission denied/i)
      })
      await withUserContext(userId, async (client) => {
        await expect(
          client.query(`INSERT INTO public.pending_operation_bankid_links (company_id, pending_operation_id) VALUES ($1, $2)`, [companyId, operationId]),
        ).rejects.toThrow(/permission denied/i)
      })
      await withUserContext(userId, async (client) => {
        await expect(
          client.query(`UPDATE public.pending_operation_bankid_links SET decided_by = $2 WHERE id = $1`, [linkId, userId]),
        ).rejects.toThrow(/permission denied/i)
      })
    }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE anon')
      await expect(client.query(`SELECT id FROM public.pending_operation_bankid_links`)).rejects.toThrow(/permission denied/i)
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  })

  it('lets the service role make a link, run a BankID session on it and record one decision', async () => {
    const { userId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, userId)
    const linkId = await runAsServiceRole(async (service) => {
      const { rows } = await service.query<{ id: string }>(
        `INSERT INTO public.pending_operation_bankid_links (company_id, pending_operation_id) VALUES ($1, $2) RETURNING id`,
        [companyId, operationId],
      )
      await service.query(
        `UPDATE public.pending_operation_bankid_links SET bankid_session_id = 'session-1', bankid_session_started_at = now(), bankid_decision = 'approve' WHERE id = $1`,
        [rows[0]!.id],
      )
      const decided = await service.query(
        `UPDATE public.pending_operation_bankid_links
            SET decided_at = now(), decision = 'approve', decided_by = $2, evidence = $3::jsonb, bankid_session_id = NULL
          WHERE id = $1 AND decided_at IS NULL`,
        [rows[0]!.id, userId, EVIDENCE],
      )
      expect(decided.rowCount).toBe(1)
      const outcome = await service.query(`UPDATE public.pending_operation_bankid_links SET outcome = 'committed' WHERE id = $1`, [rows[0]!.id])
      expect(outcome.rowCount).toBe(1)
      return rows[0]!.id
    })
    const { rows } = await getPool().query<{ decision: string; outcome: string; hours: string }>(
      `SELECT decision, outcome, extract(epoch FROM (expires_at - created_at)) / 3600 AS hours FROM public.pending_operation_bankid_links WHERE id = $1`,
      [linkId],
    )
    expect(rows[0]).toMatchObject({ decision: 'approve', outcome: 'committed' })
    expect(Math.round(Number(rows[0]!.hours))).toBe(72)
  })

  it('keeps a decision as it was made: no second decision, no new evidence, the outcome written once', async () => {
    const { userId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, userId)
    const linkId = await seedLink(companyId, operationId)
    await decide(linkId, userId)
    const other = await insertAuthUser()
    const update = (set: string, params: unknown[] = []) =>
      getPool().query(`UPDATE public.pending_operation_bankid_links SET ${set} WHERE id = $1`, [linkId, ...params])
    await expect(update(`decision = 'reject'`)).rejects.toThrow(/kept as it was made/)
    await expect(update(`decided_at = now() - interval '1 day'`)).rejects.toThrow(/kept as it was made/)
    await expect(update(`evidence = '{"given_name":"Bo"}'::jsonb`)).rejects.toThrow(/kept as it was made/)
    await expect(update(`decided_by = $2`, [other])).rejects.toThrow(/kept as it was made/)
    await expect(update(`outcome = 'refused', outcome_code = 'SUPPLIER_PAYEE_NOTHING_TO_DECIDE'`)).resolves.toBeTruthy()
    await expect(update(`outcome = 'committed', outcome_code = NULL`)).rejects.toThrow(/kept as it was made/)
    // The session columns are no part of the decision.
    await expect(update(`last_error_code = NULL, poll_lease_until = NULL`)).resolves.toBeTruthy()
  })

  it("lets a decider's deleted account leave the decision without a name", async () => {
    const { userId: ownerId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, ownerId)
    const linkId = await seedLink(companyId, operationId)
    const decider = await insertAuthUser()
    await decide(linkId, decider)
    await getPool().query(`DELETE FROM auth.users WHERE id = $1`, [decider])
    const { rows } = await getPool().query<{ decided_by: string | null; decision: string }>(
      `SELECT decided_by, decision FROM public.pending_operation_bankid_links WHERE id = $1`,
      [linkId],
    )
    expect(rows[0]).toEqual({ decided_by: null, decision: 'approve' })
  })

  it('takes a decision only with its evidence, an outcome only after a decision, and an expiry after creation', async () => {
    const { userId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, userId)
    const insert = (columns: string, values: string) =>
      getPool().query(
        `INSERT INTO public.pending_operation_bankid_links (company_id, pending_operation_id${columns}) VALUES ($1, $2${values})`,
        [companyId, operationId],
      )
    await expect(insert(', decided_at, decision', `, now(), 'approve'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', decided_at', ', now()')).rejects.toThrow(/check constraint/i)
    await expect(insert(', outcome', `, 'committed'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', decided_at, decision, evidence, outcome_code', `, now(), 'approve', '{}'::jsonb, 'X'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', decision', `, 'maybe'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', bankid_decision', `, 'maybe'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', expires_at', `, now() - interval '1 minute'`)).rejects.toThrow(/check constraint/i)
    await expect(insert(', decided_at, decision, evidence, outcome', `, now(), 'reject', '{}'::jsonb, 'rejected'`)).resolves.toBeTruthy()
  })

  it('keeps one row per token: a proposal and an expiry name one link', async () => {
    const { userId, companyId } = await seedCompany()
    const operationId = await seedOperation(companyId, userId)
    const insert = (expiresAt: string) =>
      getPool().query(
        `INSERT INTO public.pending_operation_bankid_links (company_id, pending_operation_id, expires_at) VALUES ($1, $2, $3::timestamptz)`,
        [companyId, operationId, expiresAt],
      )
    const expiresAt = new Date(Date.now() + 72 * 3_600_000).toISOString()
    await expect(insert(expiresAt)).resolves.toBeTruthy()
    await expect(insert(expiresAt)).rejects.toMatchObject({ code: '23505' })
    // Another token for the same proposal (another expiry) is another link.
    await expect(insert(new Date(Date.parse(expiresAt) + 1).toISOString())).resolves.toBeTruthy()
  })
})
