import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'
import { insertAuthUser } from '@/tests/pg/fixtures'

// Tests for 20261223170100_byra_time_invoicing.sql:
//
//   1. prices are read and written by who runs the team, nobody else, and the
//      firm's own company is one they keep the books of;
//   2. hours on an invoice take no change, and only byra_time_bill() puts
//      them there: all or none, never twice, never after a change;
//   3. they come free when the draft is deleted or the invoice is cancelled
//      or credited, also when that is done by someone outside the team;
//   4. an interval of a fixed price is billed once, overlaps included;
//   5. what is billed can still be decided in a locked week, by who runs the
//      team.

const DAY = '2026-11-18'
const MONDAY = '2026-11-16'

interface Firm {
  teamId: string
  ownerId: string
  memberId: string
  outsiderId: string
  ownCompany: string
  client: string
  customerId: string
}

async function insertCompany(createdBy: string, name: string, teamId: string | null): Promise<string> {
  const id = randomUUID()
  await getPool().query(`INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, $2, 'aktiebolag', $3, $4)`, [
    id, name, createdBy, teamId,
  ])
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [id, createdBy])
  if (teamId) await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, teamId])
  return id
}

/** A byrå with its own company, one client, one customer card, and someone who keeps the firm's books but is not in the team. */
async function seedFirm(): Promise<Firm> {
  const ownerId = await insertAuthUser()
  const memberId = await insertAuthUser()
  const outsiderId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [teamId, ownerId])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`, [teamId, ownerId, memberId])
  const ownCompany = await insertCompany(ownerId, 'Byrån AB', null)
  await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'admin', 'direct')`, [ownCompany, outsiderId])
  const client = await insertCompany(await insertAuthUser(), 'Alfa AB', teamId)
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.customers (company_id, user_id, name, customer_type) VALUES ($1, $2, 'Alfa AB', 'swedish_business') RETURNING id`,
    [ownCompany, ownerId],
  )
  await getPool().query(`INSERT INTO public.byra_invoicing (team_id, company_id, default_hourly_rate) VALUES ($1, $2, 950)`, [teamId, ownCompany])
  return { teamId, ownerId, memberId, outsiderId, ownCompany, client, customerId: rows[0]!.id }
}

async function insertDraft(firm: Firm, companyId = firm.ownCompany): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.invoices (company_id, user_id, customer_id, invoice_date, due_date, status, currency, subtotal, vat_amount, total)
     VALUES ($1, $2, $3, '2026-12-01', '2026-12-31', 'draft', 'SEK', 0, 0, 0) RETURNING id`,
    [companyId, firm.ownerId, firm.customerId],
  )
  return rows[0]!.id
}

interface Hours {
  id: string
  updated_at: string
}

async function insertHours(firm: Firm, userId = firm.memberId, hours = 2): Promise<Hours> {
  const { rows } = await getPool().query<Hours>(
    `INSERT INTO public.byra_time_entries (team_id, user_id, kind, company_id, worked_on, hours, billable_hours)
     VALUES ($1, $2, 'client', $3, $4, $5, $5) RETURNING id, updated_at::text`,
    [firm.teamId, userId, firm.client, DAY, hours],
  )
  return rows[0]!
}

const bill = (firm: Firm, invoiceId: string, entries: Hours[], periods: Array<Record<string, string>> = []) =>
  runAsServiceRole((db) =>
    db.query(`SELECT public.byra_time_bill($1, $2, $3::jsonb, $4::jsonb)`, [
      firm.teamId, invoiceId, JSON.stringify(entries.map(({ id, updated_at }) => ({ id, updated_at }))), JSON.stringify(periods),
    ]),
  )

const invoiceOf = async (id: string) =>
  (await getPool().query<{ invoice_id: string | null }>(`SELECT invoice_id FROM public.byra_time_entries WHERE id = $1`, [id])).rows[0]!.invoice_id

const insertAgreement = async (db: Pick<PoolClient, 'query'>, firm: Firm, over: { model?: string; startsOn?: string; customerId?: string | null } = {}) =>
  (
    await db.query<{ id: string; client_name: string }>(
      `INSERT INTO public.byra_client_agreements (team_id, company_id, client_name, customer_id, model, fixed_price, billing_interval, starts_on)
       VALUES ($1, $2, 'x', $3, $4, $5, $6, $7) RETURNING id, client_name`,
      [
        firm.teamId, firm.client, over.customerId ?? null, over.model ?? 'fixed', over.model === 'hourly' ? null : 3600,
        over.model === 'hourly' ? null : 'month', over.startsOn ?? '2026-11-01',
      ],
    )
  ).rows[0]!

