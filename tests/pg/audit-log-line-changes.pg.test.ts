import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import {
  insertAuthUser,
  insertBalancedLines,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertPostedJournalEntry,
  seedCompany,
  setActiveCompany,
} from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { ACTOR_HEADER, actorHeaderValue } from '@/lib/supabase/actor-header'

/**
 * Covers 20261211055512_audit_log_records_line_changes: a line changed in,
 * added to or removed from a verifikat that has left draft lands in audit_log
 * with the line before and after, the verifikat's company and the actor, in
 * the same transaction, whichever door the change comes through (inline
 * rättelse, dimension retag, delete of a whole verifikat, a statement run in
 * the database). A draft's lines, and lines posted with their verifikat,
 * write nothing. The company's members read the rows; another company's do
 * not.
 */

interface LineAudit {
  action: string
  record_id: string
  company_id: string | null
  user_id: string | null
  actor_id: string | null
  actor_type: string | null
  actor_label: string | null
  old_state: Record<string, unknown> | null
  new_state: Record<string, unknown> | null
  description: string | null
}

const SELECT_LINE_AUDIT = `
  SELECT action, record_id, company_id, user_id, actor_id, actor_type, actor_label, old_state, new_state, description
    FROM public.audit_log
   WHERE table_name = 'journal_entry_lines'
     AND coalesce(new_state, old_state) ->> 'journal_entry_id' = ANY ($1::text[])
   ORDER BY created_at, action, coalesce(new_state, old_state) ->> 'account_number'`

/** The audit rows of these verifikat's lines: on the given client (inside its transaction), else committed. */
async function lineAudit(entryIds: string[], client?: PoolClient): Promise<LineAudit[]> {
  const { rows } = client
    ? await client.query<LineAudit>(SELECT_LINE_AUDIT, [entryIds])
    : await getPool().query<LineAudit>(SELECT_LINE_AUDIT, [entryIds])
  return rows
}

/** A posted verifikat A<voucherNumber>: 1930 debit 1000, 3001 credit 1000. */
async function seedPosted(voucherNumber = 1) {
  const { companyId, userId, fiscalPeriodId } = await seedCompany()
  const entryId = await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId, voucherNumber })
  // The account a replacement line is booked on must be in the chart.
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '3002', 'Försäljning 12 %', 3, 'revenue', 'credit')
     ON CONFLICT DO NOTHING`,
    [userId, companyId],
  )
  return { companyId, userId, fiscalPeriodId, entryId, revenueLineId: await lineOn(entryId, '3001') }
}

async function lineOn(entryId: string, account: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = $2`,
    [entryId, account],
  )
  return rows[0].id
}

/** The 3001 credit struck and replaced by the same amount on 3002. */
function strikeRevenueLine(client: Pick<PoolClient, 'query'>, p: {
  companyId: string
  entryId: string
  revenueLineId: string
  userId?: string
}) {
  return client.query(
    `SELECT public.correct_entry_lines_inline(
       p_company_id => $1::uuid, p_entry_id => $2::uuid, p_strike_line_ids => ARRAY[$3::uuid],
       p_new_lines => '[{"account_number":"3002","debit_amount":0,"credit_amount":1000}]'::jsonb,
       p_user_id => $4::uuid)`,
    [p.companyId, p.entryId, p.revenueLineId, p.userId ?? null],
  )
}

