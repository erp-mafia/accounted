/**
 * The årsredovisning workflow through the v1 doors of the operation registry
 * (src/lib/operations/arsredovisning.ts via lib/operations/v1.ts) and the v1
 * file routes (lib/api/v1/report-file-route.ts):
 *   POST   .../fiscal-periods/:id/arsredovisning/narrative
 *   PATCH  .../fiscal-periods/:id/arsredovisning/compliance
 *   POST   .../fiscal-periods/:id/arsredovisning/versions
 *   GET    .../fiscal-periods/:id/arsredovisning/signatures
 *   POST   .../fiscal-periods/:id/arsredovisning/signatures
 *   PATCH  .../fiscal-periods/:id/arsredovisning/signatures/:signatureId
 *   DELETE .../fiscal-periods/:id/arsredovisning/signatures/:signatureId
 *   GET    .../fiscal-periods/:id/arsredovisning/pdf
 *   GET    .../fiscal-periods/:id/arsredovisning/ixbrl
 *   GET    .../fiscal-periods/:id/arsredovisning/ixbrl/validate
 *
 * The rules under test are the services' (lib/bokslut/arsredovisning/
 * workflow-service.ts and file-service.ts): period ownership on the
 * service-role client, the registrerad freeze, the version gates and the
 * content-hash pin, the signer roster rules, the SIE lease on live files,
 * and dry runs that write nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
const serviceClientMock = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: () => serviceClientMock(),
}))
vi.mock('@/lib/bokslut/arsredovisning/model', () => ({ buildCanonicalAnnualReport: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/version-service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bokslut/arsredovisning/version-service')>(
    '@/lib/bokslut/arsredovisning/version-service',
  )
  return {
    ...actual,
    hasStatementIntegrityErrors: vi.fn(() => false),
    createAnnualReportVersion: vi.fn(),
    getAnnualReportVersion: vi.fn(),
  }
})
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/arsredovisning-pdf', () => ({ ArsredovisningPDF: vi.fn() }))
vi.mock('@/lib/bokslut/arsredovisning/arsredovisning-k3-pdf', () => ({ ArsredovisningK3PDF: vi.fn() }))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { buildCanonicalAnnualReport } from '@/lib/bokslut/arsredovisning/model'
import {
  annualReportContentHash,
  createAnnualReportVersion,
  getAnnualReportVersion,
  hasStatementIntegrityErrors,
} from '@/lib/bokslut/arsredovisning/version-service'
import { makeInput } from '@/lib/bokslut/ixbrl/__tests__/fixtures'
import { renderToBuffer } from '@react-pdf/renderer'
import { POST as postNarrative } from '../narrative/route'
import { PATCH as patchCompliance } from '../compliance/route'
import { POST as postVersion } from '../versions/route'
import { GET as listSignatures, POST as postSignature } from '../signatures/route'
import { DELETE as deleteSignature, PATCH as patchSignature } from '../signatures/[signatureId]/route'
import { GET as getPdf } from '../pdf/route'
import { GET as getIxbrl } from '../ixbrl/route'
import { GET as validateIxbrl } from '../ixbrl/validate/route'
import { routeRpcCalls, isIdempotencyClaim } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
  /** Answer only the columns the chain's select names, as PostgREST does. */
  projectSelect?: boolean
}

/** A row cut to the columns of a plain select list ('id, role'); '*' or no select keeps it whole. */
function projected(resp: TableResp, selected: string | undefined): TableResp {
  const row = resp.data
  if (!resp.projectSelect || !selected || selected.trim() === '*' || !row || typeof row !== 'object' || Array.isArray(row)) {
    return resp
  }
  const columns = new Set(selected.split(',').map((column) => column.trim()))
  return { ...resp, data: Object.fromEntries(Object.entries(row).filter(([column]) => columns.has(column))) }
}

/**
 * Per-table queue mock that records every (table, method, args). RPCs queue
 * under 'rpc:<name>' so the SIE read lease answers a token.
 */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const queues = new Map<string, TableResp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string, selected?: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(projected(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }), selected))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key, prop === 'select' && typeof args[0] === 'string' ? args[0] : selected)
          }
        },
      },
    )
  const rpc = vi.fn((fn: string, ...args: unknown[]) => {
    calls.push({ table: 'rpc', method: fn, args })
    return buildChain(`rpc:${fn}`)
  })
  return { calls, from: vi.fn((table: string) => buildChain(table)), rpc }
}

