/**
 * The company K3 switch (K3_ARSREDOVISNING_COMPANY_IDS, k3-release.ts) locks,
 * signs and builds a K3 report for the companies it names while the K3
 * release flags are off; the company that makes Bolagsverket's K3 test files
 * is one of them. The switch never opens filing: while the flags are off, a
 * company it names files no K3 report to Bolagsverket, in any environment
 * (checkArsredovisningFilable in submission-service.ts). Once the flags are
 * on it files like every company; keeping a company in Bolagsverket's test
 * environment is its own environment setting, not this gate. This drives
 * the MCP filing door (services.previewArsredovisningFiling stages,
 * services.fileArsredovisning files on approval) through the real submission
 * service, with the company set to file in production, the furthest the
 * ceiling allows, and a Bolagsverket client that records every call it is
 * asked to make.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events/bus'
import { makeK3Input } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import type { BolagsverketFilingServices } from '@/lib/bokslut/arsredovisning/bolagsverket-filing-types'

const client = vi.hoisted(() => ({
  environments: [] as string[],
  calls: [] as string[],
}))

vi.mock('../lib/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/client')>()
  // Every method of the real client that sends a request, each recorded and
  // refused: a call that gets here is a call to Bolagsverket.
  class RecordingClient {
    constructor(config: { environment: string }) {
      client.environments.push(config.environment)
    }
  }
  for (const method of [
    'getGrunduppgifter',
    'getArendestatus',
    'createChecksumToken',
    'createChecksum',
    'createInlamningToken',
    'kontrollera',
    'lamnaIn',
    'createSubscription',
    'deleteSubscription',
    'hamtaHandelser',
  ]) {
    Object.defineProperty(RecordingClient.prototype, method, {
      value: async () => {
        client.calls.push(method)
        throw new Error(`Bolagsverket called: ${method}`)
      },
    })
  }
  return {
    ...actual,
    BolagsverketClient: RecordingClient,
    configFromEnv: (overrides: { environment?: string } = {}) => ({ environment: overrides.environment ?? 'test' }),
  }
})

import { bolagsverketExtension } from '../index'

const services = bolagsverketExtension.services as unknown as BolagsverketFilingServices

const COMPANY = '11111111-1111-4111-8111-111111111111'
const PERIOD = '123e4567-e89b-12d3-a456-426614174000'
const VERSION = '123e4567-e89b-12d3-a456-426614174001'
const PNR = '199001012385'

const body = {
  fiscal_period_id: PERIOD,
  annual_report_version_id: VERSION,
  avsandare_pnr: PNR,
  undertecknare: { pnr: PNR, fornamn: 'Anna', efternamn: 'Svensson', roll: 'Styrelseledamot', epost: 'anna@example.com' },
}

/**
 * Frozen as eligible for digital filing on purpose. A K3 version locked
 * through the switch with the flags off carries AR-DIGITAL-FRAMEWORK and is
 * refused before this (BOLAGSVERKET_DIGITAL_INELIGIBLE); eligible here, the
 * K3 gate is the only thing left between the company and Bolagsverket.
 */
const VERSION_ROW = {
  id: VERSION,
  status: 'signed',
  version_number: 1,
  content_hash: 'hash',
  ixbrl_data: makeK3Input(),
  entry_point: 'k3-ab-risbs-2021-10-31',
  taxonomy_version: '2021-10-31',
  validation_summary: { digital_filing_eligible: true, digital_issues: [] },
}

/** An owner of a company set to file in production, with a signed K3 version frozen as eligible. */
function supabase() {
  return createTableMockSupabase({
    company_members: { data: { role: 'owner' }, error: null },
    extension_data: { data: { value: { environment: 'prod' } }, error: null },
    company_settings: { data: { org_number: '559102-2107', entity_type: 'aktiebolag' }, error: null },
    // The version read by id (maybeSingle), and the period's versions listed.
    annual_report_versions: (chain) =>
      chain.some((call) => call.method === 'maybeSingle')
        ? { data: VERSION_ROW, error: null }
        : { data: [{ id: VERSION, version_number: 1, status: 'signed' }], error: null },
    arsredovisning_submissions: { data: [], error: null },
    bolagsverket_avtal_acceptances: { data: null, error: null },
  }).supabase
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
  client.environments.length = 0
  client.calls.length = 0
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test')
  vi.stubEnv('BOLAGSVERKET_FILING_ENABLED', 'true')
  vi.stubEnv('BOLAGSVERKET_ENV', 'prod')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', COMPANY)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the MCP filing door for a company the K3 switch names', () => {
  it('neither stages nor files its K3 report while the K3 flags are off: no call reaches Bolagsverket', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')

    const staged = await services.previewArsredovisningFiling(supabase() as never, 'user-1', COMPANY, {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(staged).toMatchObject({ ok: false, code: 'BOLAGSVERKET_K3_FILING_CLOSED' })

    // An approval that reaches the door anyway (staged before the flags went off).
    const filed = await services.fileArsredovisning(supabase() as never, 'user-1', COMPANY, body)
    expect(filed).toMatchObject({ ok: false, code: 'BOLAGSVERKET_K3_FILING_CLOSED' })
    expect(client.calls).toEqual([])
  })

  it('goes to Bolagsverket production once the K3 flags are on, as for every company (the control)', async () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')

    // Staging gets past the K3 gate (it stops later, at the signatures the
    // mock does not hold).
    const staged = await services.previewArsredovisningFiling(supabase() as never, 'user-1', COMPANY, {
      fiscal_period_id: PERIOD,
      annual_report_version_id: VERSION,
    })
    expect(staged).toMatchObject({ ok: false })
    expect(staged).not.toMatchObject({ code: 'BOLAGSVERKET_K3_FILING_CLOSED' })

    const filed = await services.fileArsredovisning(supabase() as never, 'user-1', COMPANY, body)
    expect(filed).toMatchObject({ ok: false })
    expect(filed).not.toMatchObject({ code: 'BOLAGSVERKET_K3_FILING_CLOSED' })
    expect(client.environments).toEqual(['prod'])
    expect(client.calls).toEqual(['createInlamningToken'])
  })
})