/** Runs in a transaction with these settings, as a statement run in the database is; rolled back. */
async function inDatabase<T>(settings: Record<string, string>, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    for (const [name, value] of Object.entries(settings)) {
      await client.query('SELECT set_config($1, $2, true)', [name, value])
    }
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

describe('what is not logged', () => {
  it('a draft whose lines are saved, changed and replaced, and then posted', async () => {
    const { companyId, userId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await insertBalancedLines(entryId)
    await getPool().query(`UPDATE public.journal_entry_lines SET line_description = 'Ny text' WHERE journal_entry_id = $1`, [entryId])
    await getPool().query(`DELETE FROM public.journal_entry_lines WHERE journal_entry_id = $1`, [entryId])
    await insertBalancedLines(entryId)
    await getPool().query(`UPDATE public.journal_entries SET status = 'posted', voucher_number = 1 WHERE id = $1`, [entryId])

    expect(await lineAudit([entryId])).toEqual([])
  })

  it('a draft that is deleted', async () => {
    const { companyId, userId, fiscalPeriodId } = await seedCompany()
    const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId })
    await insertBalancedLines(entryId)

    const rows = await withUserContext(userId, async (client) => {
      await client.query(`SELECT public.delete_last_voucher($1, $2)`, [companyId, entryId])
      // Past RLS, which hides a row without a company.
      await client.query('RESET ROLE')
      return lineAudit([entryId], client)
    })
    expect(rows).toEqual([])
  })

  it('an update that changes nothing', async () => {
    const { entryId } = await seedPosted()
    const rows = await inDatabase({ 'gnubok.allow_delete': 'true' }, async (client) => {
      await client.query(`UPDATE public.journal_entry_lines SET debit_amount = debit_amount WHERE journal_entry_id = $1`, [entryId])
      return lineAudit([entryId], client)
    })
    expect(rows).toEqual([])
  })

  it('the teardown of a sandbox company', async () => {
    const { entryId } = await seedPosted()
    const rows = await inDatabase({ 'gnubok.allow_delete': 'true', 'gnubok.sandbox_cleanup': 'true' }, async (client) => {
      await client.query(`DELETE FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '3001'`, [entryId])
      await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [entryId])
      return lineAudit([entryId], client)
    })
    expect(rows).toEqual([])
  })
})

