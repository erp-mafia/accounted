import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompany,
  insertCompanyMember,
  insertDraftJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { COMPANY_HEADER } from '@/lib/supabase/company-pin'

/**
 * Covers 20261220171500_request_names_its_company: a session's request that
 * names its company (x-accounted-company) is judged in that company for as
 * long as the person is a member of it, whatever the person's active company
 * has become in another tab, and everything it records still names the person.
 *
 * Each request is presented the way PostgREST presents it: the authenticated
 * role, the person's JWT claims, and the request's headers in request.headers.
 * tests/tool-pg/request-company-pin.tool.test.ts sends it through a real
 * PostgREST.
 */

/** One request of the person, with the header a pinned client sends (or none). */
function request<T>(userId: string, pin: string | null, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(userId, async (client) => {
    await client.query(`SELECT set_config('request.headers', $1, true)`, [
      JSON.stringify({ 'user-agent': 'supabase-js-node', ...(pin === null ? {} : { [COMPANY_HEADER]: pin }) }),
    ])
    return fn(client)
  })
}

async function actsIn(client: PoolClient): Promise<string | null> {
  const { rows } = await client.query<{ id: string | null }>(`SELECT public.current_active_company_id()::text AS id`)
  return rows[0]!.id
}

async function canWrite(client: PoolClient): Promise<boolean> {
  const { rows } = await client.query<{ ok: boolean }>(`SELECT public.current_user_can_write() AS ok`)
  return rows[0]!.ok
}

function insertCustomer(client: PoolClient, companyId: string, userId: string) {
  return client.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
    [randomUUID(), userId, companyId],
  )
}

/**
 * The approver keeps the books of two companies. The draft verifikat in the
 * first was written by a colleague. The approval started in the first; the
 * person has since switched to the second in another tab.
 */
async function switchedMidApproval() {
  const { userId: authorId, companyId, fiscalPeriodId } = await seedCompany()
  const approverId = await insertAuthUser()
  await insertCompanyMember({ companyId, userId: approverId, role: 'member' })
  const otherCompanyId = await insertCompany({ createdBy: approverId, name: 'Andra AB' })
  await insertCompanyMember({ companyId: otherCompanyId, userId: approverId, role: 'owner' })
  await setActiveCompany(approverId, otherCompanyId)
  const entryId = await insertDraftJournalEntry({ userId: authorId, companyId, fiscalPeriodId })
  await insertBalancedLines(entryId, 1250)
  return { authorId, approverId, companyId, otherCompanyId, fiscalPeriodId, entryId }
}

describe('a request that names its company acts in it', () => {
  it('without the header the switch moves the request, and the write is refused', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    await request(approverId, null, async (client) => {
      expect(await actsIn(client)).toBe(otherCompanyId)
      await expect(insertCustomer(client, companyId, approverId)).rejects.toMatchObject({ code: '42501' })
    })
  })

  it('with it the request stays in the company it started in, and reaches no other', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    await request(approverId, companyId, async (client) => {
      expect(await actsIn(client)).toBe(companyId)
      expect(await canWrite(client)).toBe(true)
      expect((await insertCustomer(client, companyId, approverId)).rowCount).toBe(1)
      await expect(insertCustomer(client, otherCompanyId, approverId)).rejects.toMatchObject({ code: '42501' })
    })
  })

  it('a verifikat posted after the switch names the approver, not the draft author or the server', async () => {
    const { authorId, approverId, companyId, fiscalPeriodId, entryId } = await switchedMidApproval()
    await request(approverId, companyId, async (client) => {
      const committed = await client.query<{ voucher_number: number }>(
        `SELECT * FROM public.commit_journal_entry($1, $2, 'user_accept', NULL, 'user', 'anna@example.se')`,
        [companyId, entryId],
      )
      expect(committed.rows[0]!.voucher_number).toBeGreaterThan(0)

      await client.query('RESET ROLE')
      const entry = await client.query(
        `SELECT status, committed_by, committed_auth_uid, committed_auth_role FROM public.journal_entries WHERE id = $1`,
        [entryId],
      )
      expect(entry.rows).toEqual([
        { status: 'posted', committed_by: approverId, committed_auth_uid: approverId, committed_auth_role: 'authenticated' },
      ])
      const sequence = await client.query(
        `SELECT DISTINCT user_id FROM public.voucher_sequences WHERE company_id = $1 AND fiscal_period_id = $2`,
        [companyId, fiscalPeriodId],
      )
      expect(sequence.rows).toEqual([{ user_id: approverId }])
      const events = await client.query(
        `SELECT DISTINCT user_id FROM public.event_log WHERE company_id = $1 AND event_type = 'journal_entry.committed' AND entity_id = $2`,
        [companyId, entryId],
      )
      expect(events.rows).toEqual([{ user_id: approverId }])
      const audit = await client.query(
        `SELECT actor_id FROM public.audit_log WHERE table_name = 'journal_entries' AND record_id = $1 AND action = 'COMMIT'`,
        [entryId],
      )
      expect(audit.rows).toEqual([{ actor_id: approverId }])
      expect(approverId).not.toBe(authorId)
    })
  })

  it('an invoice issued before the switch goes back to draft after it', async () => {
    const { approverId, companyId } = await switchedMidApproval()
    const customerId = randomUUID()
    const invoiceId = randomUUID()
    await getPool().query(
      `INSERT INTO public.customers (id, user_id, company_id, name, customer_type) VALUES ($1, $2, $3, 'Kund AB', 'swedish_business')`,
      [customerId, approverId, companyId],
    )
    await getPool().query(
      `INSERT INTO public.invoices (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status)
       VALUES ($1, $2, $3, $4, 'F-1', '2026-06-01', '2026-07-01', 'sent')`,
      [invoiceId, approverId, companyId, customerId],
    )
    const restore = (client: PoolClient) =>
      client.query(
        `UPDATE public.invoices SET status = 'draft' WHERE id = $1 AND company_id = $2 AND status = 'sent' AND journal_entry_id IS NULL`,
        [invoiceId, companyId],
      )
    expect((await request(approverId, null, restore)).rowCount).toBe(0)
    expect((await request(approverId, companyId, restore)).rowCount).toBe(1)
  })
})