async function sqlstateOf(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('byrå time invoicing: who reads and writes prices (pg)', () => {
  it('shows the price and the agreements to who runs the team, not to its members or the firm\'s own bookkeeper', async () => {
    const firm = await seedFirm()
    await insertAgreement(getPool(), firm)
    const seen = (userId: string) =>
      withUserContext(userId, async (db) => {
        const billing = await db.query(`SELECT 1 FROM public.byra_invoicing WHERE team_id = $1`, [firm.teamId])
        const agreements = await db.query(`SELECT 1 FROM public.byra_client_agreements WHERE team_id = $1`, [firm.teamId])
        return [billing.rowCount, agreements.rowCount]
      })
    expect(await seen(firm.ownerId)).toEqual([1, 1])
    expect(await seen(firm.memberId)).toEqual([0, 0])
    expect(await seen(firm.outsiderId)).toEqual([0, 0])
  })

  it('names the client from its company and refuses a member, a stranger\'s customer card and a company that is no client', async () => {
    const firm = await seedFirm()
    const other = await seedFirm()
    expect(await withUserContext(firm.ownerId, (db) => insertAgreement(db, firm, { customerId: firm.customerId }))).toMatchObject({ client_name: 'Alfa AB' })
    expect(await sqlstateOf(() => withUserContext(other.memberId, (db) => insertAgreement(db, other)))).toBe('42501')
    expect(await sqlstateOf(() => insertAgreement(getPool(), other, { customerId: firm.customerId }))).toBe('22023')
    expect(await sqlstateOf(() => insertAgreement(getPool(), { ...other, client: firm.client }))).toBe('22023')
  })

  it('lets who runs the team choose only a company they keep the books of', async () => {
    const firm = await seedFirm()
    const other = await seedFirm()
    const move = (companyId: string) =>
      withUserContext(firm.ownerId, (db) => db.query(`UPDATE public.byra_invoicing SET company_id = $1 WHERE team_id = $2`, [companyId, firm.teamId]))
    expect(await sqlstateOf(() => move(other.ownCompany))).toBe('42501')
    expect(await sqlstateOf(() => move(firm.ownCompany))).toBeUndefined()
  })
})

describe('byrå time invoicing: hours on an invoice (pg)', () => {
  it('freezes them: no change and no removal, while an unchanged row still passes', async () => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    const invoice = await insertDraft(firm)
    await bill(firm, invoice, [hours])
    expect(await invoiceOf(hours.id)).toBe(invoice)
    const asOwner = (sql: string) => sqlstateOf(() => withUserContext(firm.ownerId, (db) => db.query(sql, [hours.id])))
    expect(await asOwner(`UPDATE public.byra_time_entries SET billable_hours = 0 WHERE id = $1`)).toBe('55006')
    expect(await asOwner(`DELETE FROM public.byra_time_entries WHERE id = $1`)).toBe('55006')
    expect(await asOwner(`UPDATE public.byra_time_entries SET hours = hours WHERE id = $1`)).toBeUndefined()
  })

  it('is written by the function alone: a session neither puts hours on an invoice nor takes them off', async () => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    const invoice = await insertDraft(firm)
    const set = (value: string | null) =>
      withUserContext(firm.ownerId, async (db) => {
        await db.query(`UPDATE public.byra_time_entries SET invoice_id = $2 WHERE id = $1`, [hours.id, value])
        return (await db.query<{ invoice_id: string | null }>(`SELECT invoice_id FROM public.byra_time_entries WHERE id = $1`, [hours.id])).rows[0]!.invoice_id
      })
    expect(await set(invoice)).toBeNull()
    await bill(firm, invoice, [hours])
    expect(await set(null)).toBe(invoice)
    expect(
      await sqlstateOf(() => withUserContext(firm.ownerId, (db) => db.query(`SELECT public.byra_time_bill($1, $2, '[]', '[]')`, [firm.teamId, invoice]))),
    ).toBe('42501')
  })

  it('takes all or none: billed already, changed since it was read, or another team\'s', async () => {
    const firm = await seedFirm()
    const other = await seedFirm()
    const first = await insertHours(firm)
    const second = await insertHours(firm)
    await bill(firm, await insertDraft(firm), [first])
    const invoice = await insertDraft(firm)
    expect(await sqlstateOf(() => bill(firm, invoice, [second, first]))).toBe('55006')
    expect(await invoiceOf(second.id)).toBeNull()
    await getPool().query(`UPDATE public.byra_time_entries SET billable_hours = 1 WHERE id = $1`, [second.id])
    expect(await sqlstateOf(() => bill(firm, invoice, [second]))).toBe('55006')
    const foreign = await insertHours(other)
    expect(await sqlstateOf(() => bill(firm, invoice, [foreign]))).toBe('55006')
  })

  it('never bills the same hour twice when two calls run at once', async () => {
    const firm = await seedFirm()
    const hours = [await insertHours(firm), await insertHours(firm), await insertHours(firm)]
    const drafts = [await insertDraft(firm), await insertDraft(firm)]
    const states = await Promise.all([sqlstateOf(() => bill(firm, drafts[0]!, hours)), sqlstateOf(() => bill(firm, drafts[1]!, [...hours].reverse()))])
    expect(states.filter((state) => state === undefined)).toHaveLength(1)
    expect(states.filter((state) => state === '55006')).toHaveLength(1)
    expect(new Set(await Promise.all(hours.map((row) => invoiceOf(row.id)))).size).toBe(1)
  })

  it('goes on a draft of the firm\'s own company only', async () => {
    const firm = await seedFirm()
    const other = await seedFirm()
    const hours = await insertHours(firm)
    expect(await sqlstateOf(async () => bill(firm, await insertDraft(other), [hours]))).toBe('22023')
    const sent = await insertDraft(firm)
    await getPool().query(`UPDATE public.invoices SET status = 'cancelled' WHERE id = $1`, [sent])
    expect(await sqlstateOf(() => bill(firm, sent, [hours]))).toBe('22023')
  })
})

