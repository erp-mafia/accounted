/**
 * The accounting firm's hours, from the agreement to the invoice draft,
 * through the real MCP tools and the services behind them, over a real
 * PostgREST and a Postgres with every migration replayed.
 *
 * What no mock can vouch for: that the reads name real columns, that a draft
 * written by the invoice builder passes the tables' own rules and is accepted
 * by byra_time_bill(), that the hours are never billed twice, that they come
 * free when the draft is deleted, and that a refused client leaves no draft.
 */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { saveInvoicingSettings } from '@/lib/byra/time/invoicing/agreements'
import { createTimeInvoices, type InvoicedClient } from '@/lib/byra/time/invoicing/create'
import { invoicingScope, loadTimeInvoicing } from '@/lib/byra/time/invoicing/load'
import { loadByraKeyFigures } from '@/lib/byra/time/invoicing/key-figures'
import { loadTimeInvoicingPage } from '@/lib/byra/time/invoicing/page'
import { loadLastHours } from '@/lib/byra/time/last-hours'
import { lineKey } from '@/lib/byra/time/week'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { TimeInvoicesSchema } from '@/lib/byra/time/invoicing/schemas'
import { createLogger } from '@/lib/logger'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import { insertAuthUser } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import type { PendingOperation } from '@/types'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
const log = createLogger('test/byra-invoicing')
const sql = async <T extends object>(text: string, values: unknown[] = []) => (await getPool().query<T>(text, values)).rows

function run<T>(name: string, args: Record<string, unknown>, firm: Firm, over: { userId?: string; companyId?: string; allowed?: string[] } = {}): Promise<T> {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no tool ${name}`)
  const actor = { type: 'api_key', id: randomUUID(), label: 'Test', ...(over.allowed ? { allowedCompanyIds: over.allowed } : {}) } as never
  return tool.execute(args, over.companyId ?? firm.own, over.userId ?? firm.owner, supabase, actor) as Promise<T>
}
async function refusal(call: Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown> }> {
  try {
    await call
  } catch (err) {
    return err as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error('not refused')
}

interface Firm {
  team: string
  owner: string
  member: string
  /** The firm's own company, which it invoices from. */
  own: string
  alfa: string
  beta: string
}

async function company(name: string, owner: string, team: string | null, org: string): Promise<string> {
  const id = randomUUID()
  await sql(`INSERT INTO public.companies (id, name, entity_type, created_by, team_id, org_number) VALUES ($1, $2, 'aktiebolag', $3, $4, $5)`, [id, name, owner, team, org])
  await sql(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [id, owner])
  await sql(`INSERT INTO public.company_settings (user_id, company_id, company_name, org_number, address_line1, postal_code, city, country, vat_registered) VALUES ($1, $2, $3, $4, 'Storgatan 1', '111 22', 'Stockholm', 'SE', true)`, [owner, id, name, org])
  if (team) await sql(`SELECT public.sync_team_to_company($1, $2)`, [id, team])
  return id
}

async function seedFirm(rate: number | null = 900): Promise<Firm> {
  const team = randomUUID()
  const [owner, member, clientUser] = [await insertAuthUser(), await insertAuthUser(), await insertAuthUser()]
  await sql(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [team, owner])
  await sql(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`, [team, owner, member])
  const own = await company('Byrån AB', owner, null, '556677-8899')
  const alfa = await company('Alfa AB', clientUser, team, '556036-0793')
  const beta = await company('Beta AB', clientUser, team, '556016-0680')
  const settings = await saveInvoicingSettings(supabase, { teamId: team, userId: owner, manages: true }, { company_id: own, default_hourly_rate: rate })
  if (!settings.ok) throw new Error(settings.messageEn)
  return { team, owner, member, own, alfa, beta }
}

