/**
 * The share capital voucher of a company formed here is booked once, also
 * when an answer is lost on the way back. Setup records each step it has run
 * so a retry continues where it stopped; the voucher used to be recorded only
 * after it was posted, so a retry after a lost answer posted it again.
 *
 * Over a real PostgREST and Postgres. Nothing in the books is faked.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// The register's parties are read with the service client, here the harness's own.
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => createToolPgClient(),
}))

import { emptyAnswers } from '@/lib/formation/answers'
import { runFormationSetup } from '@/lib/formation/setup'
import { whenInitialized } from '@/lib/initialized'
import { seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientDyingAfter, clientHeldAt, clientLosing, withTriggersOff } from './lost-answer'

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

const TEXT = 'Aktiekapital vid bolagets bildande'
/** The day the company is registered and set up: in the year seedCompany opens, whatever year the test runs in. */
const REGISTERED = '2026-11-02'
/** The formation was started before that day: setup refuses a registration older than the formation. */
const STARTED = '2026-10-19T09:00:00Z'
const committing = (_: string, url: string) => url.includes('/rpc/commit_journal_entry')
/** The write that names the draft: the first to the formation after a draft is made. */
function namingTheDraft() {
  let drafted = false
  return (method: string, url: string) => {
    if (method === 'POST' && url.includes('/journal_entries')) drafted = true
    return drafted && method === 'PATCH' && url.includes('/company_formations?')
  }
}
const silent = { warn() {}, error() {}, info() {}, debug() {} } as never

/** A registered formation whose company exists, with every step before the voucher still to run and the documents archived. */
async function registeredFormation() {
  const company = await seedCompany()
  const answers = {
    ...emptyAnswers(),
    names: ['Testbolaget Nord AB'],
    description: 'konsultverksamhet inom systemutveckling och drift av webbtjänster',
    seat: 'Stockholm',
    address: { co: '', street: 'Testgatan 1', postalCode: '11122', city: 'Stockholm' },
    contact: { name: 'Test Testsson', email: 'test@example.se', phone: '+46701234567' },
    bank: 'svea',
    parties: [
      { id: 'p1', type: 'person', name: 'Test Testsson', personnummer: '195001182046', email: '', shares: 500, roles: ['ledamot', 'vd'] },
      { id: 'p2', type: 'person', name: 'Deputy Person', personnummer: '201212121212', email: '', shares: 0, roles: ['suppleant'] },
    ],
  }
  const documents = Object.fromEntries(['bolagsordning', 'stiftelseurkund', 'styrelseprotokoll', 'aktiebok', 'aktieagaravtal'].map((s) => [s, randomUUID()]))
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_formations (user_id, status, answers, created_at, paid_at, submitted_at, company_id, setup_state)
     VALUES ($1, 'submitted', $2, $5, $5, $5, $3, $4) RETURNING id`,
    [company.userId, JSON.stringify(answers), company.companyId, JSON.stringify({ companyId: company.companyId, capitalSettings: true, documents }), STARTED],
  )
  return { ...company, formationId: rows[0]!.id }
}

type Formation = Awaited<ReturnType<typeof registeredFormation>>

function setUp(formation: Formation, supabase = createToolPgClient()) {
  return runFormationSetup({
    supabase,
    service: supabase,
    userId: formation.userId,
    formationId: formation.formationId,
    log: silent,
    today: REGISTERED,
    input: { orgNumber: '5595386219', companyName: 'Testbolaget Nord AB', registrationDate: REGISTERED, beneficialOwnersConfirmed: true },
  })
}

async function vouchers(formation: Formation): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM public.journal_entries WHERE company_id = $1 AND description = $2 GROUP BY status`,
    [formation.companyId, TEXT],
  )
  return Object.fromEntries(rows.map((r) => [r.status, r.n]))
}

/** Deletes the formation's voucher as delete_last_voucher does, with its audit row. */
async function deletedByHand(formation: Formation) {
  const { rows } = await getPool().query<{ id: string; status: string }>(`SELECT id, status FROM public.journal_entries WHERE company_id = $1 AND description = $2`, [formation.companyId, TEXT])
  const entry = rows[0]!
  await withTriggersOff(`DELETE FROM public.journal_entries WHERE id = $1`, [entry.id])
  await getPool().query(
    `INSERT INTO public.audit_log (user_id, company_id, action, table_name, record_id, actor_id, old_state, description)
     VALUES ($1, $2, 'DELETE', 'journal_entries', $3, $1, $4, 'Deleted (delete_last_voucher RPC)')`,
    [formation.userId, formation.companyId, entry.id, JSON.stringify({ id: entry.id, status: entry.status })],
  )
}

async function formationRow(formation: Formation) {
  const { rows } = await getPool().query<{ status: string; setup_state: { voucher?: string } }>(`SELECT status, setup_state FROM public.company_formations WHERE id = $1`, [formation.formationId])
  return rows[0]!
}

