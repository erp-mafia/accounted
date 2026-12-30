/**
 * The setup of a formed company, started again: by a founder whose connection
 * dropped while the first run goes on, or after a run that stopped part way.
 * It ends in one company, with each founder once in the share register, whose
 * entries can never be taken out.
 *
 * Over a real PostgREST and Postgres.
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
import { insertAuthUser } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientDyingAfter, clientHeldAt } from './lost-answer'

beforeAll(async () => {
  await whenInitialized()
}, 180_000)

const silent = { warn() {}, error() {}, info() {}, debug() {} } as never

/** A registered formation with two founders and no company yet; its documents count as archived. */
async function registeredFormation(second: Record<string, unknown> = {}, others: Record<string, unknown>[] = []) {
  const userId = await insertAuthUser()
  const answers = {
    ...emptyAnswers(),
    names: ['Testbolaget Nord AB'],
    description: 'konsultverksamhet inom systemutveckling och drift av webbtjänster',
    seat: 'Stockholm',
    address: { co: '', street: 'Testgatan 1', postalCode: '11122', city: 'Stockholm' },
    contact: { name: 'Test Testsson', email: 'test@example.se', phone: '+46701234567' },
    bank: 'svea',
    parties: [
      // Published Skatteverket test personnummer.
      { id: 'p1', type: 'person', name: 'Test Testsson', personnummer: '195001182046', email: '', shares: 300, roles: ['ledamot', 'vd'] },
      { id: 'p2', type: 'person', name: 'Deputy Person', personnummer: '201212121212', email: '', shares: 200, roles: ['suppleant'], ...second },
      ...others,
    ],
  }
  const documents = Object.fromEntries(['bolagsordning', 'stiftelseurkund', 'styrelseprotokoll', 'aktiebok', 'aktieagaravtal'].map((s) => [s, randomUUID()]))
  const { rows } = await getPool().query<{ id: string }>(
    `INSERT INTO public.company_formations (user_id, status, answers, created_at, paid_at, submitted_at, setup_state)
     VALUES ($1, 'submitted', $2, '2026-11-19', '2026-11-19', '2026-11-19', $3) RETURNING id`,
    [userId, JSON.stringify(answers), JSON.stringify({ documents })],
  )
  return { userId, formationId: rows[0]!.id }
}

type Formation = Awaited<ReturnType<typeof registeredFormation>>

function setUp(formation: Formation, supabase = createToolPgClient()) {
  return runFormationSetup({
    supabase,
    service: supabase,
    userId: formation.userId,
    formationId: formation.formationId,
    log: silent,
    today: '2026-11-25',
    input: { orgNumber: '5595386219', companyName: 'Testbolaget Nord AB', registrationDate: '2026-11-20', beneficialOwnersConfirmed: true, lookup: null },
    insertCompany: (companyName) =>
      supabase.rpc('create_company_for_user', { p_user_id: formation.userId, p_name: companyName, p_entity_type: 'aktiebolag', p_team_id: null }),
  })
}

/** Everything the setup makes, as the founder finds it. */
async function made(formation: Formation) {
  const { rows } = await getPool().query(
    `SELECT f.status, f.setup_state->>'companyClaimedAt' AS claim,
            (SELECT count(*)::int FROM public.companies WHERE created_by = f.user_id) AS companies,
            (SELECT json_agg(json_build_array(range_start, range_end) ORDER BY event_number) FROM public.share_register_events WHERE company_id = f.company_id AND kind = 'bildande') AS shares,
            (SELECT json_agg(role ORDER BY role) FROM public.company_roles WHERE company_id = f.company_id AND role <> 'verklig_huvudman') AS roles,
            (SELECT count(*)::int FROM public.company_signatory_rules WHERE company_id = f.company_id AND valid_to IS NULL) AS rules,
            (SELECT count(*)::int FROM public.journal_entries WHERE company_id = f.company_id AND status = 'posted') AS vouchers
       FROM public.company_formations f WHERE f.id = $1`,
    [formation.formationId],
  )
  return rows[0]
}

