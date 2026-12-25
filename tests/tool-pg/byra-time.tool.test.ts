/**
 * The accounting firm's time register through the real MCP tools, over a real
 * PostgREST and a Postgres with every migration replayed: the service role,
 * as the MCP server and v1 run it.
 *
 * What no mock can vouch for: that a repeated reference updates one row, that
 * a locked week refuses a change and lets the same rows pass, that a member
 * never reads a colleague's hours and an owner never a colleague's absence
 * beyond its sum, and that hours come back as numbers.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { tools } from '@/extensions/general/mcp-server/server'
import { loadByraTimePage } from '@/lib/byra/time/load'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { insertAuthUser, insertFiscalPeriod, insertPostedJournalEntry } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'
import { sessionClient } from './session-client'

beforeAll(installClaimsAuthUid)

const supabase = createToolPgClient()

function run<T>(name: string, args: Record<string, unknown>, userId: string, allowed?: string[]): Promise<T> {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error(`no tool ${name}`)
  const actor = allowed ? ({ type: 'api_key', allowedCompanyIds: allowed } as never) : undefined
  return tool.execute(args, '', userId, supabase, actor) as Promise<T>
}
async function refusal(call: Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown> }> {
  try {
    await call
  } catch (err) {
    return err as { code?: string; details?: Record<string, unknown> }
  }
  throw new Error('not refused')
}

async function seedByra() {
  const team = randomUUID()
  const [owner, member, clientUser] = [await insertAuthUser(), await insertAuthUser(), await insertAuthUser()]
  await getPool().query(`INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`, [team, owner])
  await getPool().query(`INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')`, [team, owner, member])
  const clients: string[] = []
  for (const name of ['Alfa AB', 'Beta AB']) {
    const id = randomUUID()
    await getPool().query(`INSERT INTO public.companies (id, name, entity_type, created_by, team_id) VALUES ($1, $2, 'aktiebolag', $3, $4)`, [id, name, clientUser, team])
    await getPool().query(`INSERT INTO public.company_members (company_id, user_id, role, source) VALUES ($1, $2, 'owner', 'direct')`, [id, clientUser])
    await getPool().query(`SELECT public.sync_team_to_company($1, $2)`, [id, team])
    clients.push(id)
  }
  return { team, owner, member, clientUser, alfa: clients[0]!, beta: clients[1]! }
}

interface Entry {
  time_entry_id: string
  user_id: string
  kind: string
  client_name: string | null
  hours: number
  billable_hours: number
  source: string
  external_reference: string | null
}
type Entries = { entries: Entry[]; next_cursor?: string | null }
const count = async (team: string) => (await getPool().query<{ n: number }>(`SELECT count(*)::int AS n FROM public.byra_time_entries WHERE team_id = $1`, [team])).rows[0]!.n

describe('the firm’s time tools on the service role', () => {
  it('logs once however often it is sent, changes, sums and removes', async () => {
    const b = await seedByra()
    const entries = [
      { external_reference: 'p-1', company_id: b.alfa, activity: 'Lön', date: '2026-12-16', hours: 1.33 },
      { external_reference: 'p-2', client_name: 'Gamma HB', date: '2026-12-16', hours: 2, billable_hours: 0 },
      { external_reference: 'p-3', kind: 'internal', activity: 'Möten', date: '2026-12-17', hours: 1 },
    ]
    const first = await run<Entries>('gnubok_log_byra_time', { entries }, b.member)
    expect(first.entries.map((e) => [e.external_reference, e.client_name, e.hours, e.billable_hours, e.source])).toEqual([
      ['p-1', 'Alfa AB', 1.33, 1.33, 'agent'],
      ['p-2', 'Gamma HB', 2, 0, 'agent'],
      ['p-3', null, 1, 0, 'agent'],
    ])
    const again = await run<Entries>('gnubok_log_byra_time', { entries }, b.member)
    expect(again.entries.map((e) => e.time_entry_id)).toEqual(first.entries.map((e) => e.time_entry_id))
    expect(await count(b.team)).toBe(3)

    const changed = await run<Entry>('gnubok_update_byra_time', { time_entry_id: first.entries[0]!.time_entry_id, changes: { hours: 2 } }, b.member)
    expect([changed.hours, changed.billable_hours]).toEqual([2, 2])

    const { weeks } = await run<{ weeks: unknown[] }>('gnubok_byra_time_weeks', { from: '2026-12-16', to: '2026-12-16' }, b.member)
    expect(weeks).toEqual([
      expect.objectContaining({ user_id: b.member, week_start: '2026-12-14', worked_hours: 5, billable_hours: 2, internal_hours: 1, absence_hours: 0, locked_at: null }),
    ])

    await run('gnubok_remove_byra_time', { time_entry_id: first.entries[2]!.time_entry_id }, b.member)
    expect(await count(b.team)).toBe(2)
  })

  it('previews without writing', async () => {
    const b = await seedByra()
    const preview = await run<Entries & { dry_run: boolean }>(
      'gnubok_log_byra_time',
      { entries: [{ external_reference: 'x', company_id: b.alfa, date: '2026-12-16', hours: 1 }], dry_run: true },
      b.member,
    )
    expect([preview.dry_run, preview.entries[0]!.time_entry_id, await count(b.team)]).toEqual([true, null, 0])
  })

  it('refuses changes to a locked week, and lets the same rows pass', async () => {
    const b = await seedByra()
    const entry = { external_reference: 'p-1', company_id: b.alfa, date: '2026-12-16', hours: 1 }
    const { entries } = await run<Entries>('gnubok_log_byra_time', { entries: [entry] }, b.member)
    const lock = await run<{ week_start: string; locked_at: string | null }>('gnubok_lock_byra_time_week', { week: '2026-12-18', locked: true }, b.member)
    expect([lock.week_start, lock.locked_at !== null]).toEqual(['2026-12-14', true])

    expect(await run<Entries>('gnubok_log_byra_time', { entries: [entry] }, b.member)).toMatchObject({ entries: [{ hours: 1 }] })
    const refused = await refusal(run('gnubok_log_byra_time', { entries: [{ ...entry, hours: 2 }] }, b.member))
    expect(refused).toMatchObject({ code: 'CONFLICT', details: { reason: 'week_locked', locked_weeks: [{ user_id: b.member, week_start: '2026-12-14' }] } })
    expect((await refusal(run('gnubok_remove_byra_time', { time_entry_id: entries[0]!.time_entry_id }, b.member))).code).toBe('CONFLICT')

    await run('gnubok_lock_byra_time_week', { week: '2026-12-18', locked: false }, b.member)
    expect(await run<Entries>('gnubok_log_byra_time', { entries: [{ ...entry, hours: 2 }] }, b.member)).toMatchObject({ entries: [{ hours: 2 }] })
  })

  it('shows a member their own, an owner the team’s client hours, and others’ absence as a sum alone', async () => {
    const b = await seedByra()
    await run(
      'gnubok_log_byra_time',
      {
        entries: [
          { external_reference: 'm-1', company_id: b.alfa, date: '2026-12-16', hours: 3 },
          { external_reference: 'm-2', kind: 'absence', date: '2026-12-17', hours: 8 },
        ],
      },
      b.member,
    )
    await run('gnubok_log_byra_time', { entries: [{ external_reference: 'o-1', kind: 'internal', date: '2026-12-16', hours: 1 }] }, b.owner)

    const seen = async (userId: string) => (await run<Entries>('gnubok_list_byra_time', {}, userId)).entries.map((e) => e.external_reference).sort()
    expect(await seen(b.member)).toEqual(['m-1', 'm-2'])
    expect(await seen(b.owner)).toEqual(['m-1', 'o-1'])

    const sums = async (userId: string) =>
      (await run<{ weeks: Array<{ user_id: string; absence_hours: number }> }>('gnubok_byra_time_weeks', { from: '2026-12-14', to: '2026-12-20' }, userId)).weeks
    expect((await sums(b.owner)).find((w) => w.user_id === b.member)?.absence_hours).toBe(8)
    expect((await sums(b.member)).map((w) => w.user_id)).toEqual([b.member])
  })

  it('keeps to the person’s place in the team and the key’s companies', async () => {
    const b = await seedByra()
    const on = (company_id: string, extra: Record<string, unknown> = {}) => ({ entries: [{ external_reference: randomUUID(), company_id, date: '2026-12-16', hours: 1, ...extra }] })
    // A colleague's hours: an owner may write them, a member may not.
    expect((await refusal(run('gnubok_log_byra_time', on(b.alfa, { user_id: b.owner }), b.member))).code).toBe('FORBIDDEN')
    expect((await run<Entries>('gnubok_log_byra_time', on(b.alfa, { user_id: b.member }), b.owner)).entries[0]!.user_id).toBe(b.member)
    // Another firm's client, a user in no firm, a key limited to Alfa.
    const other = await seedByra()
    expect((await refusal(run('gnubok_log_byra_time', on(other.alfa), b.member))).code).toBe('NOT_FOUND')
    expect((await refusal(run('gnubok_list_byra_time', {}, b.clientUser))).code).toBe('NOT_FOUND')
    expect((await refusal(run('gnubok_log_byra_time', on(b.beta), b.member, [b.alfa]))).code).toBe('FORBIDDEN')
    expect((await refusal(run('gnubok_byra_time_weeks', { from: '2026-12-14', to: '2026-12-20' }, b.member, [b.alfa]))).code).toBe('FORBIDDEN')
    await run('gnubok_log_byra_time', on(b.beta), b.member)
    expect((await run<Entries>('gnubok_list_byra_time', {}, b.member, [b.alfa])).entries.map((e) => e.client_name)).toEqual(['Alfa AB'])
  })

  it('pages through the list and follows changes', async () => {
    const b = await seedByra()
    const entries = Array.from({ length: 5 }, (_, i) => ({ external_reference: `r-${i}`, company_id: b.alfa, date: '2026-12-16', hours: 1 }))
    await run('gnubok_log_byra_time', { entries }, b.member)
    const seen = new Set<string>()
    let cursor: string | null | undefined
    do {
      const page: Entries = await run('gnubok_list_byra_time', { limit: 2, ...(cursor ? { cursor } : {}) }, b.member)
      page.entries.forEach((e) => seen.add(e.external_reference!))
      cursor = page.next_cursor
    } while (cursor)
    expect(seen.size).toBe(5)
    expect((await run<Entries>('gnubok_list_byra_time', { updated_since: '2020-01-01T00:00:00Z', limit: 100 }, b.member)).entries).toHaveLength(5)
    expect((await run<Entries>('gnubok_list_byra_time', { updated_since: '2099-01-01T00:00:00Z' }, b.member)).entries).toEqual([])
  })

  it('lists the days worked without hours from every record that names the person, for them alone', async () => {
    const b = await seedByra()
    const today = todayIsoStockholm()
    const range = { from: addDaysIso(today, -20), to: today }
    const day = addDaysIso(today, -9)
    const at = `${day}T10:00:00Z`
    const query = (sql: string, values: unknown[]) => getPool().query(sql, values)

    // Alfa, today: two verifikat the member booked, one by the owner.
    const fiscalPeriodId = await insertFiscalPeriod({ userId: b.clientUser, companyId: b.alfa })
    for (const userId of [b.member, b.member, b.owner]) await insertPostedJournalEntry({ userId, companyId: b.alfa, fiscalPeriodId })
    // Beta, nine days ago: a salary run approved, an account signed off, a step of the årsredovisning approved.
    await query(
      `INSERT INTO public.salary_runs (company_id, user_id, period_year, period_month, payment_date, approved_by, approved_at) VALUES ($1, $2, 2026, 11, '2026-11-25', $3, $4)`,
      [b.beta, b.clientUser, b.member, at],
    )
    await query(
      `INSERT INTO public.account_reconciliations (company_id, account_key, through_date, external_balance, ledger_balance, unexplained_difference, signed_by, signed_at)
       VALUES ($1, 'skattekonto', '2026-11-30', 100, 100, 0, $2, $3)`,
      [b.beta, b.member, at],
    )

    const list = async (userId: string, allowed?: string[]) =>
      (await run<{ days: Array<{ client_name: string; date: string; work: unknown[] }> }>('gnubok_byra_work_without_time', range, userId, allowed)).days.map((d) => [d.client_name, d.date, d.work])
    const alfa = (count: number) => ['Alfa AB', today, [{ kind: 'vouchers', count }]]
    const beta = ['Beta AB', day, [{ kind: 'payroll', count: null }, { kind: 'reconciliations', count: 1 }]]
    expect(await list(b.member)).toEqual([alfa(2), beta])
    expect(await list(b.owner)).toEqual([alfa(1)])
    expect(await list(b.member, [b.beta])).toEqual([beta])
    expect((await refusal(list(b.clientUser))).code).toBe('NOT_FOUND')

    // The page reads the same on the person's own session, a week at a time.
    const page = async (userId: string, week: string) =>
      (await loadByraTimePage(sessionClient(userId), supabase, userId, { week }))!.worked!.map((d) => [d.client_name, d.date, d.work])
    expect(await page(b.member, today)).toEqual([alfa(2)])
    expect(await page(b.member, day)).toEqual([beta])
    expect(await page(b.owner, today)).toEqual([alfa(1)])
    expect(await page(b.owner, day)).toEqual([])

    // Hours on the client that day take its row away, and a locked week all of its rows.
    await run('gnubok_log_byra_time', { entries: [{ external_reference: 'w-1', company_id: b.alfa, date: today, hours: 1 }] }, b.member)
    expect(await list(b.member)).toEqual([beta])
    await run('gnubok_lock_byra_time_week', { week: day, locked: true }, b.member)
    expect(await list(b.member)).toEqual([])
    expect(await page(b.member, day)).toEqual([])
  })
})