describe('the share capital voucher of a formation', () => {
  it('is booked once on a setup that runs through', async () => {
    const formation = await registeredFormation()
    await setUp(formation)
    expect(await vouchers(formation)).toEqual({ posted: 1 })
    expect(await formationRow(formation)).toMatchObject({ status: 'set_up' })
  })

  it('is booked once when the answer to its posting is lost and setup runs again', async () => {
    const formation = await registeredFormation()
    await setUp(formation, clientLosing(committing)).catch(() => undefined)
    await setUp(formation)
    expect(await vouchers(formation)).toEqual({ posted: 1 })
    const row = await formationRow(formation)
    expect(row.status).toBe('set_up')
  })

  it('is booked once when the process stops right after posting it and setup runs again', async () => {
    const formation = await registeredFormation()
    await setUp(formation, clientDyingAfter(committing)).catch(() => undefined)
    await setUp(formation)
    expect(await vouchers(formation)).toEqual({ posted: 1 })
    expect((await formationRow(formation)).status).toBe('set_up')
  })

  it('is booked once when the process stops after drafting it', async () => {
    const formation = await registeredFormation()
    await setUp(formation, clientDyingAfter((method, url) => method === 'POST' && url.includes('/journal_entries'))).catch(() => undefined)
    await setUp(formation)
    expect((await vouchers(formation)).posted).toBe(1)
    expect((await formationRow(formation)).status).toBe('set_up')
  })

  it('is posted from its named draft by the next setup when the process stopped before posting it', async () => {
    const formation = await registeredFormation()
    await setUp(formation, clientDyingAfter(namingTheDraft())).catch(() => undefined)
    expect(await vouchers(formation)).toEqual({ draft: 1 })
    await setUp(formation)
    expect(await vouchers(formation)).toEqual({ posted: 1 })
  })

  it('is booked anew, once, when the draft it names was cancelled for good', async () => {
    const formation = await registeredFormation()
    await setUp(formation, clientDyingAfter(namingTheDraft())).catch(() => undefined)
    await getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE company_id = $1 AND description = $2`, [formation.companyId, TEXT])
    await setUp(formation)
    expect(await vouchers(formation)).toEqual({ posted: 1, cancelled: 1 })
    const { rows } = await getPool().query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [(await formationRow(formation)).setup_state.voucher])
    expect(rows[0]!.status).toBe('posted')
  })

  it('is booked anew when the draft it names was deleted by hand', async () => {
    const drafted = await registeredFormation()
    await setUp(drafted, clientDyingAfter(namingTheDraft())).catch(() => undefined)
    await deletedByHand(drafted)
    await setUp(drafted)
    expect(await vouchers(drafted)).toEqual({ posted: 1 })
  })

  it('is not booked again when the posted voucher it names was deleted by hand', async () => {
    const posted = await registeredFormation()
    await setUp(posted, clientDyingAfter(committing)).catch(() => undefined)
    await deletedByHand(posted)
    await setUp(posted)
    expect(await vouchers(posted)).toEqual({})
    expect((await formationRow(posted)).status).toBe('set_up')
  })

  it('is never booked beside a posted one that the setup state does not name', async () => {
    const formation = await registeredFormation()
    await setUp(formation)
    // As the code before this could leave it: posted, then the process stopped before the state named it.
    await getPool().query(`UPDATE public.company_formations SET status = 'submitted', set_up_at = NULL, setup_state = setup_state - 'voucher' WHERE id = $1`, [formation.formationId])
    await expect(setUp(formation)).rejects.toMatchObject({ code: 'CAPITAL_VOUCHER_UNLINKED' })
    expect(await vouchers(formation)).toEqual({ posted: 1 })
  })

  it('keeps its name when a setup that read the state before it was named saves its own steps', async () => {
    const formation = await registeredFormation()
    // B has run every step before the voucher and is about to save the last of them (parties twice, aktiebok, roles,
    // signatory, owners); A then names its draft and waits before posting it.
    const b = clientHeldAt((method, url) => method === 'PATCH' && url.includes('/company_formations?'), 6)
    const second = setUp(formation, b.client).then(() => 'done', (e: Error) => e.message)
    await b.reached
    const a = clientHeldAt(committing)
    const first = setUp(formation, a.client).then(() => 'done', (e: Error) => e.message)
    expect(await Promise.race([a.reached.then(() => 'named'), first])).toBe('named')
    b.release()
    await second
    a.release()
    await first
    expect(await vouchers(formation)).toMatchObject({ posted: 1 })
    expect((await vouchers(formation)).draft ?? 0).toBe(0)
  })

  it('is not taken from another setup of the formation that made a company of its own', async () => {
    const formation = await registeredFormation()
    const other = await seedCompany()
    const b = clientHeldAt((method, url) => method === 'PATCH' && url.includes('/company_formations?'))
    const second = setUp(formation, b.client).catch((e: { code?: string }) => e.code)
    await b.reached
    // Meanwhile another setup made its own company and named a voucher there.
    await getPool().query(`UPDATE public.company_formations SET company_id = $2::uuid, setup_state = jsonb_build_object('companyId', $3::text, 'voucher', gen_random_uuid()::text) WHERE id = $1`, [formation.formationId, other.companyId, other.companyId])
    b.release()
    expect(await second).toBe('FORMATION_SETUP_FAILED')
    expect(await vouchers(formation)).toEqual({})
  })

  it('is not named for this company when another setup made a company of its own just before', async () => {
    const formation = await registeredFormation()
    const other = await seedCompany()
    const a = clientHeldAt(namingTheDraft())
    const first = setUp(formation, a.client).catch((e: { code?: string }) => e.code)
    await a.reached
    await getPool().query(`UPDATE public.company_formations SET company_id = $2::uuid, setup_state = setup_state || jsonb_build_object('companyId', $3::text) WHERE id = $1`, [formation.formationId, other.companyId, other.companyId])
    a.release()
    expect(await first).toBe('FORMATION_SETUP_FAILED')
    expect((await vouchers(formation)).posted ?? 0).toBe(0)
  })

  it('is booked once by two setups that run at the same time', async () => {
    const formation = await registeredFormation()
    const held = clientHeldAt(committing)
    const first = setUp(formation, held.client)
    await held.reached
    const second = await setUp(formation).then(() => 'done', (e: Error) => e.message)
    held.release()
    const firstDone = await first.then(() => 'done', (e: Error) => e.message)
    expect([firstDone, second]).toContain('done')
    expect(await vouchers(formation)).toMatchObject({ posted: 1 })
  })
})
