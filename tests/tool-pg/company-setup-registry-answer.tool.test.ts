/**
 * A company set up in the onboarding journey, in the person's own session over
 * a real PostgREST: the company with its settings, chart, fiscal year and
 * deadlines, and the company register's answer kept with it. The company is
 * made by the session and the answer stored by the server's client, so row
 * level security and the database's own rules decide what each may write,
 * which no mock can vouch for.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/server', async () => {
  const { createToolPgClient } = await import('./client')
  return { createClient: async () => session.client, createServiceClient: () => createToolPgClient() }
})
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({ set: vi.fn(), get: () => undefined, getAll: () => [] }),
  headers: async () => new Headers(),
}))

import { ensureTicSnapshot, FETCH_COMPANY_PROFILE_SERVICE } from '@/lib/agent/composer/tic-fetch'
import { createCompanyFromOnboarding } from '@/lib/company/actions'
import { LOOKUP_COMPANY_SERVICE, type CompanyLookupResult } from '@/lib/company-lookup/types'
import { extensionRegistry } from '@/lib/extensions/registry'
import { whenInitialized } from '@/lib/initialized'
import { insertAuthUser, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { installClaimsAuthUid } from './claims-auth-uid'
import { sessionClient } from './session-client'

const ORG_NUMBER = '5560125790'

/** What the journey showed, and what the register answers the server. */
const SHOWN = {
  companyName: 'Exempel AB',
  isCeased: false,
  address: { street: 'Testgatan 1', postalCode: '11122', city: 'Stockholm' },
  registration: { fTax: true, vat: true },
  bankAccounts: [],
  email: null,
  phone: null,
  sniCodes: [],
  fiscalYear: null,
  legalEntityType: 'AB',
  registrationDate: 0,
} as unknown as CompanyLookupResult
const REGISTERED = { ...SHOWN, companyName: 'Exempel i registret AB' }

const lookup = vi.fn()
const profile = vi.fn()

beforeAll(async () => {
  await installClaimsAuthUid()
  await whenInitialized()
}, 180_000)

beforeEach(() => {
  lookup.mockReset()
  profile.mockReset()
  vi.spyOn(extensionRegistry, 'getAll').mockResolvedValue([
    { id: 'register', services: { [LOOKUP_COMPANY_SERVICE]: lookup, [FETCH_COMPANY_PROFILE_SERVICE]: profile } },
  ] as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** A new person with the team their first company goes on, signed in. */
async function signedIn(): Promise<{ userId: string; teamId: string; supabase: SupabaseClient }> {
  const userId = await insertAuthUser()
  const supabase = sessionClient(userId)
  const { data: teamId, error } = await supabase.rpc('ensure_user_team')
  if (error) throw new Error(`no team: ${error.message}`)
  vi.spyOn(supabase.auth, 'getUser').mockResolvedValue({ data: { user: { id: userId } }, error: null } as never)
  session.client = supabase
  return { userId, teamId: teamId as string, supabase }
}

const setUp = (teamId: string, ticLookup: CompanyLookupResult | null) =>
  createCompanyFromOnboarding({
    teamId,
    settings: {
      entity_type: 'aktiebolag',
      company_name: 'Exempel AB',
      org_number: ORG_NUMBER,
      vat_registered: true,
      moms_period: 'quarterly',
      accounting_method: 'accrual',
      f_skatt: true,
    },
    fiscalPeriod: { startDate: '2026-01-01', endDate: '2026-12-31', name: 'Räkenskapsår 2026' },
    ticLookup,
  })

async function stored(companyId: string) {
  const { rows } = await getPool().query<{ answer: unknown; dated: boolean }>(
    'SELECT tic_snapshot AS answer, tic_snapshot_fetched_at IS NOT NULL AS dated FROM public.companies WHERE id = $1',
    [companyId],
  )
  return rows[0]
}

/** What a company needs before its first verifikat, and whose it is. */
async function complete(companyId: string, userId: string) {
  const { rows } = await getPool().query(
    `SELECT c.org_number,
            (SELECT role FROM public.company_members WHERE company_id = c.id AND user_id = $2) AS role,
            (SELECT onboarding_complete FROM public.company_settings WHERE company_id = c.id) AS settings,
            (SELECT count(*)::int FROM public.fiscal_periods WHERE company_id = c.id) AS years,
            (SELECT count(*) > 0 FROM public.chart_of_accounts WHERE company_id = c.id) AS chart,
            (SELECT count(*) > 0 FROM public.deadlines WHERE company_id = c.id) AS deadlines,
            (SELECT active_company_id = c.id FROM public.user_preferences WHERE user_id = $2) AS active
       FROM public.companies c WHERE c.id = $1`,
    [companyId, userId],
  )
  return rows[0]
}

const COMPLETE = { org_number: ORG_NUMBER, role: 'owner', settings: true, years: 1, chart: true, deadlines: true, active: true }

describe('a company set up in the journey', () => {
  it("is complete, and keeps the register's answer to the server", async () => {
    lookup.mockResolvedValue({ status: 'found', result: REGISTERED })
    const { userId, teamId } = await signedIn()

    const result = await setUp(teamId, SHOWN)

    expect(result.error).toBeUndefined()
    expect(await complete(result.companyId!, userId)).toEqual(COMPLETE)
    expect(await stored(result.companyId!)).toEqual({ answer: REGISTERED, dated: true })
  })

  it.each([
    ['the register does not answer', SHOWN],
    ['the person typed the facts', null],
  ])('is complete without an answer when %s', async (_label, shown) => {
    lookup.mockRejectedValue(new Error('ECONNREFUSED'))
    const { userId, teamId } = await signedIn()

    const result = await setUp(teamId, shown)

    expect(result.error).toBeUndefined()
    expect(await complete(result.companyId!, userId)).toEqual(COMPLETE)
    expect(await stored(result.companyId!)).toEqual({ answer: null, dated: false })
    expect(lookup).toHaveBeenCalledTimes(shown ? 1 : 0)
  })
})

describe('the company profile fetched again', () => {
  const FRESH = { companyName: 'Exempel AB', orgNumber: ORG_NUMBER, statuses: [] }

  it('is kept for the owner, and serves one request for a member who only reads', async () => {
    lookup.mockResolvedValue({ status: 'found', result: REGISTERED })
    profile.mockResolvedValue(FRESH)
    const owner = await signedIn()
    const { companyId } = await setUp(owner.teamId, SHOWN)
    const reader = await insertAuthUser()
    await insertCompanyMember({ companyId: companyId!, userId: reader, role: 'viewer' })
    await getPool().query("UPDATE public.companies SET tic_snapshot_fetched_at = now() - interval '30 days' WHERE id = $1", [companyId])

    expect(await ensureTicSnapshot({ supabase: sessionClient(reader), companyId: companyId!, refetch: true })).toEqual({
      snapshot: FRESH,
      source: 'fetched',
    })
    expect((await stored(companyId!))!.answer).toEqual(REGISTERED)

    expect(await ensureTicSnapshot({ supabase: owner.supabase, companyId: companyId!, refetch: true })).toEqual({
      snapshot: FRESH,
      source: 'fetched',
    })
    expect((await stored(companyId!))!.answer).toEqual(FRESH)
  })
})