async function hours(firm: Firm, rows: Array<{ company?: string; client?: string; activity?: string; on: string; hours: number; billable?: number; note?: string }>): Promise<string[]> {
  const ids: string[] = []
  for (const row of rows) {
    const [made] = await sql<{ id: string }>(
      `INSERT INTO public.byra_time_entries (team_id, user_id, kind, company_id, client_name, activity, worked_on, hours, billable_hours, note, source, created_by)
       VALUES ($1, $2, 'client', $3, $4, $5, $6, $7, $8, $9, 'app', $2) RETURNING id`,
      [firm.team, firm.member, row.company ?? null, row.client ?? null, row.activity ?? null, row.on, row.hours, row.billable ?? row.hours, row.note ?? null],
    )
    ids.push(made!.id)
  }
  return ids
}

type ToInvoice = { clients: Array<{ company_id: string | null; client_name: string; hours: number; value: number | null; amount: number; customer_id: string | null; time_entry_ids: string[]; waiting: { hours: number; until: string } | null; activities_without_price: unknown[]; lines: Array<{ kind: string; hours: number; unit_price: number; amount: number }> }> }
const toInvoice = (firm: Firm, through: string) => run<ToInvoice>('gnubok_list_byra_time_to_invoice', { through }, firm)

async function scopeOf(firm: Firm) {
  const scope = await invoicingScope(supabase, { teamId: firm.team, userId: firm.owner, manages: true })
  if (!scope.ok) throw new Error(scope.messageEn)
  return scope.data
}
async function draft(firm: Firm, input: Record<string, unknown>, mayCreateCustomer = true): Promise<InvoicedClient[]> {
  return (await createTimeInvoices(await scopeOf(firm), TimeInvoicesSchema.parse(input), { mayCreateCustomer, log })).clients
}
const draftsOf = (firm: Firm) =>
  sql<{ id: string; status: string; invoice_number: string | null; subtotal: string; vat_amount: string; customer: string }>(
    `SELECT i.id, i.status, i.invoice_number, i.subtotal, i.vat_amount, c.name AS customer FROM public.invoices i JOIN public.customers c ON c.id = i.customer_id WHERE i.company_id = $1 ORDER BY c.name`,
    [firm.own],
  )