const COMPLETE = {
  status: 'set_up',
  claim: null,
  companies: 1,
  shares: [[1, 300], [301, 500]],
  roles: ['styrelseledamot', 'styrelsesuppleant', 'vd'],
  rules: 1,
  vouchers: 1,
}

const posting = (table: string) => (method: string, url: string) => method === 'POST' && url.includes(`/${table}`)
/** The nth request of a kind. */
function nth(picks: (method: string, url: string) => boolean, n: number) {
  let seen = 0
  return (method: string, url: string) => picks(method, url) && ++seen === n
}

describe('the setup of a formation, started again', () => {
  it('runs through', async () => {
    const formation = await registeredFormation()
    await setUp(formation)
    expect(await made(formation)).toEqual(COMPLETE)
  })

  it('makes one company when it is started again while the first run makes it', async () => {
    const formation = await registeredFormation()
    const held = clientHeldAt(posting('rpc/seed_chart_of_accounts'))
    const first = setUp(formation, held.client)
    await held.reached
    await expect(setUp(formation)).rejects.toMatchObject({ code: 'FORMATION_SETUP_RUNNING' })
    held.release()
    await first
    expect(await made(formation)).toEqual(COMPLETE)
  })

  it('makes one company when both runs had read that there is none', async () => {
    const formation = await registeredFormation()
    const late = clientHeldAt((method, url) => method === 'PATCH' && url.includes('/company_formations'))
    const lateRun = setUp(formation, late.client).then(() => 'done', (e: { code?: string }) => e.code)
    await late.reached
    const making = clientHeldAt(posting('rpc/seed_chart_of_accounts'))
    const first = setUp(formation, making.client)
    await making.reached
    late.release()
    expect(await lateRun).toBe('FORMATION_SETUP_RUNNING')
    making.release()
    await first
    expect(await made(formation)).toEqual(COMPLETE)
  })

  it('can be started again at once when no company was made', async () => {
    const formation = await registeredFormation()
    const failing = createToolPgClient()
    vi.spyOn(failing, 'rpc').mockReturnValue(Promise.resolve({ data: null, error: { message: 'no answer' } }) as never)
    await expect(setUp(formation, failing)).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })
    await setUp(formation)
    expect(await made(formation)).toEqual(COMPLETE)
  })

  it.each([
    ['after the first founder is in the share register', nth(posting('share_register_events'), 1)],
    ['after every founder is in the share register', nth(posting('share_register_events'), 2)],
    ['after the first role', nth(posting('company_roles'), 1)],
    ['after the rule on who signs for the company', nth(posting('company_signatory_rules'), 1)],
  ])('is completed by the next run when it stopped %s', async (_label, last) => {
    const formation = await registeredFormation()
    await expect(setUp(formation, clientDyingAfter(last))).rejects.toThrow()
    await setUp(formation)
    expect(await made(formation)).toEqual(COMPLETE)
  })

  it('stops before the share register when two people are one person there with the same role', async () => {
    const formation = await registeredFormation({ name: 'Test Maria Testsson', roles: ['ledamot'] }, [
      { id: 'p3', type: 'person', name: 'Deputy Person', personnummer: '199001012385', email: '', shares: 0, roles: ['suppleant'] },
    ])
    await expect(setUp(formation)).rejects.toMatchObject({ code: 'COMPANY_ROLE_DUPLICATE' })
    expect(await made(formation)).toMatchObject({ status: 'submitted', shares: null, roles: null })
  })

  it('enters each founder once when two runs reach the share register together', async () => {
    const formation = await registeredFormation()
    const held = clientHeldAt(posting('share_register_events'))
    const first = setUp(formation, held.client).then(() => 'done', (e: { code?: string }) => e.code)
    await held.reached
    await setUp(formation)
    held.release()
    expect(await first).toBe('SHARE_REGISTER_STALE')
    expect(await made(formation)).toEqual(COMPLETE)
  })
})