describe('what is logged', () => {
  it('an inline rättelse: the struck line and the added one, by the signed-in user', async () => {
    const { companyId, userId, entryId, revenueLineId } = await seedPosted()

    const rows = await withUserContext(userId, async (client) => {
      await strikeRevenueLine(client, { companyId, entryId, revenueLineId })
      return lineAudit([entryId], client)
    })

    const who = { company_id: companyId, user_id: userId, actor_id: userId, actor_type: 'user', actor_label: null }
    expect(rows).toEqual([
      expect.objectContaining({
        ...who,
        action: 'DELETE',
        record_id: revenueLineId,
        old_state: expect.objectContaining({ id: revenueLineId, account_number: '3001', credit_amount: 1000 }),
        new_state: null,
        description: 'Deleted line of voucher A1',
      }),
      expect.objectContaining({
        ...who,
        action: 'INSERT',
        old_state: null,
        new_state: expect.objectContaining({ account_number: '3002', credit_amount: 1000 }),
        description: 'Added line to voucher A1',
      }),
    ])
    expect(rows[1].record_id).toBe(rows[1].new_state?.id)
  })

  it('a dimension retag: the line before and after, once per change', async () => {
    const { companyId, entryId, revenueLineId } = await seedPosted()

    const rows = await inDatabase({ 'gnubok.allow_dimension_retag': 'true' }, async (client) => {
      const retag = () =>
        client.query(`UPDATE public.journal_entry_lines SET dimensions = '{"1":"KS01"}' WHERE id = $1`, [revenueLineId])
      await retag()
      await retag()
      return lineAudit([entryId], client)
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'UPDATE',
      record_id: revenueLineId,
      company_id: companyId,
      old_state: { dimensions: {}, cost_center: null },
      new_state: { dimensions: { '1': 'KS01' }, cost_center: 'KS01' },
      description: 'Updated line of voucher A1',
    })
  })

  it('a deleted verifikat: its lines, under its company, by the person who deleted it', async () => {
    const { companyId, userId, entryId } = await seedPosted()

    const rows = await withUserContext(userId, async (client) => {
      await client.query(`SELECT public.delete_last_voucher($1, $2)`, [companyId, entryId])
      return lineAudit([entryId], client)
    })

    expect(rows.map((r) => [r.action, r.old_state?.account_number, r.old_state?.debit_amount, r.old_state?.credit_amount])).toEqual([
      ['DELETE', '1930', 1000, 0],
      ['DELETE', '3001', 0, 1000],
    ])
    for (const row of rows) {
      expect(row).toMatchObject({
        company_id: companyId,
        user_id: userId,
        actor_type: 'user',
        new_state: null,
        description: 'Deleted line of deleted voucher A1',
      })
    }
  })

  it('several verifikat deleted in one statement: each line once, under its own company, and no draft', async () => {
    const first = await seedPosted()
    const second = await seedPosted(7)
    const draftId = await insertDraftJournalEntry(first)
    await insertBalancedLines(draftId)

    const entryIds = [first.entryId, second.entryId, draftId]
    const rows = await inDatabase({ 'gnubok.allow_delete': 'true' }, async (client) => {
      await client.query(`DELETE FROM public.journal_entries WHERE id = ANY ($1)`, [entryIds])
      const { rows: left } = await client.query(`SELECT 1 FROM public.journal_entry_lines WHERE journal_entry_id = ANY ($1)`, [entryIds])
      expect(left).toEqual([])
      return lineAudit(entryIds, client)
    })

    expect(rows).toHaveLength(4)
    expect(new Set(rows.map((r) => r.record_id)).size).toBe(4)
    expect(rows.filter((r) => r.company_id === first.companyId).map((r) => r.old_state?.journal_entry_id)).toEqual([first.entryId, first.entryId])
    expect(rows.filter((r) => r.company_id === second.companyId).map((r) => r.description)).toEqual([
      'Deleted line of deleted voucher A7',
      'Deleted line of deleted voucher A7',
    ])
  })

  it('lines removed ahead of their verifikat are not logged a second time with it', async () => {
    const { entryId } = await seedPosted()
    const rows = await inDatabase({ 'gnubok.allow_delete': 'true' }, async (client) => {
      await client.query(`DELETE FROM public.journal_entry_lines WHERE journal_entry_id = $1`, [entryId])
      await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [entryId])
      return lineAudit([entryId], client)
    })
    expect(rows.map((r) => r.description)).toEqual(['Deleted line of voucher A1', 'Deleted line of voucher A1'])
  })

  it('a statement run in the database, over lines of two companies: each row names its own', async () => {
    const first = await seedPosted()
    const second = await seedPosted()

    const rows = await inDatabase({ 'gnubok.allow_delete': 'true' }, async (client) => {
      await client.query(`UPDATE public.journal_entry_lines SET line_description = 'Rättad' WHERE id = ANY ($1)`, [
        [first.revenueLineId, second.revenueLineId],
      ])
      return lineAudit([first.entryId, second.entryId], client)
    })

    expect(rows).toHaveLength(2)
    for (const { companyId, revenueLineId } of [first, second]) {
      expect(rows.find((r) => r.record_id === revenueLineId)).toMatchObject({
        action: 'UPDATE',
        company_id: companyId,
        old_state: { line_description: null },
        new_state: { line_description: 'Rättad' },
      })
    }
  })

  it('a line added to a booked verifikat by the service role', async () => {
    const { companyId, entryId } = await seedPosted()
    const rows = await inDatabase({}, async (client) => {
      await client.query(`SET LOCAL ROLE service_role`)
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount) VALUES ($1, '5410', 10, 0)`,
        [entryId],
      )
      await client.query(`RESET ROLE`)
      return lineAudit([entryId], client)
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'INSERT', company_id: companyId, new_state: { account_number: '5410', debit_amount: 10 } })
  })
})

describe('who made the change', () => {
  it('a service-role request names the person and the credential it acts for', async () => {
    const { companyId, userId, entryId, revenueLineId } = await seedPosted()

    await runAsServiceRole(async (client) => {
      await client.query(`SELECT set_config('request.headers', $1, true)`, [
        JSON.stringify({ [ACTOR_HEADER]: actorHeaderValue({ type: 'mcp_oauth', label: 'Claude (Anthropic)', userId }) }),
      ])
      await strikeRevenueLine(client, { companyId, entryId, revenueLineId, userId })
    })

    const rows = await lineAudit([entryId])
    expect(rows.map((r) => r.action)).toEqual(['DELETE', 'INSERT'])
    for (const row of rows) {
      expect(row).toMatchObject({ user_id: userId, actor_id: userId, actor_type: 'mcp_oauth', actor_label: 'Claude (Anthropic)' })
    }
  })

  it('the actor an RPC was handed wins over the default', async () => {
    const { entryId } = await seedPosted()
    const rows = await inDatabase(
      { 'gnubok.allow_delete': 'true', 'gnubok.actor_type': 'system', 'gnubok.actor_label': 'Support: Anna' },
      async (client) => {
        await client.query(`DELETE FROM public.journal_entries WHERE id = $1`, [entryId])
        return lineAudit([entryId], client)
      },
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row).toMatchObject({ user_id: null, actor_type: 'system', actor_label: 'Support: Anna' })
  })

  it('a change nobody is named for is the system\'s, not a user\'s', async () => {
    const { entryId, revenueLineId } = await seedPosted()
    const rows = await inDatabase({ 'gnubok.allow_delete': 'true' }, async (client) => {
      await client.query(`UPDATE public.journal_entry_lines SET line_description = 'Rättad' WHERE id = $1`, [revenueLineId])
      return lineAudit([entryId], client)
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ user_id: null, actor_id: null, actor_type: 'system', actor_label: null })
  })
})

describe('who reads it', () => {
  it('the company\'s members, and nobody in another company', async () => {
    const { companyId, userId, entryId, revenueLineId } = await seedPosted()
    await strikeRevenueLine(getPool(), { companyId, entryId, revenueLineId, userId })
    expect(await lineAudit([entryId])).toHaveLength(2)

    const viewerId = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewerId, role: 'viewer' })
    await setActiveCompany(viewerId, companyId)
    const outsider = await seedCompany()

    expect(await withUserContext(userId, (client) => lineAudit([entryId], client))).toHaveLength(2)
    expect(await withUserContext(viewerId, (client) => lineAudit([entryId], client))).toHaveLength(2)
    expect(await withUserContext(outsider.userId, (client) => lineAudit([entryId], client))).toEqual([])
  })
})

describe('the triggers', () => {
  it('replace the per-line trigger, and no API role can run their function', async () => {
    const { rows: triggers } = await getPool().query<{ t: string }>(
      `SELECT tgrelid::regclass || '.' || tgname AS t FROM pg_trigger
        WHERE tgfoid = 'public.audit_booked_lines'::regproc OR tgname = 'audit_journal_entry_lines' ORDER BY 1`,
    )
    expect(triggers.map((r) => r.t)).toEqual([
      'journal_entries.zz_audit_booked_lines',
      'journal_entry_lines.audit_booked_lines_delete',
      'journal_entry_lines.audit_booked_lines_insert',
      'journal_entry_lines.audit_booked_lines_update',
    ])

    const { rows: grants } = await getPool().query<{ role: string; can: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'public.audit_booked_lines()', 'EXECUTE') AS can
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r`,
    )
    expect(grants.filter((g) => g.can)).toEqual([])
  })

  it('go out with the change they record', async () => {
    const { companyId, userId, entryId, revenueLineId } = await seedPosted()
    const [written, left] = await withUserContext(userId, async (client) => {
      await client.query('SAVEPOINT before_correction')
      await strikeRevenueLine(client, { companyId, entryId, revenueLineId })
      const rows = await lineAudit([entryId], client)
      await client.query('ROLLBACK TO SAVEPOINT before_correction')
      return [rows, await lineAudit([entryId], client)]
    })
    expect(written).toHaveLength(2)
    expect(left).toEqual([])
  })
})
