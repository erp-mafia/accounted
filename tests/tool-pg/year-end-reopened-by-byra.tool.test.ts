/**
 * A bokslut the revisor wants changed: the byrå books the year's tax and closes
 * the year, an admin of the byrå opens it again while the årsredovisning is
 * unsigned, the change is booked in the year it belongs to, the tax the step
 * booked is stornoed and proposed again on the new result, and the year closes
 * a second time.
 *
 * Over a real PostgREST and Postgres, through the services and routes the app
 * uses.
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeAll, describe, expect, it, vi } from 'vitest'

const route = vi.hoisted(() => ({ supabase: null as unknown, userId: '', companyId: '' }))

vi.mock('@/lib/api/with-route-context', async () => {
  const { createLogger } = await import('@/lib/logger')
  return {
    withRouteContext:
      (_operation: string, handler: (request: Request, ctx: unknown, params: unknown) => Promise<Response>) =>
      (request: Request, params: unknown) =>
        handler(
          request,
          {
            user: { id: route.userId },
            userId: route.userId,
            supabase: route.supabase,
            companyId: route.companyId,
            log: createLogger('year-end-reopened-by-byra'),
            requestId: 'req-reopen',
          },
          params,
        ),
  }
})

import { GET, POST } from '@/app/api/bookkeeping/fiscal-periods/[id]/bokslutsdispositioner/route'
import { POST as REVERSE } from '@/app/api/bookkeeping/journal-entries/[id]/reverse/route'
import type { DispositionsProposal } from '@/lib/bokslut/types'
import { reopenClosedFiscalYear } from '@/lib/core/bookkeeping/fiscal-year-reopen'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { whenInitialized } from '@/lib/initialized'
import { insertAuthUser, insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { createToolPgClient } from './client'

beforeAll(async () => {
  await installClaimsAuthUid()
  await whenInitialized()
}, 180_000)

interface Year {
  companyId: string
  ownerId: string
  byraAdminId: string
  yearId: string
}

/** A verifikat of the year, as a person books it, numbered after the ones that stand. */
async function book(year: Year, lines: Array<[string, number, number]>, description: string): Promise<void> {
  const id = randomUUID()
  const connection = await getPool().connect()
  try {
    await connection.query('BEGIN')
    await connection.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, status)
       VALUES ($1, $2, $3, $4, 0, 'A', '2025-11-30', $5, 'manual', 'draft')`,
      [id, year.ownerId, year.companyId, year.yearId, description],
    )
    for (const [account, debit, credit] of lines) {
      await connection.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, $2, $3, $4)`,
        [id, account, debit, credit],
      )
    }
    await connection.query(`SELECT * FROM public.commit_journal_entry($1, $2)`, [year.companyId, id])
    await connection.query('COMMIT')
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    connection.release()
  }
}