type Client = ReturnType<typeof makeClient>

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
/** Business tables only: withApiV1's own bookkeeping (idempotency, usage) is not the operation's. */
const BOOKS = new Set([
  'arsredovisning_narratives',
  'annual_report_profiles',
  'annual_report_versions',
  'arsredovisning_signature_requests',
])
/** RPCs that only read (STABLE in the database): a dry run may call them. */
const READ_ONLY_RPCS = new Set(['remove_annual_report_signer_preview'])
const wrote = (client: Client) =>
  client.calls.some(
    (c) =>
      (BOOKS.has(c.table) && WRITES.has(c.method)) ||
      (c.table === 'rpc' && !isIdempotencyClaim(c) && !READ_ONLY_RPCS.has(c.method)),
  )

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PERIOD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SIGNATURE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const VERSION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const PERIOD = { data: { id: PERIOD_ID }, error: null }
const NONE = { data: null, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/fiscal-periods/${PERIOD_ID}/arsredovisning`

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const periodParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: PERIOD_ID }) }
const signatureParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: PERIOD_ID, signatureId: SIGNATURE_ID }) }

const MODEL = {
  schema_version: '1.0',
  generated_at: '2027-03-01T08:00:00Z',
  company_id: COMPANY_ID,
  fiscal_period_id: PERIOD_ID,
  entity_type: 'aktiebolag',
  report: {
    accounting_framework: 'k2',
    fiscal_period: { id: PERIOD_ID, period_end: '2026-12-31' },
    signatures: [{ role: 'Styrelseledamot', name: 'Anna Andersson', signed_at: null }],
    forvaltningsberattelse: { proposed_dividend: 0, resultatdisposition_amounts: { total: 412000 } },
  },
  profile: { id: 'profile-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, is_public_limited_company: false },
  disclosures: {},
  eligibility: { k2_eligible: true, digital_filing_eligible: true, issues: [], digital_issues: [] },
  validation: { stage: 'draft', ok: true, error_count: 0, warning_count: 0, issues: [] },
  ixbrl: null,
}

/** The canonical model of the live draft with this iXBRL input: the live iXBRL files read it (file-service.ts). */
function liveDraft(input: ReturnType<typeof makeInput>) {
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, ixbrl: input } as never)
}

const VERSION_ROW = {
  id: VERSION_ID,
  version_number: 1,
  status: 'draft',
  framework: 'k2',
  content_hash: 'a'.repeat(64),
  taxonomy_version: null,
  entry_point: null,
  finalized_at: null,
  created_at: '2027-03-01T08:00:00Z',
  report_data: { huge: true },
}

function signatureRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SIGNATURE_ID,
    user_id: 'user-1',
    company_id: COMPANY_ID,
    fiscal_period_id: PERIOD_ID,
    role: 'Styrelseledamot',
    signer_name: 'Anna Andersson',
    status: 'pending',
    signed_at: null,
    created_at: '2027-03-01T08:00:00Z',
    updated_at: '2027-03-01T08:00:00Z',
    annual_report_version_id: null,
    signing_method: null,
    evidence_reference: null,
    evidence_recorded_at: null,
    ...overrides,
  }
}

function use(byTable: Record<string, TableResp | TableResp[]>): Client {
  const client = makeClient({ company_members: OWNER, ...byTable })
  mockServiceClient.mockReturnValue(client)
  serviceClientMock.mockReturnValue(client)
  return client
}

beforeEach(() => {
  vi.clearAllMocks()
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['reports:read', 'bookkeeping:write'],
    mode: 'live',
  })
  vi.mocked(buildCanonicalAnnualReport).mockResolvedValue(MODEL as never)
  vi.mocked(hasStatementIntegrityErrors).mockReturnValue(false)
  vi.mocked(createAnnualReportVersion).mockResolvedValue(VERSION_ROW as never)
})

// ─────────────────────────────────────────────────────────────────

describe('POST .../arsredovisning/narrative', () => {
  const post = (body: unknown, query = '') =>
    postNarrative(request(`${BASE}/narrative${query}`, { method: 'POST', body: JSON.stringify(body) }), periodParams)

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    use({})
    expect((await post({ description: 'x' })).status).toBe(401)
  })

  it('403 without bookkeeping:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['reports:read'], mode: 'live' })
    const client = use({})
    expect((await post({ description: 'x' })).status).toBe(403)
    expect(wrote(client)).toBe(false)
  })

  it('400 on an invalid date, a personnummer as parent org number, an empty body or an unknown field', async () => {
    use({})
    expect((await post({ agm_date: '2026-13-99' })).status).toBe(400)
    expect((await post({ parent_company_org_number: '19850101-1234' })).status).toBe(400)
    expect((await post({})).status).toBe(400)
    expect((await post({ description: 'x', annual_report_version_id: VERSION_ID })).status).toBe(400)
    expect((await post({ agm_disposition_outcome: 'alternative_decision' })).status).toBe(400)
  })

  it('404 PERIOD_NOT_FOUND for a period outside the company', async () => {
    const client = use({ fiscal_periods: NONE })
    const res = await post({ description: 'x' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect(wrote(client)).toBe(false)
  })

  it('409 ARSREDOVISNING_REGISTERED once the årsredovisning is registrerad at Bolagsverket', async () => {
    const client = use({ fiscal_periods: PERIOD, arsredovisning_submissions: { data: { id: 'sub-1' }, error: null } })
    const res = await post({ description: 'x' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_REGISTERED')
    expect(wrote(client)).toBe(false)
  })

  it('a dry run previews the changed fields and writes nothing', async () => {
    const client = use({ fiscal_periods: PERIOD, arsredovisning_submissions: NONE })
    const res = await post({ description: 'Konsultverksamhet.', proposed_dividend: 100.456 }, '?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({
      fiscal_period_id: PERIOD_ID,
      changes: { description: 'Konsultverksamhet.', proposed_dividend: 100.46 },
      clears_narrative_confirmation: true,
    })
    expect(wrote(client)).toBe(false)
  })

  it('saves the texts, clears the narrative confirmation and answers the qualified shape', async () => {
    const client = use({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: {
        data: { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, description: 'Konsultverksamhet.', note_overrides: {}, updated_at: 'x' },
        error: null,
      },
    })
    const res = await post({ description: 'Konsultverksamhet.\u0007' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({ narrative_id: 'narr-1', fiscal_period_id: PERIOD_ID })
    expect(body.data.company_id).toBeUndefined()
    const upsert = client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'upsert')
    // Control characters are stripped before they reach the PDF.
    expect(upsert?.args[0]).toMatchObject({ company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, description: 'Konsultverksamhet.' })
    const cleared = client.calls.find((c) => c.table === 'annual_report_profiles' && c.method === 'update')
    expect(cleared?.args[0]).toEqual({ narrative_confirmed_at: null })
  })

  it('merges the K3 disclosure answers and equity classifications: only the keys sent change, null removes one', async () => {
    const stored = {
      id: 'narr-1',
      company_id: COMPANY_ID,
      fiscal_period_id: PERIOD_ID,
      note_overrides: {},
      disclosure_answers: { 'fb.agare': { applies: false }, 'not.rattelse': { applies: false } },
      equity_movement_overrides: { 'cccccccc-cccc-4ccc-8ccc-cccccccccccc': 'utdelning' },
      updated_at: 'x',
    }
    const client = use({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: { data: stored, error: null },
    })
    const res = await post({
      disclosure_answers: { 'not.rattelse': null, 'not.handelser_efter_balansdagen': { applies: false } },
      equity_movement_overrides: { 'dddddddd-dddd-4ddd-8ddd-dddddddddddd': 'rattelse_av_fel' },
    })
    expect(res.status).toBe(200)
    // Written only on the row the merge was made from (saveMergedNarrative).
    const update = client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')
    expect(client.calls).toContainEqual({ table: 'arsredovisning_narratives', method: 'eq', args: ['updated_at', 'x'] })
    const row = update?.args[0] as Record<string, unknown>
    expect(row.disclosure_answers).toEqual({
      'fb.agare': { applies: false },
      'not.handelser_efter_balansdagen': { applies: false },
    })
    expect(row.equity_movement_overrides).toEqual({
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc': 'utdelning',
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd': 'rattelse_av_fel',
    })
  })

  it("merges the own note texts: a save of one note keeps the other's text, null removes one", async () => {
    const stored = {
      id: 'narr-1',
      company_id: COMPANY_ID,
      fiscal_period_id: PERIOD_ID,
      note_overrides: { redovisningsprinciper: 'Egna principer.' },
      updated_at: 'x',
    }
    const STORED = {
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: { data: stored, error: null },
    }
    for (const [sent, written] of [
      [
        { vasentliga_handelser_efter_balansdagen: 'Ny lokal.' },
        { redovisningsprinciper: 'Egna principer.', vasentliga_handelser_efter_balansdagen: 'Ny lokal.' },
      ],
      [{ redovisningsprinciper: null }, {}],
      [{ redovisningsprinciper: '  ' }, {}],
    ]) {
      const client = use(STORED)
      expect((await post({ note_overrides: sent })).status).toBe(200)
      const update = client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')
      expect((update?.args[0] as Record<string, unknown> | undefined)?.note_overrides).toEqual(written)
    }

    // The approval card lists what the save writes: the other note is not on it.
    use({ ...STORED, fiscal_period_frameworks: { data: { framework: 'k3' }, error: null } })
    const preview = await (await post({ note_overrides: { vasentliga_handelser_efter_balansdagen: 'Ny lokal.' } }, '?dry_run=true')).json()
    expect(preview.data.preview.change_rows).toEqual([
      { field: 'note_overrides', part: 'Väsentliga händelser efter balansdagen', before: null, after: 'Ny lokal.' },
    ])
  })

  it('409 CONFLICT when another save changed the narrative before every attempt; the confirmation stays', async () => {
    const stored = { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, disclosure_answers: {}, updated_at: 'x' }
    // Every read finds the row, every conditional write matches nothing.
    const client = use({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: Array.from({ length: 5 }, () => [{ data: stored, error: null }, NONE]).flat(),
    })
    const res = await post({ disclosure_answers: { 'fb.agare': { applies: false } } })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('CONFLICT')
    expect(client.calls.filter((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')).toHaveLength(5)
    expect(client.calls.some((c) => c.table === 'annual_report_profiles' && c.method === 'update')).toBe(false)
  })

  it('400 on an unknown disclosure id or an equity kind a user may not assign', async () => {
    const client = use({ fiscal_periods: PERIOD, arsredovisning_submissions: NONE })
    expect((await post({ disclosure_answers: { 'okand.fraga': { applies: true } } })).status).toBe(400)
    expect(
      (await post({ equity_movement_overrides: { 'dddddddd-dddd-4ddd-8ddd-dddddddddddd': 'arets_resultat' } })).status,
    ).toBe(400)
    expect(wrote(client)).toBe(false)
  })

  describe('the stated rows of the anläggningstillgångar note', () => {
    const stored = {
      id: 'narr-1',
      company_id: COMPANY_ID,
      fiscal_period_id: PERIOD_ID,
      note_overrides: {},
      disclosure_answers: {},
      equity_movement_overrides: {},
      fixed_asset_note_rows: {
        ByggnaderMark: { 'cost.omrakningsdifferenser': 100_000, 'impairment.fusion': 50_000 },
        InventarierVerktygInstallationer: { 'depreciation.omrakningsdifferenser': 20_000 },
      },
      updated_at: 'x',
    }
    const WITH_STORED = {
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: { data: stored, error: null },
    }
    const saved = (client: Client) =>
      (client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')?.args[0] as Record<string, unknown>)
        .fixed_asset_note_rows

    it('merges row by row: a row sent replaces that row and the rest of the post stays', async () => {
      const client = use(WITH_STORED)
      const res = await post({ fixed_asset_note_rows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 250_000 } } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({
        ByggnaderMark: { 'cost.omrakningsdifferenser': 250_000, 'impairment.fusion': 50_000 },
        InventarierVerktygInstallationer: { 'depreciation.omrakningsdifferenser': 20_000 },
      })
    })

    it('removes one row on null, a post on null and adds a new post in the same save', async () => {
      const client = use(WITH_STORED)
      const res = await post({
        fixed_asset_note_rows: {
          ByggnaderMark: { 'impairment.fusion': null },
          InventarierVerktygInstallationer: null,
          Goodwill: { 'impairment.omklassificeringar': -5_000 },
        },
      })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({
        ByggnaderMark: { 'cost.omrakningsdifferenser': 100_000 },
        Goodwill: { 'impairment.omklassificeringar': -5_000 },
      })
    })

    it('clears every stated row on a top-level null', async () => {
      const client = use(WITH_STORED)
      const res = await post({ fixed_asset_note_rows: null })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({})
    })

    it('400 on a post without a note, a row that is not stated, or an amount its row cannot carry', async () => {
      const client = use({ fiscal_periods: PERIOD, arsredovisning_submissions: NONE })
      expect((await post({ fixed_asset_note_rows: { Kundfordringar: { 'cost.omrakningsdifferenser': 1 } } })).status).toBe(400)
      // The register tells how an asset came in: it is not stated here.
      expect((await post({ fixed_asset_note_rows: { ByggnaderMark: { 'cost.fusion': 1 } } })).status).toBe(400)
      expect((await post({ fixed_asset_note_rows: { ByggnaderMark: { 'cost.inkop': 1 } } })).status).toBe(400)
      // Nedskrivningar taken over in a fusion can only add (the taxonomy: "I K2 endast ökning").
      expect((await post({ fixed_asset_note_rows: { ByggnaderMark: { 'impairment.fusion': -1 } } })).status).toBe(400)
      expect((await post({ fixed_asset_note_rows: { ByggnaderMark: { 'impairment.forsaljningar': -1 } } })).status).toBe(400)
      // The note is stated in whole kronor.
      const decimals = await post({ fixed_asset_note_rows: { ByggnaderMark: { 'cost.omrakningsdifferenser': 100.5 } } })
      expect(decimals.status).toBe(400)
      expect(JSON.stringify(await decimals.json())).toContain('hela kronor')
      expect(wrote(client)).toBe(false)
    })

    it('accepts null on any row: clearing states nothing', async () => {
      const client = use({
        fiscal_periods: PERIOD,
        arsredovisning_submissions: NONE,
        arsredovisning_narratives: { data: { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, updated_at: 'x' }, error: null },
      })
      const res = await post({ fixed_asset_note_rows: { Goodwill: { 'impairment.fusion': null, 'cost.omrakningsdifferenser': 10_000 } } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ Goodwill: { 'cost.omrakningsdifferenser': 10_000 } })
    })

    it('saves stated rows for a K3 year, whose note has the same rows per post', async () => {
      const k3Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
      const client = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      const res = await post({
        fixed_asset_note_rows: {
          ByggnaderMark: { 'cost.omrakningsdifferenser': 250_000 },
          BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'impairment.omklassificeringar': 4_000 },
        },
      })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({
        ByggnaderMark: { 'cost.omrakningsdifferenser': 250_000, 'impairment.fusion': 50_000 },
        InventarierVerktygInstallationer: { 'depreciation.omrakningsdifferenser': 20_000 },
        BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'impairment.omklassificeringar': 4_000 },
      })
    })

    it('400 for balanserade utgifter för utvecklingsarbeten in a K2 year, which has no such post', async () => {
      const k2Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k2', source: 'user' }, error: null }
      const client = use({ ...WITH_STORED, fiscal_period_frameworks: k2Year })
      const res = await post({
        fixed_asset_note_rows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: { 'cost.omrakningsdifferenser': 10_000 } },
      })
      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(body.error.details.field).toBe('fixed_asset_note_rows')
      expect(body.error.message).toContain('finns bara i en årsredovisning enligt K3')
      expect(wrote(client)).toBe(false)
    })

    it('saves the split rows of a K3 year on balanserade utgifter, signed, and refuses them on another post or in a K2 year', async () => {
      const split = { 'k2.cost.omrakningsdifferenser': 7_000, 'k2.depreciation.omrakningsdifferenser': -2_000 }
      const k3Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
      const k3Client = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      const saved3 = await post({ fixed_asset_note_rows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: split } })
      expect(saved3.status).toBe(200)
      expect(saved(k3Client)).toMatchObject({ BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: split })

      const otherPost = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      const refused = await post({ fixed_asset_note_rows: { KoncessionerPatentLicenserVarumarkenLiknandeRattigheter: split } })
      expect(refused.status).toBe(400)
      expect(JSON.stringify(await refused.json())).toContain('anges bara på posten Balanserade utgifter')
      expect(wrote(otherPost)).toBe(false)

      const k2Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k2', source: 'user' }, error: null }
      const k2Client = use({ ...WITH_STORED, fiscal_period_frameworks: k2Year })
      const inK2 = await post({ fixed_asset_note_rows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: split } })
      expect(inK2.status).toBe(400)
      expect(wrote(k2Client)).toBe(false)
    })

    it('keeps a split row of 0, which states that nothing of the K2 years is on 1010-1019, and refuses it in a K2 year', async () => {
      const zero = { 'k2.cost.omrakningsdifferenser': 0 }
      const k3Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
      const k3Client = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      const saved3 = await post({ fixed_asset_note_rows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: zero } })
      expect(saved3.status).toBe(200)
      expect(saved(k3Client)).toMatchObject({ BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: zero })

      const k2Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k2', source: 'user' }, error: null }
      const k2Client = use({ ...WITH_STORED, fiscal_period_frameworks: k2Year })
      const inK2 = await post({ fixed_asset_note_rows: { BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten: zero } })
      expect(inK2.status).toBe(400)
      expect(wrote(k2Client)).toBe(false)
    })

    it('saves uppskrivningar for a K3 year, and refuses them for a K2 year, on goodwill and below zero', async () => {
      const rows = { ByggnaderMark: { 'revaluation.arets': 200_000, 'revaluation.avskrivningar': 5_000 } }
      const k3Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
      const k3Client = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      expect((await post({ fixed_asset_note_rows: rows })).status).toBe(200)
      expect(saved(k3Client)).toMatchObject(rows)

      const refusedClient = use({ ...WITH_STORED, fiscal_period_frameworks: k3Year })
      const onGoodwill = await post({ fixed_asset_note_rows: { Goodwill: { 'revaluation.arets': 1_000 } } })
      expect(onGoodwill.status).toBe(400)
      expect(JSON.stringify(await onGoodwill.json())).toContain('goodwill')
      expect((await post({ fixed_asset_note_rows: { ByggnaderMark: { 'revaluation.arets': -1 } } })).status).toBe(400)
      expect(wrote(refusedClient)).toBe(false)

      const k2Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k2', source: 'user' }, error: null }
      const k2Client = use({ ...WITH_STORED, fiscal_period_frameworks: k2Year })
      const inK2 = await post({ fixed_asset_note_rows: rows })
      expect(inK2.status).toBe(400)
      const body = await inK2.json()
      expect(body.error.details.field).toBe('fixed_asset_note_rows')
      expect(body.error.message).toContain('finns bara i anläggningsnoten i en årsredovisning enligt K3')
      expect(wrote(k2Client)).toBe(false)
    })

    it('lets a K3 year clear rows: clearing states nothing', async () => {
      const k3Year = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
      const client = use({
        fiscal_periods: PERIOD,
        arsredovisning_submissions: NONE,
        fiscal_period_frameworks: k3Year,
        arsredovisning_narratives: { data: stored, error: null },
      })
      const res = await post({ fixed_asset_note_rows: { ByggnaderMark: null, InventarierVerktygInstallationer: { 'depreciation.omrakningsdifferenser': null } } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({})
    })
  })

  describe("the comparison year's movements in equity an SIE balance file cannot show (K3)", () => {
    const K3_YEAR = { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null }
    // The comparison year came in as a balance file: what it does not show of each post's change.
    const FROM_FILE = {
      ...MODEL,
      report: {
        ...MODEL.report,
        accounting_framework: 'k3',
        equity_specification: {
          previous: {
            balance_file: {
              posts: [
                { concept: 'Aktiekapital', label: 'Aktiekapital', unexplained: 5_000, unexplained_exact: 5_000 },
                { concept: 'BalanseratResultat', label: 'Balanserat resultat', unexplained: -2_000, unexplained_exact: -2_000 },
              ],
            },
          },
        },
      },
    }
    const narrative = (rows: Record<string, unknown> = {}) => ({
      data: { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, previous_year_equity_movements: rows, updated_at: 'x' },
      error: null,
    })
    /** A K3 year with these rows stored. */
    const k3Tables = (rows: Record<string, unknown> = {}) => ({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      fiscal_period_frameworks: K3_YEAR,
      arsredovisning_narratives: narrative(rows),
    })
    const saved = (client: Client) =>
      (client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')?.args[0] as Record<string, unknown>)
        .previous_year_equity_movements
    const TIED = {
      Aktiekapital: { nyemission: 5_000 },
      BalanseratResultat: { utdelning: -12_000, aktieagartillskott: 10_000 },
    }

    beforeEach(() => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue(FROM_FILE as never)
    })

    it('saves the rows of each post that ties to what the file does not show', async () => {
      const client = use(k3Tables())
      const res = await post({ previous_year_equity_movements: TIED })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual(TIED)
      // Tied against the report as the draft stands.
      expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, { stage: 'draft', includeIxbrl: false })
    })

    it('ties a post once merged with its stored rows', async () => {
      const client = use(k3Tables({ BalanseratResultat: { utdelning: -12_000 } }))
      const res = await post({ previous_year_equity_movements: { BalanseratResultat: { aktieagartillskott: 10_000 } } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ BalanseratResultat: { utdelning: -12_000, aktieagartillskott: 10_000 } })
    })

    it('400 does_not_tie for a post whose rows do not sum to what the file does not show, and saves nothing', async () => {
      const client = use(k3Tables())
      const res = await post({ previous_year_equity_movements: { ...TIED, BalanseratResultat: { utdelning: -12_000 } } })
      expect(res.status).toBe(400)
      const { error } = await res.json()
      expect(error.code).toBe('VALIDATION_ERROR')
      expect(error.details).toMatchObject({
        field: 'previous_year_equity_movements',
        rule: 'does_not_tie',
        posts: [{ post: 'BalanseratResultat', unexplained: -2_000, stated: -12_000 }],
      })
      expect(JSON.stringify(error)).toContain('summerar till')
      expect(wrote(client)).toBe(false)
    })

    it('ties whole kronor less than a krona from what the file leaves to the öre, and refuses a krona or more', async () => {
      // A dividend of 2 000 kr and a debit of 0,60 kr on the same post.
      const withOre = structuredClone(FROM_FILE)
      withOre.report.equity_specification.previous.balance_file.posts[1] = {
        concept: 'BalanseratResultat',
        label: 'Balanserat resultat',
        unexplained: -2_001,
        unexplained_exact: -2_000.6,
      }
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue(withOre as never)
      const client = use(k3Tables())
      const tied = await post({ previous_year_equity_movements: { BalanseratResultat: { utdelning: -2_000 } } })
      expect(tied.status).toBe(200)
      expect(saved(client)).toEqual({ BalanseratResultat: { utdelning: -2_000 } })

      const refusedClient = use(k3Tables())
      const res = await post({ previous_year_equity_movements: { BalanseratResultat: { utdelning: -1_998 } } })
      expect(res.status).toBe(400)
      const { error } = await res.json()
      expect(error.details).toMatchObject({
        rule: 'does_not_tie',
        posts: [{ post: 'BalanseratResultat', unexplained: -2_001, unexplained_exact: -2_000.6, stated: -1_998 }],
      })
      expect(JSON.stringify(error)).toContain('på mindre än en krona när')
      expect(wrote(refusedClient)).toBe(false)
    })

    it('400 does_not_tie when a row taken away leaves the post untied', async () => {
      const client = use(k3Tables({ BalanseratResultat: { utdelning: -12_000, aktieagartillskott: 10_000 } }))
      const res = await post({ previous_year_equity_movements: { BalanseratResultat: { aktieagartillskott: null } } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({
        rule: 'does_not_tie',
        posts: [{ post: 'BalanseratResultat', unexplained: -2_000, stated: -12_000 }],
      })
      expect(wrote(client)).toBe(false)
    })

    it('400 does_not_tie for a dry run too: the preview is what a save would do', async () => {
      const client = use(k3Tables())
      const res = await post({ previous_year_equity_movements: { Aktiekapital: { nyemission: 4_000 } } }, '?dry_run=true')
      expect(res.status).toBe(400)
      expect((await res.json()).error.details.rule).toBe('does_not_tie')
      expect(wrote(client)).toBe(false)
    })

    it('400 k3_only on a K2 year, which does not print the comparison year\'s movements', async () => {
      const client = use({ fiscal_periods: PERIOD, arsredovisning_submissions: NONE, arsredovisning_narratives: narrative() })
      const res = await post({ previous_year_equity_movements: TIED })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ field: 'previous_year_equity_movements', rule: 'k3_only' })
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
      expect(wrote(client)).toBe(false)
    })

    it('400 not_balance_file when the comparison year was not read from a balance file', async () => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, report: { ...MODEL.report, accounting_framework: 'k3' } } as never)
      const client = use(k3Tables())
      const res = await post({ previous_year_equity_movements: TIED })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ rule: 'not_balance_file' })
      expect(wrote(client)).toBe(false)
    })

    it("400 matrix_refuses for a decrease in a row K3's matrix takes increases only in", async () => {
      const client = use(k3Tables())
      const res = await post({ previous_year_equity_movements: { Overkursfond: { skatteeffekt: -1_000 } } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ rule: 'matrix_refuses', post: 'Overkursfond', kind: 'skatteeffekt' })
      expect(wrote(client)).toBe(false)
    })

    it('400 on an amount with öre, a post or a row that does not exist', async () => {
      const client = use(k3Tables())
      const ore = await post({ previous_year_equity_movements: { BalanseratResultat: { utdelning: -100.5 } } })
      expect(ore.status).toBe(400)
      expect(JSON.stringify(await ore.json())).toContain('hela kronor')
      expect((await post({ previous_year_equity_movements: { Kassa: { utdelning: -1 } } })).status).toBe(400)
      // Årets resultat comes from the file, Övriga förändringar is what is left: neither is stated.
      expect((await post({ previous_year_equity_movements: { BalanseratResultat: { arets_resultat: 1 } } })).status).toBe(400)
      expect((await post({ previous_year_equity_movements: { BalanseratResultat: { ovrigt: 1 } } })).status).toBe(400)
      expect(wrote(client)).toBe(false)
    })

    it('clears without a check on any year: clearing states nothing', async () => {
      const client = use({
        fiscal_periods: PERIOD,
        arsredovisning_submissions: NONE,
        arsredovisning_narratives: narrative({ BalanseratResultat: { utdelning: -12_000 }, Aktiekapital: { nyemission: 5_000 } }),
      })
      const res = await post({ previous_year_equity_movements: { BalanseratResultat: null } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ Aktiekapital: { nyemission: 5_000 } })
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    })
  })

  describe('the comparison figures stated in place of the books (K2)', () => {
    const post2024 = (concept: string, books: number) => ({ concept, label: concept, section: null, statement: 'income_statement', books, stated: null })
    const STATE = { year: '2024', refused: null, posts: [post2024('Nettoomsattning', 480_000), post2024('OvrigaExternaKostnader', -90_000)] }
    const narrative = (figures: Record<string, unknown> = {}) => ({
      data: { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, comparison_figures: figures, updated_at: 'x' },
      error: null,
    })
    const k2Tables = (figures: Record<string, unknown> = {}) => ({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: narrative(figures),
    })
    const saved = (client: Client) =>
      (client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')?.args[0] as Record<string, unknown>)
        .comparison_figures

    beforeEach(() => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, comparison_figures: STATE } as never)
    })

    it('saves a stated post merged with the stored ones', async () => {
      const client = use(k2Tables({ OvrigaExternaKostnader: -95_000 }))
      const res = await post({ comparison_figures: { Nettoomsattning: 500_000 } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ OvrigaExternaKostnader: -95_000, Nettoomsattning: 500_000 })
      expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, { stage: 'draft', includeIxbrl: false })
    })

    it('400 on an amount with öre, and saves nothing', async () => {
      const client = use(k2Tables())
      const res = await post({ comparison_figures: { Nettoomsattning: 500_000.5 } })
      expect(res.status).toBe(400)
      expect(JSON.stringify(await res.json())).toContain('hela kronor')
      expect(wrote(client)).toBe(false)
    })

    it('400 unknown_post for a concept that is no post of the statements', async () => {
      const client = use(k2Tables())
      const res = await post({ comparison_figures: { Kassa: 1 } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ field: 'comparison_figures', rule: 'unknown_post', posts: ['Kassa'] })
      expect(wrote(client)).toBe(false)
    })

    it('400 comparison_year_open while the comparison year is open', async () => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, comparison_figures: { ...STATE, refused: 'comparison_year_open' } } as never)
      const client = use(k2Tables())
      const res = await post({ comparison_figures: { Nettoomsattning: 500_000 } })
      expect(res.status).toBe(400)
      const { error } = await res.json()
      expect(error.details).toMatchObject({ rule: 'comparison_year_open' })
      expect(JSON.stringify(error)).toContain('2024')
      expect(wrote(client)).toBe(false)
    })

    it('400 no_comparison_year when the report has no comparison column to state', async () => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({ ...MODEL, comparison_figures: null } as never)
      const client = use(k2Tables())
      const res = await post({ comparison_figures: { Nettoomsattning: 500_000 } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ rule: 'no_comparison_year' })
      expect(wrote(client)).toBe(false)
    })

    it('400 k2_only on a K3 year, before the report is built', async () => {
      const client = use({ ...k2Tables(), fiscal_period_frameworks: { data: { fiscal_period_id: PERIOD_ID, framework: 'k3', source: 'user' }, error: null } })
      const res = await post({ comparison_figures: { Nettoomsattning: 500_000 } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({ field: 'comparison_figures', rule: 'k2_only' })
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
      expect(wrote(client)).toBe(false)
    })

    it('removes a post, or all of them, without a check: removing states nothing', async () => {
      const client = use(k2Tables({ Nettoomsattning: 500_000, OvrigaExternaKostnader: -95_000 }))
      const res = await post({ comparison_figures: { Nettoomsattning: null } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ OvrigaExternaKostnader: -95_000 })

      const cleared = use(k2Tables({ Nettoomsattning: 500_000 }))
      expect((await post({ comparison_figures: null })).status).toBe(200)
      expect(saved(cleared)).toEqual({})
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    })
  })

  describe('the years of the flerårsöversikt typed in by hand', () => {
    const YEAR_2024 = { period_start: '2024-01-01', net_revenue: 1_234_567, result_after_financial: -48_210, soliditet_pct: 41.5 }
    const YEAR_2023 = { ...YEAR_2024, period_start: '2023-01-01' }
    /** The row with the years stated before. */
    const tables = (stated: Record<string, unknown> = {}) => ({
      fiscal_periods: PERIOD,
      arsredovisning_submissions: NONE,
      arsredovisning_narratives: {
        data: { id: 'narr-1', company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, flerarsoversikt_years: stated, updated_at: 'x' },
        error: null,
      },
    })
    const saved = (client: Client) =>
      (client.calls.find((c) => c.table === 'arsredovisning_narratives' && c.method === 'update')?.args[0] as Record<string, unknown>)
        .flerarsoversikt_years

    beforeEach(() => {
      vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
        ...MODEL,
        report: { ...MODEL.report, fiscal_period: { id: PERIOD_ID, period_start: '2026-01-01', period_end: '2026-12-31' } },
        overview_years: {
          missing: [],
          previous_year_missing: false,
          unplaced: [],
          recorded: [{ id: 'fp-2025', name: '2025', period_start: '2025-01-01', period_end: '2025-12-31', has_figures: true, first: false }],
        },
      } as never)
    })

    it('saves the next year missing, checked against the report, and leaves the years stated before', async () => {
      const client = use(tables({ '2024-12-31': YEAR_2024 }))
      const res = await post({ flerarsoversikt_years: { '2023-12-31': YEAR_2023 } })
      expect(res.status).toBe(200)
      expect(saved(client)).toEqual({ '2024-12-31': YEAR_2024, '2023-12-31': YEAR_2023 })
      expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, { stage: 'draft', includeIxbrl: false })
    })

    it('400 not_the_missing_year for a year in the books, with the dates of the year that can be stated', async () => {
      const client = use(tables())
      const res = await post({ flerarsoversikt_years: { '2025-12-31': { ...YEAR_2024, period_start: '2025-01-01' } } })
      expect(res.status).toBe(400)
      expect((await res.json()).error.details).toMatchObject({
        field: 'flerarsoversikt_years',
        rule: 'not_the_missing_year',
        expected: { period_end: '2024-12-31' },
      })
      expect(wrote(client)).toBe(false)
    })

    it('removes a year without a check: removing states nothing', async () => {
      const client = use(tables({ '2024-12-31': YEAR_2024, '2023-12-31': YEAR_2023 }))
      expect((await post({ flerarsoversikt_years: { '2023-12-31': null } })).status).toBe(200)
      expect(saved(client)).toEqual({ '2024-12-31': YEAR_2024 })
      expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    })

    it('a dry run answers the refusal too, and writes nothing when there is none', async () => {
      const client = use(tables())
      expect((await post({ flerarsoversikt_years: { '2023-12-31': YEAR_2023 } }, '?dry_run=true')).status).toBe(400)
      expect((await post({ flerarsoversikt_years: { '2024-12-31': YEAR_2024 } }, '?dry_run=true')).status).toBe(200)
      expect(wrote(client)).toBe(false)
    })
  })
})

// ─────────────────────────────────────────────────────────────────

describe('PATCH .../arsredovisning/compliance', () => {
  const patch = (body: unknown, query = '') =>
    patchCompliance(request(`${BASE}/compliance${query}`, { method: 'PATCH', body: JSON.stringify(body) }), periodParams)

  it('400 for an empty body or an unknown field', async () => {
    use({})
    expect((await patch({})).status).toBe(400)
    expect((await patch({ is_public: true })).status).toBe(400)
  })

  it('404 PERIOD_NOT_FOUND before any write', async () => {
    const client = use({ fiscal_periods: NONE })
    expect((await patch({ is_public_limited_company: false })).status).toBe(404)
    expect(wrote(client)).toBe(false)
  })

  it('a dry run writes nothing and does not rebuild the report', async () => {
    const client = use({ fiscal_periods: PERIOD })
    const res = await patch({ is_parent_company: false }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({
      changes: { is_parent_company: false },
      clears: ['parent_group_size', 'prepares_consolidated_accounts'],
    })
    expect(wrote(client)).toBe(false)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('stores the answers with confirmation timestamps and answers the recomputed checks', async () => {
    const client = use({ fiscal_periods: PERIOD, annual_report_profiles: { data: MODEL.profile, error: null } })
    const res = await patch({ is_public_limited_company: false, signer_roster_confirmed: true })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.profile).toMatchObject({ annual_report_profile_id: 'profile-1' })
    expect(body.data.profile.id).toBeUndefined()
    expect(body.data.report_summary).toEqual({ proposed_dividend: 0, distributable_equity: 412000 })
    const upsert = client.calls.find((c) => c.table === 'annual_report_profiles' && c.method === 'upsert')
    expect(upsert?.args[0]).toMatchObject({
      company_id: COMPANY_ID,
      is_public_limited_company: false,
      signer_roster_confirmed_at: expect.any(String),
    })
    expect(upsert?.args[0]).not.toHaveProperty('signer_roster_confirmed')
  })
})

// ─────────────────────────────────────────────────────────────────

describe('POST .../arsredovisning/versions', () => {
  const post = (body: unknown, query = '') =>
    postVersion(request(`${BASE}/versions${query}`, { method: 'POST', body: JSON.stringify(body) }), periodParams)
  const leaseRpcs = { 'rpc:acquire_sie_period_read': { data: 'lease-1', error: null }, 'rpc:finish_sie_period_read': NONE }

  it('400 for an unknown action or a client-supplied dividend', async () => {
    use({})
    expect((await post({ action: 'delete' })).status).toBe(400)
    expect((await post({ action: 'finalize', proposed_dividend: 100 })).status).toBe(400)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('404 PERIOD_NOT_FOUND without building anything', async () => {
    const client = use({ fiscal_periods: NONE })
    expect((await post({ action: 'snapshot' })).status).toBe(404)
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('409 ARSREDOVISNING_INCOMPLETE for finalize with a blocking signing-stage error', async () => {
    use({ fiscal_periods: PERIOD, ...leaseRpcs })
    vi.mocked(buildCanonicalAnnualReport).mockResolvedValue({
      ...MODEL,
      validation: { stage: 'signing', ok: false, error_count: 1, warning_count: 0, issues: [{ code: 'AR-SIGNERS-MISSING' }] },
    } as never)
    const res = await post({ action: 'finalize' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('ARSREDOVISNING_INCOMPLETE')
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('409 ARSREDOVISNING_INCOMPLETE for a snapshot whose statements do not tie', async () => {
    use({ fiscal_periods: PERIOD, ...leaseRpcs })
    vi.mocked(hasStatementIntegrityErrors).mockReturnValue(true)
    expect((await post({ action: 'snapshot' })).status).toBe(409)
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('a dry run answers the content hash and validation counts, without the lease or any write', async () => {
    const client = use({ fiscal_periods: PERIOD })
    const res = await post({ action: 'finalize' }, '?dry_run=true')
    expect(res.status).toBe(200)
    const preview = (await res.json()).data.preview
    expect(preview).toMatchObject({
      action: 'finalize',
      status_after: 'ready_for_signature',
      content_hash: annualReportContentHash(MODEL as never),
      validation: { ok: true, error_count: 0 },
      signer_count: 1,
    })
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, expect.objectContaining({ stage: 'signing' }))
    expect(wrote(client)).toBe(false)
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('409 ARSREDOVISNING_CONTENT_CHANGED when the content no longer hashes to the reviewed hash', async () => {
    use({ fiscal_periods: PERIOD, ...leaseRpcs })
    const res = await post({ action: 'snapshot', expected_content_hash: 'f'.repeat(64) })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_CONTENT_CHANGED')
    expect(createAnnualReportVersion).not.toHaveBeenCalled()
  })

  it('201 for a snapshot read under the SIE lease, with the curated version shape', async () => {
    const client = use({ fiscal_periods: PERIOD, ...leaseRpcs })
    const res = await post({ action: 'snapshot', expected_content_hash: annualReportContentHash(MODEL as never) })
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data).toMatchObject({ annual_report_version_id: VERSION_ID, status: 'draft', content_hash: 'a'.repeat(64) })
    expect(body.data.report_data).toBeUndefined()
    expect(client.calls.filter((c) => c.table === 'rpc' && !isIdempotencyClaim(c)).map((c) => c.method)).toEqual([
      'acquire_sie_period_read',
      'finish_sie_period_read',
    ])
    expect(createAnnualReportVersion).toHaveBeenCalledWith(client, 'user-1', MODEL, false)
  })

  it('finalize passes the signer and runs through the trusted service client', async () => {
    const client = use({ fiscal_periods: PERIOD, ...leaseRpcs })
    vi.mocked(createAnnualReportVersion).mockResolvedValue({ ...VERSION_ROW, status: 'ready_for_signature', finalized_at: '2027-03-01T08:05:00Z' } as never)
    const res = await post({ action: 'finalize', certificate_signer: { first_name: 'Anna', last_name: 'Andersson', role: 'VD' } })
    expect(res.status).toBe(201)
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(
      client,
      COMPANY_ID,
      PERIOD_ID,
      expect.objectContaining({ stage: 'signing', undertecknare: { firstName: 'Anna', lastName: 'Andersson', role: 'VD' } }),
    )
    expect(serviceClientMock).toHaveBeenCalledOnce()
    expect(createAnnualReportVersion).toHaveBeenCalledWith(client, 'user-1', MODEL, true)
  })

  it('409 ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION when finalize gives back a superseded version: nothing was locked', async () => {
    use({ fiscal_periods: PERIOD, ...leaseRpcs })
    vi.mocked(createAnnualReportVersion).mockResolvedValue({ ...VERSION_ROW, status: 'superseded', finalized_at: '2027-03-01T08:05:00Z' } as never)
    const res = await post({ action: 'finalize' })
    expect(res.status).toBe(409)
    const error = (await res.json()).error
    expect(error.code).toBe('ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION')
    expect(error.details).toMatchObject({ annual_report_version_id: VERSION_ID, version_number: 1, status: 'superseded' })
  })
})

// ─────────────────────────────────────────────────────────────────

describe('.../arsredovisning/signatures', () => {
  const post = (body: unknown, query = '') =>
    postSignature(request(`${BASE}/signatures${query}`, { method: 'POST', body: JSON.stringify(body) }), periodParams)
  const valid = { role: 'Styrelseledamot', signer_name: 'Anna Andersson' }

  it('GET lists the roster with qualified ids and no user ids', async () => {
    use({ fiscal_periods: PERIOD, arsredovisning_signature_requests: { data: [signatureRow()], error: null } })
    const res = await listSignatures(request(`${BASE}/signatures`), periodParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.signatures[0]).toMatchObject({ signature_id: SIGNATURE_ID, signer_name: 'Anna Andersson' })
    expect(body.data.signatures[0].user_id).toBeUndefined()
  })

  it('GET 403 without reports:read', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    use({})
    expect((await listSignatures(request(`${BASE}/signatures`), periodParams)).status).toBe(403)
  })

  it('POST 400 for a role ÅRL does not know or a personnummer as the name', async () => {
    use({})
    expect((await post({ role: 'Administrator', signer_name: 'Anna' })).status).toBe(400)
    expect((await post({ role: 'VD', signer_name: '19850101-1234' })).status).toBe(400)
  })

  it('POST 404 for a period outside the company', async () => {
    const client = use({ fiscal_periods: NONE })
    expect((await post(valid)).status).toBe(404)
    expect(wrote(client)).toBe(false)
  })

  it('POST 409 ARSREDOVISNING_SIGNER_ALREADY_EXISTS for a role and name already on the roster, in any case', async () => {
    const client = use({ fiscal_periods: PERIOD, arsredovisning_signature_requests: { data: [signatureRow()], error: null } })
    const res = await post({ role: 'Styrelseledamot', signer_name: ' anna ANDERSSON ' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ALREADY_EXISTS')
    expect(wrote(client)).toBe(false)
  })

  it('POST 409 ARSREDOVISNING_SIGNER_ALREADY_EXISTS for a person the last locked version has bound', async () => {
    // Nothing has changed since the lock: the roster is the locked version's
    // slots, and the next lock binds that person once.
    const client = use({
      fiscal_periods: PERIOD,
      arsredovisning_signature_requests: { data: [signatureRow({ annual_report_version_id: VERSION_ID, status: 'signed' })], error: null },
    })
    const res = await post(valid)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ALREADY_EXISTS')
    expect(wrote(client)).toBe(false)
  })

  it('POST 409 for a person whose slot on the locked version was declined: a lock copies that slot too', async () => {
    const client = use({
      fiscal_periods: PERIOD,
      arsredovisning_signature_requests: {
        data: [signatureRow({ id: 'sig-declined', status: 'declined', annual_report_version_id: VERSION_ID })],
        error: null,
      },
    })
    const res = await post(valid)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ALREADY_EXISTS')
    expect(wrote(client)).toBe(false)
  })

  it('POST 201 for a person whose only slot was declined while unbound: that slot is on no roster', async () => {
    use({
      fiscal_periods: PERIOD,
      arsredovisning_signature_requests: [
        { data: [signatureRow({ id: 'sig-declined', status: 'declined' })], error: null },
        { data: signatureRow(), error: null },
        { data: [signatureRow({ id: 'sig-declined', status: 'declined' }), signatureRow()], error: null },
      ],
    })
    expect((await post(valid)).status).toBe(201)
  })

  it('POST 409 ARSREDOVISNING_SIGNER_ALREADY_EXISTS when the same person was added in between (the unique index refuses the row)', async () => {
    use({
      fiscal_periods: PERIOD,
      arsredovisning_signature_requests: [NONE, { data: null, error: { code: '23505', message: 'duplicate key value' } }],
    })
    const res = await post(valid)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ALREADY_EXISTS')
  })

  it('POST dry run writes nothing', async () => {
    const client = use({ fiscal_periods: PERIOD, arsredovisning_signature_requests: NONE })
    const res = await post(valid, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ role: 'Styrelseledamot', clears_signer_roster_confirmation: true })
    expect(wrote(client)).toBe(false)
  })

  it('POST 201 adds a pending slot', async () => {
    const client = use({
      fiscal_periods: PERIOD,
      // The roster before, the inserted slot, the roster after (the slot is on it).
      arsredovisning_signature_requests: [NONE, { data: signatureRow(), error: null }, { data: [signatureRow()], error: null }],
    })
    const res = await post(valid)
    expect(res.status).toBe(201)
    expect((await res.json()).data).toMatchObject({ signature_id: SIGNATURE_ID, status: 'pending', annual_report_version_id: null })
    const insert = client.calls.find((c) => c.table === 'arsredovisning_signature_requests' && c.method === 'insert')
    expect(insert?.args[0]).toMatchObject({ company_id: COMPANY_ID, fiscal_period_id: PERIOD_ID, status: 'pending' })
  })

  it('POST 200 with the locked slot when the add puts the roster back on the locked version', async () => {
    // Anna was removed after the lock and is added back: the database drops
    // the unbound slots, the new one with them, and the roster is the locked
    // version's slots again.
    const LOCKED_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    use({
      fiscal_periods: PERIOD,
      arsredovisning_signature_requests: [
        { data: [signatureRow({ id: 'sig-erik', role: 'VD', signer_name: 'Erik Eriksson' })], error: null },
        { data: signatureRow(), error: null },
        {
          data: [
            signatureRow({ id: LOCKED_ID, annual_report_version_id: VERSION_ID, status: 'signed' }),
            signatureRow({ id: 'sig-erik-locked', role: 'VD', signer_name: 'Erik Eriksson', annual_report_version_id: VERSION_ID }),
          ],
          error: null,
        },
      ],
    })
    const res = await post(valid)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ signature_id: LOCKED_ID, annual_report_version_id: VERSION_ID, status: 'signed' })
  })
})

describe('PATCH/DELETE .../arsredovisning/signatures/:signatureId', () => {
  const patch = (body: unknown, query = '') =>
    patchSignature(request(`${BASE}/signatures/${SIGNATURE_ID}${query}`, { method: 'PATCH', body: JSON.stringify(body) }), signatureParams)
  const del = (query = '') =>
    deleteSignature(request(`${BASE}/signatures/${SIGNATURE_ID}${query}`, { method: 'DELETE' }), signatureParams)
  const signed = {
    status: 'signed',
    annual_report_version_id: VERSION_ID,
    signing_method: 'paper_original',
    evidence_reference: 'archive:AR-1',
    signed_at: '2026-03-01T10:00:00.000Z',
  }
  const READY = { data: { id: VERSION_ID, status: 'ready_for_signature', finalized_at: '2026-03-01T08:00:00.000Z' }, error: null }

  it('400 for signed without evidence, free-text evidence, or signed fields on a decline', async () => {
    use({})
    expect((await patch({ status: 'signed' })).status).toBe(400)
    expect((await patch({ ...signed, evidence_reference: 'Original i arkiv' })).status).toBe(400)
    expect((await patch({ status: 'declined', signing_method: 'bankid' })).status).toBe(400)
  })

  it('409 ARSREDOVISNING_VERSION_NOT_SIGNABLE when the version is not ready for signature', async () => {
    const client = use({ annual_report_versions: NONE })
    const res = await patch(signed)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_VERSION_NOT_SIGNABLE')
    expect(wrote(client)).toBe(false)
  })

  it('409 SIGNATURE_INVALID_TRANSITION for a slot bound to another version', async () => {
    use({
      annual_report_versions: READY,
      arsredovisning_signature_requests: { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }, error: null },
    })
    const res = await patch(signed)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SIGNATURE_INVALID_TRANSITION')
  })

  it('409 ARSREDOVISNING_SIGNER_ROSTER_CHANGED for a slot still on the unbound roster: a signature binds nothing', async () => {
    // Someone was added or removed after the version was locked. The unbound
    // slots are the roster of the next lock, not slots of this version.
    const client = use({
      annual_report_versions: READY,
      arsredovisning_signature_requests: { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: null }, error: null },
    })
    const res = await patch(signed)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    expect(wrote(client)).toBe(false)
    expect(serviceClientMock).not.toHaveBeenCalled()
  })

  it('400 ARSREDOVISNING_SIGNATURE_DATE_INVALID before finalization or in the future', async () => {
    const client = use({
      annual_report_versions: { data: { ...READY.data, finalized_at: '2026-03-02T08:00:00.000Z' }, error: null },
      arsredovisning_signature_requests: { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: VERSION_ID }, error: null },
    })
    const res = await patch(signed)
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNATURE_DATE_INVALID')
    expect((await patch({ ...signed, signed_at: '2999-03-01T10:00:00.000Z' })).status).toBe(400)
    expect(wrote(client)).toBe(false)
  })

  it('409 ARSREDOVISNING_VERSION_REPLACED on a version a later lock replaced, naming the later one', async () => {
    const LATER_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const client = use({
      annual_report_versions: [READY, { data: [{ id: LATER_ID, version_number: 3 }], error: null }],
      arsredovisning_signature_requests: { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: VERSION_ID, role: 'Styrelseledamot' }, error: null },
    })
    const res = await patch(signed)
    expect(res.status).toBe(409)
    const error = (await res.json()).error
    expect(error.code).toBe('ARSREDOVISNING_VERSION_REPLACED')
    expect(error.details).toMatchObject({ replaced_by_version_id: LATER_ID, replaced_by_version_number: 3 })
    expect(wrote(client)).toBe(false)
  })

  it('a dry run of a signature checks everything and writes nothing', async () => {
    const client = use({
      annual_report_versions: READY,
      arsredovisning_signature_requests: { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: VERSION_ID }, error: null },
    })
    const res = await patch(signed, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ status_after: 'signed', evidence_reference: 'archive:AR-1' })
    expect(wrote(client)).toBe(false)
    expect(serviceClientMock).not.toHaveBeenCalled()
  })

  it('records the signature evidence through the trusted service client, scoped to the path period', async () => {
    const client = use({
      annual_report_versions: READY,
      arsredovisning_signature_requests: [
        { data: { id: SIGNATURE_ID, status: 'pending', annual_report_version_id: VERSION_ID }, error: null },
        { data: signatureRow({ status: 'signed', annual_report_version_id: VERSION_ID, signing_method: 'paper_original', evidence_reference: 'archive:AR-1' }), error: null },
      ],
    })
    const res = await patch(signed)
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ signature_id: SIGNATURE_ID, status: 'signed', evidence_reference: 'archive:AR-1' })
    expect(serviceClientMock).toHaveBeenCalledOnce()
    const update = client.calls.find((c) => c.table === 'arsredovisning_signature_requests' && c.method === 'update')
    expect(update?.args[0]).toMatchObject({ status: 'signed', evidence_recorded_by: 'user-1', annual_report_version_id: VERSION_ID })
    expect(client.calls).toContainEqual({ table: 'arsredovisning_signature_requests', method: 'eq', args: ['fiscal_period_id', PERIOD_ID] })
    // Only a slot the version has bound: the update never reaches an unbound one.
    expect(client.calls).toContainEqual({ table: 'arsredovisning_signature_requests', method: 'eq', args: ['annual_report_version_id', VERSION_ID] })
    expect(client.calls.some((c) => c.table === 'arsredovisning_signature_requests' && c.method === 'or')).toBe(false)
  })

  it('declines a pending slot the locked version has bound, and 409 when it is no longer pending', async () => {
    const client = use({
      arsredovisning_signature_requests: [
        { data: { id: SIGNATURE_ID, annual_report_version_id: VERSION_ID }, error: null },
        { data: signatureRow({ status: 'declined', annual_report_version_id: VERSION_ID }), error: null },
      ],
    })
    const res = await patch({ status: 'declined' })
    expect(res.status).toBe(200)
    expect((await res.json()).data.status).toBe('declined')
    // The write itself never reaches a slot no version has bound.
    expect(client.calls).toContainEqual({ table: 'arsredovisning_signature_requests', method: 'not', args: ['annual_report_version_id', 'is', null] })

    use({ arsredovisning_signature_requests: NONE })
    const refused = await patch({ status: 'declined' })
    expect(refused.status).toBe(409)
    expect((await refused.json()).error.code).toBe('SIGNATURE_INVALID_TRANSITION')
  })

  it('409 ARSREDOVISNING_SIGNER_ROSTER_CHANGED for a decline on a slot still on the unbound roster, dry run or not', async () => {
    // After a roster change the unbound slots hold copies of the locked
    // version's signers. Declined there, the person would leave the roster
    // the next lock binds: taking someone off the roster is DELETE.
    const unbound = { data: { id: SIGNATURE_ID, annual_report_version_id: null }, error: null }
    const client = use({ arsredovisning_signature_requests: unbound })
    const res = await patch({ status: 'declined' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    expect(wrote(client)).toBe(false)
    expect(serviceClientMock).not.toHaveBeenCalled()

    const dry = use({ arsredovisning_signature_requests: unbound })
    const preview = await patch({ status: 'declined' }, '?dry_run=true')
    expect(preview.status).toBe(409)
    expect((await preview.json()).error.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_CHANGED')
    expect(wrote(dry)).toBe(false)
  })

  it('DELETE takes the signer off the roster through the database; a dry run asks its read-only preview; nothing removable is 409', async () => {
    const REMOVED = { data: [{ role: 'Styrelseledamot', signer_name: 'Anna Andersson' }], error: null }
    const scope = { p_company_id: COMPANY_ID, p_fiscal_period_id: PERIOD_ID, p_signature_id: SIGNATURE_ID }

    const dry = use({ 'rpc:remove_annual_report_signer_preview': REMOVED })
    const preview = await del('?dry_run=true')
    expect(preview.status).toBe(200)
    expect(wrote(dry)).toBe(false)
    expect(dry.calls).toContainEqual({ table: 'rpc', method: 'remove_annual_report_signer_preview', args: [scope] })
    expect(dry.calls.some((c) => c.table === 'rpc' && c.method === 'remove_annual_report_signer')).toBe(false)
    // The preview names who is removed: the approver of a staged removal reads a name, not a slot id.
    expect((await preview.json()).data.preview).toMatchObject({
      signature_id: SIGNATURE_ID,
      role: 'Styrelseledamot',
      signer_name: 'Anna Andersson',
      clears_signer_roster_confirmation: true,
    })

    // The slot may be unbound or bound by the last locked version: the
    // database decides, copies the locked roster when needed and deletes the
    // person's unbound slot. No door deletes a row itself.
    const client = use({ 'rpc:remove_annual_report_signer': REMOVED })
    const res = await del()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ signature_id: SIGNATURE_ID, deleted: true })
    expect(client.calls).toContainEqual({
      table: 'rpc',
      method: 'remove_annual_report_signer',
      args: [{ ...scope, p_user_id: 'user-1' }],
    })
    expect(client.calls.some((c) => c.table === 'arsredovisning_signature_requests' && c.method === 'delete')).toBe(false)

    // No row back: not on the roster, or its last signer whom the locked version has.
    use({ 'rpc:remove_annual_report_signer': { data: [], error: null } })
    const locked = await del()
    expect(locked.status).toBe(409)
    // v1 keeps the registry's answer; the reworded refusal is the MCP staging door's alone.
    const lockedError = (await locked.json()).error
    expect(lockedError.code).toBe('ARSREDOVISNING_SIGNER_ROSTER_LOCKED')
    expect(JSON.stringify(lockedError)).not.toContain('gnubok_list_arsredovisning_signatories')

    use({ 'rpc:remove_annual_report_signer': { data: null, error: { message: 'no write access' } } })
    expect((await del()).status).toBe(500)
  })
})

// ─────────────────────────────────────────────────────────────────

describe('file routes and the iXBRL pre-flight', () => {
  const leaseRpcs = { 'rpc:acquire_sie_period_read': { data: 'lease-1', error: null }, 'rpc:finish_sie_period_read': NONE }

  it('GET pdf renders the live draft under the SIE lease as an attachment', async () => {
    vi.mocked(renderToBuffer).mockResolvedValue(Buffer.from('annual PDF'))
    const client = use(leaseRpcs)
    const res = await getPdf(request(`${BASE}/pdf`), periodParams)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toContain('attachment')
    expect(res.headers.get('Content-Disposition')).toContain('arsredovisning-2026-12-31-utkast.pdf')
    expect(client.calls.filter((c) => c.table === 'rpc' && !isIdempotencyClaim(c)).map((c) => c.method)).toEqual([
      'acquire_sie_period_read',
      'finish_sie_period_read',
    ])
  })

  it('GET pdf of a signed version reads no live balances and takes no lease', async () => {
    vi.mocked(renderToBuffer).mockResolvedValue(Buffer.from('annual PDF'))
    vi.mocked(getAnnualReportVersion).mockResolvedValue({
      summary: { status: 'signed' },
      report_data: MODEL.report,
    } as never)
    const client = use({ arsredovisning_signature_requests: { data: [], error: null } })
    const res = await getPdf(request(`${BASE}/pdf?version_id=${VERSION_ID}`), periodParams)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain('papperskopia')
    expect(routeRpcCalls(client.rpc)).toEqual([])
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('GET pdf 404 for an unknown version, 400 for a malformed period id, 403 without reports:read', async () => {
    vi.mocked(getAnnualReportVersion).mockResolvedValue(null)
    use({})
    expect((await getPdf(request(`${BASE}/pdf?version_id=${VERSION_ID}`), periodParams)).status).toBe(404)
    const bad = await getPdf(request(`${BASE}/pdf`), { params: Promise.resolve({ companyId: COMPANY_ID, id: 'nope' }) })
    expect(bad.status).toBe(400)
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['bookkeeping:write'], mode: 'live' })
    expect((await getPdf(request(`${BASE}/pdf`), periodParams)).status).toBe(403)
  })

  it('GET ixbrl answers the XHTML document with the dividend forwarded', async () => {
    liveDraft(makeInput())
    use(leaseRpcs)
    const res = await getIxbrl(request(`${BASE}/ixbrl?proposed_dividend=50000`), periodParams)
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('application/xhtml+xml')
    expect(await res.text()).toContain('ID_DATUM_UNDERTECKNANDE_FASTSTALLELSEINTYG')
    expect(buildCanonicalAnnualReport).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, PERIOD_ID, { stage: 'draft', proposedDividend: 50000 })
  })

  it('GET ixbrl/validate answers the pre-flight as JSON under the SIE lease (issues are not failures)', async () => {
    const input = makeInput()
    input.underskrifter.signers = []
    liveDraft(input)
    const client = use(leaseRpcs)
    const res = await validateIxbrl(request(`${BASE}/ixbrl/validate`), periodParams)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.ok).toBe(false)
    expect(body.data.issues.map((issue: { code: string }) => issue.code)).toContain('1107')
    expect(body.data.annual_report_version_id).toBeNull()
    // It builds the live draft from the books, as the live files do; it writes nothing.
    expect(client.calls.filter((c) => c.table === 'rpc' && !isIdempotencyClaim(c)).map((c) => c.method)).toEqual([
      'acquire_sie_period_read',
      'finish_sie_period_read',
    ])
  })

  it('GET ixbrl/validate waits for an unfinished SIE import: 409 SIE_IMPORT_UNFINISHED before the books are read', async () => {
    liveDraft(makeInput())
    // acquire_sie_period_read's own refusal (migration 20260913200705).
    use({ 'rpc:acquire_sie_period_read': { data: null, error: { code: '55000', message: 'SIE_IMPORT_HOLD: importen pågår eller är oavslutad: fortsätt eller ångra den' } } })
    const res = await validateIxbrl(request(`${BASE}/ixbrl/validate`), periodParams)
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SIE_IMPORT_UNFINISHED')
    expect(buildCanonicalAnnualReport).not.toHaveBeenCalled()
  })

  it('GET ixbrl/validate reports what the generator left untagged, once', async () => {
    // A note whose redovisat värde is not its balance sheet post: the
    // generator prints the figure untagged and says so.
    const input = makeInput()
    input.br.ByggnaderMark = { current: 1_500_000, previous: null }
    input.noter = [
      ...input.noter,
      {
        number: input.noter.length + 1,
        title: 'Anläggningstillgångar',
        body: 'Byggnader och mark',
        fixedAssets: [
          {
            post: 'ByggnaderMark',
            label: 'Byggnader och mark',
            carrying: 2_000_000,
            blocks: [
              {
                key: 'cost',
                contra: false,
                rows: [
                  { key: 'cost.opening', label: 'Ingående anskaffningsvärden', amount: 2_000_000, effect: 1, kind: 'opening' },
                  { key: 'cost.closing', label: 'Utgående anskaffningsvärden', amount: 2_000_000, effect: 1, kind: 'closing' },
                ],
              },
            ],
          },
        ],
      },
    ]
    input.warnings = [...input.warnings, 'En varning som redan finns i underlaget.']
    liveDraft(input)
    use(leaseRpcs)
    const res = await validateIxbrl(request(`${BASE}/ixbrl/validate`), periodParams)
    expect(res.status).toBe(200)
    const messages = ((await res.json()).data.issues as Array<{ severity: string; message: string }>)
      .filter((issue) => issue.severity === 'warn')
      .map((issue) => issue.message)
    expect(messages.filter((message) => message.includes('beloppet i noten är inte taggat'))).toHaveLength(1)
    // The input's own warnings are issues of the pre-flight already: not repeated.
    expect(messages.filter((message) => message === 'En varning som redan finns i underlaget.')).toHaveLength(1)
  })

  it('GET ixbrl/validate 404 PERIOD_NOT_FOUND for a missing period, 400 for a malformed version id', async () => {
    vi.mocked(buildCanonicalAnnualReport).mockRejectedValue(new Error('Fiscal period not found'))
    use(leaseRpcs)
    const res = await validateIxbrl(request(`${BASE}/ixbrl/validate`), periodParams)
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('PERIOD_NOT_FOUND')
    expect((await validateIxbrl(request(`${BASE}/ixbrl/validate?version_id=nope`), periodParams)).status).toBe(400)
  })
})