describe("invoicing the firm's hours", () => {
  it('makes a draft per client, on a card made from the client, and never bills an hour twice', async () => {
    const firm = await seedFirm()
    const ids = await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 1.5, note: 'Hemlig anteckning' },
      { company: firm.alfa, activity: 'Lön', on: '2026-11-10', hours: 0.33 },
      { company: firm.alfa, activity: 'Bokslut', on: '2026-11-12', hours: 2, billable: 0 },
      { company: firm.beta, activity: 'Lön', on: '2026-11-12', hours: 1 },
      { company: firm.alfa, activity: 'Lön', on: '2026-12-01', hours: 4 },
    ])
    const before = await toInvoice(firm, '2026-11-30')
    expect(before.clients.map((c) => [c.client_name, c.hours, c.amount, c.value])).toEqual([
      ['Alfa AB', 1.83, 1647, 1647],
      ['Beta AB', 1, 900, 900],
    ])

    const made = await draft(firm, { through: '2026-11-30', clients: [{ company_id: firm.alfa, expected_amount: 1647 }, { company_id: firm.beta }] })
    expect(made.map((c) => [c.client_name, c.status, c.amount, c.customer_created, c.refusal])).toEqual([
      ['Alfa AB', 'created', 1647, true, null],
      ['Beta AB', 'created', 900, true, null],
    ])
    // Unnumbered drafts, with VAT on top and nothing of the note in them.
    const invoices = await draftsOf(firm)
    expect(invoices.map((i) => [i.customer, i.status, i.invoice_number, Number(i.subtotal), Number(i.vat_amount)])).toEqual([
      ['Alfa AB', 'draft', null, 1647, 411.75],
      ['Beta AB', 'draft', null, 900, 225],
    ])
    const items = await sql<{ description: string; quantity: string; unit: string }>(`SELECT description, quantity, unit FROM public.invoice_items WHERE invoice_id = $1`, [made[0]!.invoice_id])
    expect(items).toHaveLength(1)
    expect([Number(items[0]!.quantity), items[0]!.unit]).toEqual([1.83, 'tim'])
    expect(JSON.stringify(items)).not.toContain('Hemlig')

    // The hours are on the invoice: not listed again, not billed again, and closed to change.
    expect((await toInvoice(firm, '2026-11-30')).clients).toEqual([])
    expect((await draft(firm, { through: '2026-11-30', clients: [{ company_id: firm.alfa }] }))[0]).toMatchObject({ status: 'refused', refusal: { details: { reason: 'nothing_to_invoice' } } })
    expect(await draftsOf(firm)).toHaveLength(2)
    expect(await refusal(run('gnubok_update_byra_time', { time_entry_id: ids[0], changes: { hours: 9 } }, firm, { userId: firm.member }))).toMatchObject({ code: 'CONFLICT', details: { reason: 'on_invoice' } })
    const listed = await run<{ entries: Array<{ time_entry_id: string; invoiced: boolean }> }>('gnubok_list_byra_time', { from: '2026-11-01', to: '2026-11-30' }, firm, { userId: firm.member })
    expect(listed.entries.find((e) => e.time_entry_id === ids[0])?.invoiced).toBe(true)
    expect(listed.entries.find((e) => e.time_entry_id === ids[2])?.invoiced).toBe(false)

    // The next month meets the card the first one made, and the draft deleted frees its hours.
    expect((await toInvoice(firm, '2026-12-31')).clients.map((c) => [c.client_name, c.hours, c.customer_id !== null])).toEqual([['Alfa AB', 4, true]])
    await sql(`DELETE FROM public.invoice_items WHERE invoice_id = $1`, [made[0]!.invoice_id])
    await sql(`DELETE FROM public.invoices WHERE id = $1`, [made[0]!.invoice_id])
    expect((await toInvoice(firm, '2026-11-30')).clients.map((c) => [c.client_name, c.hours])).toEqual([['Alfa AB', 1.83]])
  })

  it('bills a fixed price once per interval, and only the hours above a cap', async () => {
    const firm = await seedFirm()
    const set = (args: Record<string, unknown>) => run<{ agreement: { agreement_id: string; model: string } }>('gnubok_set_byra_agreement', args, firm)
    await set({ company_id: firm.alfa, model: 'fixed', fixed_price: 3000, billing_interval: 'month', starts_on: '2026-10-01', activity_prices: [{ activity: 'Rådgivning', hourly_rate: 1500 }] })
    await set({ company_id: firm.beta, model: 'capped', fixed_price: 2000, billing_interval: 'month', included_hours: 2, hourly_rate: 1000, starts_on: '2026-11-01' })
    await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 5 },
      { company: firm.alfa, activity: 'Rådgivning', on: '2026-11-04', hours: 1 },
      { company: firm.beta, activity: 'Lön', on: '2026-11-05', hours: 3 },
      { company: firm.beta, activity: 'Lön', on: '2026-12-05', hours: 1 },
    ])
    const shown = await toInvoice(firm, '2026-12-10')
    // Alfa: October and November at 3 000 and an hour of advice. Beta: November, and one hour above two.
    expect(shown.clients.map((c) => [c.client_name, c.amount, c.waiting])).toEqual([
      ['Alfa AB', 7500, null],
      ['Beta AB', 3000, { hours: 1, until: '2026-12-31' }],
    ])
    const made = await draft(firm, { through: '2026-12-10', clients: [{ company_id: firm.alfa }, { company_id: firm.beta }] })
    expect(made.map((c) => [c.status, c.amount])).toEqual([['created', 7500], ['created', 3000]])
    // Both intervals are billed: what is left is December, which has not ended.
    expect((await toInvoice(firm, '2026-12-10')).clients.map((c) => [c.client_name, c.amount, c.waiting?.hours])).toEqual([['Beta AB', 0, 1]])
    expect((await toInvoice(firm, '2026-12-31')).clients.map((c) => [c.client_name, c.amount])).toEqual([['Alfa AB', 3000], ['Beta AB', 2000]])
    // Another start inside what is billed is refused, with the first day that works.
    expect(await refusal(set({ company_id: firm.alfa, model: 'fixed', fixed_price: 3500, billing_interval: 'quarter', starts_on: '2026-10-01' }))).toMatchObject({ code: 'CONFLICT', details: { earliest_starts_on: '2026-12-01' } })
    expect((await run<{ agreements: Array<{ client_name: string; model: string }> }>('gnubok_list_byra_agreements', {}, firm)).agreements.map((a) => [a.client_name, a.model])).toEqual([['Alfa AB', 'fixed'], ['Beta AB', 'capped']])
  })

  it('refuses one client in words and leaves no draft, while the others get theirs', async () => {
    const firm = await seedFirm(null)
    const [, chosen] = await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 1 },
      { company: firm.beta, activity: 'Lön', on: '2026-11-03', hours: 2 },
      { company: firm.beta, activity: 'Lön', on: '2026-11-04', hours: 3 },
      { client: 'Gamma HB', activity: 'Lön', on: '2026-11-03', hours: 1 },
    ])
    await run('gnubok_set_byra_agreement', { company_id: firm.beta, model: 'hourly', hourly_rate: 800 }, firm)
    await run('gnubok_set_byra_agreement', { client_name: 'Gamma HB', model: 'hourly', hourly_rate: 700 }, firm)
    const made = await draft(firm, { through: '2026-11-30', clients: [{ company_id: firm.alfa }, { company_id: firm.beta, time_entry_ids: [chosen], expected_amount: 1600 }, { client_name: 'gamma hb' }] })
    expect(made.map((c) => [c.client_name, c.status, c.refusal?.details?.reason])).toEqual([
      ['Alfa AB', 'refused', 'price_missing'],
      ['Beta AB', 'created', undefined],
      ['Gamma HB', 'refused', 'customer_missing'],
    ])
    expect(await draftsOf(firm)).toHaveLength(1)
    // The hour left out waits for the next invoice; the amount shown has to hold.
    expect((await toInvoice(firm, '2026-11-30')).clients.find((c) => c.company_id === firm.beta)?.hours).toBe(3)
    const [stale] = await draft(firm, { through: '2026-11-30', clients: [{ company_id: firm.beta, expected_amount: 1 }] })
    expect(stale).toMatchObject({ status: 'refused', refusal: { details: { reason: 'hours_changed' } } })
    const [noCard] = await draft(await seedWithHour(), { through: '2026-11-30', clients: [{ company_id: lastAlfa }] }, false)
    expect(noCard).toMatchObject({ status: 'refused', refusal: { code: 'FORBIDDEN', details: { required_scope: 'customers:write' } } })
  })

  let lastAlfa = ''
  async function seedWithHour(): Promise<Firm> {
    const firm = await seedFirm()
    await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 1 }])
    lastAlfa = firm.alfa
    return firm
  }

  it('takes the draft away again when the hours were billed or changed in between', async () => {
    const firm = await seedWithHour()
    const input = { through: '2026-11-30', clients: [{ company_id: firm.alfa }] }
    // Two at once: one draft, and one client told that the hours are gone.
    const both = (await Promise.all([draft(firm, input), draft(firm, input)])).flat()
    expect(both.map((c) => c.status).sort()).toEqual(['created', 'refused'])
    expect(await draftsOf(firm)).toHaveLength(1)
  })

  it('stages through MCP, books nothing, and makes what the approver saw', async () => {
    const firm = await seedFirm()
    await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 1 },
      { client: 'Gamma HB', activity: 'Lön', on: '2026-11-03', hours: 1 },
    ])
    const stage = () =>
      run<{ operation_id: string; preview: Record<string, unknown> }>(
        'gnubok_invoice_byra_time',
        { through: '2026-11-30', clients: [{ company_id: firm.alfa }, { client_name: 'Gamma HB' }], __keyScopes: ['invoices:write', 'customers:write'] },
        firm,
      )
    const staged = await stage()
    expect(staged.preview.total_excl_vat).toBe(900)
    expect(staged.preview.clients_left_out).toHaveLength(1)
    expect(await draftsOf(firm)).toHaveLength(0)
    const [row] = await sql<{ params: { clients: Array<{ expected_amount: number }> }; operation_type: string }>(`SELECT params, operation_type FROM public.pending_operations WHERE id = $1`, [staged.operation_id])
    expect(row!.operation_type).toBe('create_byra_time_invoices')
    expect(row!.params.clients).toEqual([expect.objectContaining({ company_id: firm.alfa, expected_amount: 900 })])

    // Hours added after the approver looked: refused rather than billed unseen.
    const [extra] = await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: '2026-11-04', hours: 1 }])
    const approve = async (id: string) => {
      const [operation] = await sql<PendingOperation>(`SELECT * FROM public.pending_operations WHERE id = $1`, [id])
      return commitPendingOperation(supabase, firm.owner, firm.own, operation!, { commitMethod: 'user_accept' })
    }
    expect(await approve(staged.operation_id)).toMatchObject({ status: 'rejected', http_status: 409 })
    expect(await draftsOf(firm)).toHaveLength(0)
    await sql(`DELETE FROM public.byra_time_entries WHERE id = $1`, [extra])
    expect(await approve((await stage()).operation_id)).toMatchObject({ status: 'committed' })
    expect((await draftsOf(firm)).map((i) => [i.customer, i.status, Number(i.subtotal)])).toEqual([['Alfa AB', 'draft', 900]])
  })

  it('makes a customer card only for a key that may, and an approval invoices the card the approver saw', async () => {
    const firm = await seedFirm()
    await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 1 }])
    const stage = (scopes?: string[]) =>
      run<{ operation_id: string }>('gnubok_invoice_byra_time', { through: '2026-11-30', clients: [{ company_id: firm.alfa }], ...(scopes ? { __keyScopes: scopes } : {}) }, firm)
    const refused = { code: 'FORBIDDEN', details: { reason: 'customer_missing', required_scope: 'customers:write' } }
    expect(await refusal(stage(['invoices:write']))).toMatchObject(refused)
    expect(await refusal(stage())).toMatchObject(refused)
    const cards = () => sql<{ id: string }>(`SELECT id FROM public.customers WHERE company_id = $1`, [firm.own])
    expect(await cards()).toHaveLength(0)

    // A card that is there needs no further right, and the approval is held to it.
    const [card] = await sql<{ id: string }>(
      `INSERT INTO public.customers (user_id, company_id, name, customer_type, org_number) VALUES ($1, $2, 'Alfa AB', 'swedish_business', '556036-0793') RETURNING id`,
      [firm.owner, firm.own],
    )
    const staged = await stage(['invoices:write'])
    const [operation] = await sql<PendingOperation>(`SELECT * FROM public.pending_operations WHERE id = $1`, [staged.operation_id])
    expect(operation!.params).toMatchObject({ clients: [{ company_id: firm.alfa, customer_id: card!.id }] })
    await sql(`DELETE FROM public.customers WHERE id = $1`, [card!.id])
    expect(await commitPendingOperation(supabase, firm.owner, firm.own, operation!, { commitMethod: 'user_accept' })).toMatchObject({ status: 'rejected' })
    expect(await cards()).toHaveLength(0)
    expect(await draftsOf(firm)).toHaveLength(0)
  })

  it("is the firm's owners' and admins', on the company it invoices from, with a key that is not limited", async () => {
    const firm = await seedWithHour()
    expect(await refusal(run('gnubok_list_byra_time_to_invoice', {}, firm, { userId: firm.member }))).toMatchObject({ code: 'FORBIDDEN' })
    expect(await refusal(run('gnubok_list_byra_time_to_invoice', {}, firm, { companyId: firm.alfa }))).toMatchObject({ code: 'FORBIDDEN', details: { invoicing_company_id: firm.own } })
    expect(await refusal(run('gnubok_list_byra_agreements', {}, firm, { allowed: [firm.own] }))).toMatchObject({ code: 'FORBIDDEN' })
    // A client that leaves the firm pays for the hours done, and keeps its own details to itself.
    await sql(`UPDATE public.companies SET team_id = NULL WHERE id = $1`, [firm.alfa])
    const { clients } = await loadTimeInvoicing(await scopeOf(firm), '2026-11-30')
    expect(clients.map((c) => [c.client_name, c.bill.amount, c.customer_can_be_created])).toEqual([['Alfa AB', 900, false]])
  })
})