describe('byrå time invoicing: hours come free again (pg)', () => {
  const period = (agreementId: string, start = '2026-11-01', end = '2026-11-30') => ({ agreement_id: agreementId, period_start: start, period_end: end })
  const billedPeriods = async (firm: Firm) =>
    (await getPool().query(`SELECT 1 FROM public.byra_billed_periods WHERE team_id = $1`, [firm.teamId])).rowCount

  it.each([
    ['deletes the draft', `DELETE FROM public.invoices WHERE id = $1`],
    ['cancels it', `UPDATE public.invoices SET status = 'cancelled' WHERE id = $1`],
  ])('when the firm\'s bookkeeper, who is not in the team, %s', async (_name, sql) => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    const invoice = await insertDraft(firm)
    await bill(firm, invoice, [hours], [period((await insertAgreement(getPool(), firm)).id)])
    await getPool().query(
      `INSERT INTO public.user_preferences (user_id, active_company_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET active_company_id = EXCLUDED.active_company_id`,
      [firm.outsiderId, firm.ownCompany],
    )
    await withUserContext(firm.outsiderId, async (db) => {
      expect((await db.query(sql, [invoice])).rowCount).toBe(1)
      // The bookkeeper reads neither table: look as the owner of the database, in the same transaction.
      await db.query('RESET ROLE')
      expect((await db.query(`SELECT invoice_id FROM public.byra_time_entries WHERE id = $1`, [hours.id])).rows).toEqual([{ invoice_id: null }])
      expect((await db.query(`SELECT 1 FROM public.byra_billed_periods WHERE team_id = $1`, [firm.teamId])).rowCount).toBe(0)
    })
  })

  it.each(['cancelled', 'credited'])('when the invoice is %s, and not when it is sent or paid', async (status) => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    const invoice = await insertDraft(firm)
    await bill(firm, invoice, [hours], [period((await insertAgreement(getPool(), firm)).id)])
    await getPool().query(`UPDATE public.invoices SET invoice_number = 'F1', status = 'sent' WHERE id = $1`, [invoice])
    expect([await invoiceOf(hours.id), await billedPeriods(firm)]).toEqual([invoice, 1])
    await getPool().query(`UPDATE public.invoices SET status = $2 WHERE id = $1`, [invoice, status])
    expect([await invoiceOf(hours.id), await billedPeriods(firm)]).toEqual([null, 0])
  })

  it('and by the foreign keys when the draft is gone', async () => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    const invoice = await insertDraft(firm)
    await bill(firm, invoice, [hours], [period((await insertAgreement(getPool(), firm)).id)])
    await getPool().query(`DELETE FROM public.invoices WHERE id = $1`, [invoice])
    expect([await invoiceOf(hours.id), await billedPeriods(firm)]).toEqual([null, 0])
  })

  it('bills an interval once, also when another interval overlaps it', async () => {
    const firm = await seedFirm()
    const agreement = await insertAgreement(getPool(), firm)
    await bill(firm, await insertDraft(firm), [], [period(agreement.id)])
    const again = async (start: string, end: string) => sqlstateOf(async () => bill(firm, await insertDraft(firm), [], [period(agreement.id, start, end)]))
    expect(await again('2026-11-01', '2026-11-30')).toBe('55006')
    expect(await again('2026-10-01', '2026-12-31')).toBe('55006')
    expect(await again('2026-12-01', '2026-12-31')).toBeUndefined()
  })
})

describe('byrå time invoicing: a locked week (pg)', () => {
  it('still takes a change of what is billed from who runs the team, and nothing else from anyone', async () => {
    const firm = await seedFirm()
    const hours = await insertHours(firm)
    await getPool().query(`INSERT INTO public.byra_time_weeks (team_id, user_id, week_start) VALUES ($1, $2, $3)`, [firm.teamId, firm.memberId, MONDAY])
    const as = (userId: string, set: string) =>
      sqlstateOf(() => withUserContext(userId, (db) => db.query(`UPDATE public.byra_time_entries SET ${set} WHERE id = $1`, [hours.id])))
    expect(await as(firm.memberId, 'billable_hours = 0')).toBe('55000')
    expect(await as(firm.ownerId, 'billable_hours = 0')).toBeUndefined()
    expect(await as(firm.ownerId, 'billable_hours = 0, hours = 3')).toBe('55000')
  })
})