/** An aktiebolag a byrå manages, with a 2025 result of 200 000 kr and nothing registered at Bolagsverket. */
async function byraClient(): Promise<Year> {
  const seed = await seedCompany()
  const yearId = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
    name: '2025',
  })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, entity_type)
     VALUES ($1, $2, 'Klient AB', 'aktiebolag')`,
    [seed.userId, seed.companyId],
  )
  const byraOwnerId = await insertAuthUser()
  const byraAdminId = await insertAuthUser()
  const teamId = randomUUID()
  await getPool().query(
    `INSERT INTO public.teams (id, name, created_by, kind) VALUES ($1, 'Byrå', $2, 'byra')`,
    [teamId, byraOwnerId],
  )
  await getPool().query(
    `UPDATE public.companies
        SET team_id = $2, org_number = '5560125790',
            tic_snapshot = '{"orgNumber":"5560125790","financialReports":[],"financialReportsComplete":true}'::jsonb,
            tic_snapshot_fetched_at = now()
      WHERE id = $1`,
    [seed.companyId, teamId],
  )
  // Makes the person an admin of the company, by sync_team_member_to_companies.
  await getPool().query(
    `INSERT INTO public.team_members (team_id, user_id, role) VALUES ($1, $2, 'admin')`,
    [teamId, byraAdminId],
  )
  const year = { companyId: seed.companyId, ownerId: seed.userId, byraAdminId, yearId }
  await book(year, [['1930', 300_000, 0], ['3001', 0, 300_000]], 'Försäljning')
  await book(year, [['5010', 100_000, 0], ['1930', 0, 100_000]], 'Lokalhyra')
  return year
}

const params = (id: string) => ({ params: Promise.resolve({ id }) }) as never

async function dispositions(year: Year): Promise<DispositionsProposal> {
  const response = await GET(new Request('http://localhost/api?skip=periodiseringsfond_avsattning') as never, params(year.yearId))
  expect(response.status).toBe(200)
  return ((await response.json()) as { data: DispositionsProposal }).data
}

async function bookTax(year: Year): Promise<void> {
  const response = await POST(
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [{ kind: 'bolagsskatt' }] }),
    }) as never,
    params(year.yearId),
  )
  expect(response.status).toBe(200)
}

const proposedTax = (proposal: DispositionsProposal) =>
  proposal.proposals.find((item) => item.kind === 'bolagsskatt')?.amount
const bookedTax = (proposal: DispositionsProposal) =>
  proposal.completedDispositions?.find((item) => item.kind === 'bolagsskatt')

describe('a closed year the revisor wants changed', () => {
  it('is opened by the byrå, corrected, taxed again and closed again', async () => {
    const year = await byraClient()
    const supabase = createToolPgClient({ actingUserId: year.byraAdminId }) as SupabaseClient
    Object.assign(route, { supabase, userId: year.byraAdminId, companyId: year.companyId })

    // 20,6 % of 200 000 kr, booked by the step, and the bokslut run.
    expect(proposedTax(await dispositions(year))).toBe(41_200)
    await bookTax(year)
    await executeYearEndClosing(supabase, year.companyId, year.byraAdminId, year.yearId)

    const reopened = await reopenClosedFiscalYear(
      supabase,
      year.companyId,
      year.yearId,
      year.byraAdminId,
      { confirmName: '2025', confirmNotAdopted: true },
      { refreshRegistry: async () => undefined },
    )
    expect(reopened).toMatchObject({ ok: true, periodName: '2025' })

    // The tax still stands and matches: nothing to correct yet.
    expect(bookedTax(await dispositions(year))).toMatchObject({ amount: 41_200, status: 'booked' })
    expect(bookedTax(await dispositions(year))).not.toHaveProperty('reversibleVoucher')

    // The revisor's change: 40 000 kr more in costs.
    await book(year, [['6530', 40_000, 0], ['2990', 0, 40_000]], 'Upplupna redovisningskostnader')

    const changed = bookedTax(await dispositions(year))
    expect(changed).toMatchObject({ amount: 41_200, status: 'needs_correction' })
    expect(changed?.reversibleVoucher).toMatchObject({ date: '2025-12-31' })

    const reversed = await REVERSE(
      new Request('http://localhost/api', { method: 'POST' }) as never,
      params(changed!.reversibleVoucher!.id),
    )
    expect(reversed.status).toBe(200)

    // 20,6 % of 160 000 kr, proposed again and booked.
    const again = await dispositions(year)
    expect(bookedTax(again)).toBeUndefined()
    expect(proposedTax(again)).toBe(32_960)
    await bookTax(year)
    expect(bookedTax(await dispositions(year))).toMatchObject({ amount: 32_960, status: 'booked' })

    const { closingEntry } = await executeYearEndClosing(supabase, year.companyId, year.byraAdminId, year.yearId)
    const { rows } = await getPool().query<{ result: string }>(
      `SELECT sum(debit_amount - credit_amount)::text AS result
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '8999'`,
      [closingEntry.id],
    )
    expect(Number(rows[0]!.result)).toBe(160_000 - 32_960)
  }, 60_000)

  it('names no voucher to reverse when the tax was booked by hand', async () => {
    const year = await byraClient()
    const supabase = createToolPgClient({ actingUserId: year.byraAdminId }) as SupabaseClient
    Object.assign(route, { supabase, userId: year.byraAdminId, companyId: year.companyId })
    await book(year, [['8910', 50_000, 0], ['2512', 0, 50_000]], 'Skatt bokförd för hand')

    const tax = bookedTax(await dispositions(year))
    expect(tax).toMatchObject({ amount: 50_000, status: 'needs_correction' })
    expect(tax).not.toHaveProperty('reversibleVoucher')
  }, 60_000)
})