describe('what the firm earns per hour', () => {
  afterEach(() => vi.useRealTimers())

  interface Earnings {
    period: { from: string; to: string }
    total: { hours: number; amount: number; per_hour: number | null }
    clients: Array<{ client_name: string; hours: number; amount: number; per_hour: number | null; activities_without_price: unknown[] }>
    activities: Array<{ activity: string | null; hours: number; per_hour: number | null }>
    time: { worked_hours: number; billable_hours: number; billable_share: number }
    to_invoice: { through: string; clients: number; hours: number; amount: number }
  }
  const earnings = (firm: Firm, from: string, to: string) => run<Earnings>('gnubok_get_byra_earnings', { from, to }, firm)

  it('gives the same figure before and after the invoice is made, and follows a price changed on the draft', async () => {
    // What is left to invoice counts the quarters that have ended, so the day is held in the last quarter of the hours' year.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T09:00:00Z') })
    const firm = await seedFirm()
    await run('gnubok_set_byra_agreement', { company_id: firm.beta, model: 'fixed', fixed_price: 6000, billing_interval: 'quarter', starts_on: '2026-07-01' }, firm)
    await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-08-03', hours: 2 },
      { company: firm.alfa, activity: 'Bokslut', on: '2026-08-12', hours: 1, billable: 0 },
      { company: firm.alfa, activity: 'Lön', on: '2026-09-02', hours: 2 },
      { company: firm.beta, activity: 'Lön', on: '2026-08-05', hours: 5 },
      { client: 'Gamla Kunden', activity: 'Moms', on: '2026-08-05', hours: 1 },
    ])
    await sql(
      `INSERT INTO public.byra_time_entries (team_id, user_id, kind, worked_on, hours, billable_hours, source, created_by)
       VALUES ($1, $2, 'internal', '2026-08-06', 2, 0, 'app', $2), ($1, $2, 'absence', '2026-08-07', 8, 0, 'app', $2)`,
      [firm.team, firm.member],
    )
    const august = await earnings(firm, '2026-08', '2026-08')
    expect(august.clients.map((c) => [c.client_name, c.hours, c.amount, c.per_hour])).toEqual([
      ['Beta AB', 5, 2000, 400],
      ['Alfa AB', 3, 1800, 600],
      ['Gamla Kunden', 1, 900, 900],
    ])
    expect(august.total).toEqual({ hours: 9, amount: 4700, per_hour: 522.22 })
    expect(august.activities.map((a) => [a.activity, a.hours, a.per_hour])).toEqual([
      ['Bokslut', 1, 0],
      ['Lön', 7, 542.86],
      ['Moms', 1, 900],
    ])
    // Internal hours are work, but for no client; absence is not work.
    expect(august.time).toEqual({ worked_hours: 11, billable_hours: 8, billable_share: 73 })

    // Invoiced together with September and July: August keeps its part.
    const made = await draft(firm, { through: '2026-09-30', clients: [{ company_id: firm.alfa }, { company_id: firm.beta }] })
    expect(made.map((c) => [c.status, c.amount])).toEqual([['created', 3600], ['created', 6000]])
    const after = await earnings(firm, '2026-08', '2026-08')
    expect(after.clients).toEqual(august.clients)
    expect(after.to_invoice).toMatchObject({ hours: 1, amount: 900 })

    await sql(`UPDATE public.invoices SET subtotal = 1800 WHERE id = $1`, [made[0]!.invoice_id])
    expect((await earnings(firm, '2026-08', '2026-08')).clients.find((c) => c.client_name === 'Alfa AB')).toMatchObject({ amount: 900, per_hour: 300 })

    // The firm began in August: the fixed price of July has no hours to stand against.
    const third = await earnings(firm, '2026-07', '2026-09')
    expect(third.period).toEqual({ from: '2026-08-01', to: '2026-09-30' })
    expect(third.clients.find((c) => c.client_name === 'Beta AB')).toMatchObject({ amount: 4000 })
    // A month before any hours is empty, not an error.
    expect(await earnings(firm, '2026-01', '2026-01')).toMatchObject({ clients: [], activities: [], total: { hours: 0, amount: 0, per_hour: null } })
  })

  it('names the hours without a price, and is for the firm\'s owners and admins', async () => {
    const firm = await seedFirm(null)
    await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: '2026-08-03', hours: 2 }])
    const shown = await earnings(firm, '2026-08', '2026-08')
    expect(shown.clients).toEqual([expect.objectContaining({ client_name: 'Alfa AB', per_hour: null, activities_without_price: ['Lön'] })])
    expect(shown.total.per_hour).toBeNull()
    expect(await refusal(run('gnubok_get_byra_earnings', {}, firm, { userId: firm.member }))).toMatchObject({ code: 'FORBIDDEN' })
    expect(await refusal(earnings(firm, '2026-08', '2099-01'))).toMatchObject({ code: 'VALIDATION_ERROR', details: { field: 'to' } })
  })

  it('opens the page on the last quarter, or the last month for a firm that has just begun', async () => {
    const firm = await seedFirm()
    const page = async (period?: string, userId = firm.owner) => loadByraKeyFigures(supabase, supabase, userId, { period })
    expect(await page()).toMatchObject({ preset: 'month', firmRate: 900, refusal: null, earnings: { clients: [] } })
    expect((await page('12m'))?.preset).toBe('12m')
    // Hours of the running month are no month that has ended.
    const thisMonth = `${todayIsoStockholm().slice(0, 7)}-01`
    await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: thisMonth, hours: 1 }])
    expect((await page())?.earnings?.clients).toEqual([])
    await hours(firm, [{ company: firm.alfa, activity: 'Lön', on: addDaysIso(addMonthsIso(thisMonth, -3), 1), hours: 1 }])
    expect((await page('12m'))?.earnings?.clients.map((client) => client.per_hour)).toEqual([900])
    expect(await page(undefined, firm.member)).toBeNull()
    await sql(`DELETE FROM public.byra_invoicing WHERE team_id = $1`, [firm.team])
    expect(await page()).toMatchObject({ earnings: null, refusal: null })
  })

  it('remembers how long the same work took last, for the person who did it', async () => {
    const firm = await seedFirm()
    expect(await loadLastHours(supabase, firm.team, firm.member)).toBeNull()
    const today = todayIsoStockholm()
    await hours(firm, [
      { company: firm.alfa, activity: 'Bankavstämning', on: addDaysIso(today, -40), hours: 3 },
      { company: firm.alfa, activity: 'bankavstämning', on: addDaysIso(today, -10), hours: 1.5 },
      { company: firm.beta, activity: 'Bankavstämning', on: addDaysIso(today, -5), hours: 4 },
    ])
    const last = await loadLastHours(supabase, firm.team, firm.member)
    expect(last?.[lineKey({ kind: 'client', company_id: firm.alfa, client_name: null, activity: 'Bankavstämning' })]).toBe(1.5)
    expect(await loadLastHours(supabase, firm.team, firm.owner)).toBeNull()
  })

  it('keeps the company the firm invoices from once a fixed price is invoiced', async () => {
    const firm = await seedFirm()
    await run('gnubok_set_byra_agreement', { company_id: firm.beta, model: 'fixed', fixed_price: 3000, billing_interval: 'month', starts_on: '2026-08-01' }, firm)
    const other = await company('Andra AB', firm.owner, null, '556703-7485')
    const move = () => saveInvoicingSettings(supabase, { teamId: firm.team, userId: firm.owner, manages: true }, { company_id: other, default_hourly_rate: 900 })
    await draft(firm, { through: '2026-08-31', clients: [{ company_id: firm.beta }] })
    expect(await move()).toMatchObject({ ok: false, code: 'CONFLICT' })
  })
})