describe('the header never reaches further than the person does', () => {
  it('names no company for someone who is not a member of it, and their own is not used in its place', async () => {
    const { companyId: foreign } = await seedCompany()
    const { userId, companyId: own } = await seedCompany()
    await request(userId, foreign, async (client) => {
      expect(await actsIn(client)).toBeNull()
      expect(await canWrite(client)).toBe(false)
      await client.query('SAVEPOINT s')
      await expect(insertCustomer(client, foreign, userId)).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT s')
      await expect(insertCustomer(client, own, userId)).rejects.toMatchObject({ code: '42501' })
    })
  })

  it('a membership taken away while the work runs admits nothing more', async () => {
    const { approverId, companyId } = await switchedMidApproval()
    await getPool().query(`DELETE FROM public.company_members WHERE company_id = $1 AND user_id = $2`, [companyId, approverId])
    await request(approverId, companyId, async (client) => {
      expect(await actsIn(client)).toBeNull()
      await expect(insertCustomer(client, companyId, approverId)).rejects.toMatchObject({ code: '42501' })
    })
  })

  it('reads the role in the company it names: a viewer there writes nothing, though owner elsewhere', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    await getPool().query(`UPDATE public.company_members SET role = 'viewer' WHERE company_id = $1 AND user_id = $2`, [companyId, approverId])
    await request(approverId, companyId, async (client) => {
      expect(await actsIn(client)).toBe(companyId)
      expect(await canWrite(client)).toBe(false)
      await expect(insertCustomer(client, companyId, approverId)).rejects.toMatchObject({ code: '42501' })
    })
    await request(approverId, otherCompanyId, async (client) => {
      expect(await canWrite(client)).toBe(true)
    })
  })

  it('an archived company is not one to act in', async () => {
    const { approverId, companyId } = await switchedMidApproval()
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [companyId])
    await request(approverId, companyId, async (client) => {
      expect(await actsIn(client)).toBeNull()
    })
  })

  it('a value that is no company names none, instead of failing or falling back', async () => {
    const { approverId } = await switchedMidApproval()
    for (const value of ['', 'not-a-uuid', '*', randomUUID()]) {
      await request(approverId, value, async (client) => {
        expect(await actsIn(client)).toBeNull()
      })
    }
  })

  it('without a session it names nothing', async () => {
    const { companyId } = await seedCompany()
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(`SELECT set_config('request.headers', $1, true)`, [JSON.stringify({ [COMPANY_HEADER]: companyId })])
      await client.query(`SET LOCAL ROLE service_role`)
      expect(await actsIn(client)).toBeNull()
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})

describe('without the header nothing has changed', () => {
  it('the preference decides, then the first membership, and the headers of other requests are not read', async () => {
    const { approverId, companyId, otherCompanyId } = await switchedMidApproval()
    await withUserContext(approverId, async (client) => {
      expect(await actsIn(client)).toBe(otherCompanyId)
    })
    await request(approverId, null, async (client) => {
      expect(await actsIn(client)).toBe(otherCompanyId)
      // What a connection whose earlier request had headers is left with.
      await client.query(`SELECT set_config('request.headers', '', true)`)
      expect(await actsIn(client)).toBe(otherCompanyId)
    })
    await getPool().query(`DELETE FROM public.user_preferences WHERE user_id = $1`, [approverId])
    await request(approverId, null, async (client) => {
      expect(await actsIn(client)).toBe(companyId)
    })
  })
})