describe('the page Fakturera tid', () => {
  const page = async (firm: Firm, month?: string, userId = firm.owner) => {
    const data = await loadTimeInvoicingPage(supabase, supabase, userId, { month })
    if (!data) throw new Error('no page')
    return data
  }

  it("lists what is to be invoiced, the firm's invoices of hours alone, and every client with what it pays", async () => {
    const firm = await seedFirm()
    await hours(firm, [
      { company: firm.alfa, activity: 'Lön', on: '2026-11-03', hours: 2 },
      { client: 'Gamla Kunden', activity: 'Moms', on: '2026-11-04', hours: 1 },
    ])
    const before = await page(firm, '2026-11')
    expect(before).toMatchObject({ through: '2026-11-30', refusal: null, settings: { company_id: firm.own, default_hourly_rate: 900 } })
    // The people of the firm reach its clients too: those are offered last.
    expect(before.companies.map((company) => [company.name, company.isClient])).toEqual([
      ['Byrån AB', false],
      ['Alfa AB', true],
      ['Beta AB', true],
    ])
    expect(before.ready!.clients.map((client) => [client.client_name, client.bill.amount])).toEqual([
      ['Alfa AB', 1800],
      ['Gamla Kunden', 900],
    ])
    expect(before.ready!.agreements.map((row) => [row.client_name, row.agreement])).toEqual([
      ['Alfa AB', null],
      ['Beta AB', null],
      ['Gamla Kunden', null],
    ])
    expect(before.ready!.invoiced).toEqual([])

    // A fixed price alone makes an invoice with no hours on it; an ordinary invoice has nothing to do with time.
    await run('gnubok_set_byra_agreement', { company_id: firm.beta, model: 'fixed', fixed_price: 3000, billing_interval: 'month', starts_on: '2026-11-01' }, firm)
    const made = await draft(firm, { through: '2026-11-30', clients: [{ company_id: firm.alfa }, { company_id: firm.beta }] })
    expect(made.map((client) => client.status)).toEqual(['created', 'created'])
    await sql(
      `INSERT INTO public.invoices (user_id, company_id, customer_id, invoice_date, due_date, status, currency, subtotal, vat_amount, total)
       SELECT user_id, company_id, customer_id, invoice_date, due_date, 'draft', 'SEK', 10, 0, 10 FROM public.invoices WHERE company_id = $1 LIMIT 1`,
      [firm.own],
    )
    const after = await page(firm, '2026-11')
    expect(after.ready!.invoiced.map((row) => [row.customer_name, row.hours, row.subtotal, row.status]).sort()).toEqual([
      ['Alfa AB', 2, 1800, 'draft'],
      ['Beta AB', 0, 3000, 'draft'],
    ])
    // One of both, a fixed price and the hours above it, is listed once with its hours.
    await run('gnubok_set_byra_agreement', { company_id: firm.beta, model: 'capped', fixed_price: 3000, included_hours: 1, hourly_rate: 1000, billing_interval: 'month', starts_on: '2026-11-01' }, firm)
    await hours(firm, [{ company: firm.beta, activity: 'Lön', on: '2026-12-02', hours: 3 }])
    await draft(firm, { through: '2026-12-31', clients: [{ company_id: firm.beta }] })
    expect((await page(firm, '2026-11')).ready!.invoiced.filter((row) => row.customer_name === 'Beta AB').map((row) => [row.hours, row.subtotal]).sort()).toEqual([
      [0, 3000],
      [3, 5000],
    ])
    expect(after.ready!.clients.map((client) => client.client_name)).toEqual(['Gamla Kunden'])
    expect(after.ready!.agreements.find((row) => row.company_id === firm.beta)?.agreement).toMatchObject({ model: 'fixed', fixed_price: 3000 })
  })

  it('opens on the current month when the last one has nothing left, and never on one to come', async () => {
    const firm = await seedFirm()
    expect((await page(firm)).isThisMonth).toBe(true)
    expect((await page(firm, '2099-01')).isThisMonth).toBe(true)
    expect((await page(firm, 'nonsense')).isThisMonth).toBe(true)
  })

  it('is for the owners and admins of the firm, and prices only for one who keeps its books', async () => {
    const firm = await seedFirm()
    expect(await loadTimeInvoicingPage(supabase, supabase, firm.member)).toBeNull()
    await sql(`UPDATE public.team_members SET role = 'admin' WHERE team_id = $1 AND user_id = $2`, [firm.team, firm.member])
    const shut = await page(firm, undefined, firm.member)
    expect(shut.ready).toBeNull()
    expect(shut.refusal).toMatchObject({ ok: false })
  })
})
