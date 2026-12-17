/**
 * POST /income-tax/upload: the year's INK2 into the company's eget utrymme at
 * Skatteverket, and the overview's upload part. Hidden (404) until
 * SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL is set. The dispatcher answers
 * an unauthenticated caller 401 before any handler runs (ext/[...path] route
 * tests); the handler's own 401 is a caller without a usable Skatteverket
 * connection, thrown by the transport. Skatteverket and track H1's builders
 * are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn(async () => null),
}))

const sandboxMock = vi.fn()
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  isSandboxCompany: (...args: unknown[]) => sandboxMock(...args),
}))

const buildMock = vi.fn()
const uploadMock = vi.fn()
vi.mock('../lib/income-tax-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-upload')>()),
  buildIncomeTaxUnderlag: (...args: unknown[]) => buildMock(...args),
  uploadIncomeTaxReturn: (...args: unknown[]) => uploadMock(...args),
}))

const latestMock = vi.fn()
vi.mock('../lib/income-tax-submissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-submissions')>()),
  latestIncomeTaxSubmissions: (...args: unknown[]) => latestMock(...args),
}))

const redovisare = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  resolveRedovisare: (...args: unknown[]) => redovisare(...args),
}))

const entityType = vi.fn()
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: (...args: unknown[]) => entityType(...args),
}))

import { skatteverketExtension } from '../index'
import { SkatteverketAuthError } from '../lib/api-client'
import { xbrlSha256 } from '../lib/income-tax-upload'
import { IncomeTaxXbrlRefusedError } from '@/lib/reports/income-tax-xbrl'

const FISCAL_PERIOD_ID = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'
const BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'
const DEEP_LINK = 'https://www7.skatteverket.se/portal/foretag-inkomstdeklaration-granska-och-skicka-in'
const XBRL = '<xbrli:xbrl/>'

let role: string
let profile: { full_name: string | null; email: string | null } | null
let fiscalPeriod: { data: unknown; error: unknown }
const settingsGet = vi.fn()

function makeCtx(): ExtensionContext {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq']) chain[m] = vi.fn(() => chain)
    chain.maybeSingle = vi.fn(async () => {
      if (table === 'company_members') return { data: { role }, error: null }
      if (table === 'profiles') return { data: profile, error: null }
      if (table === 'fiscal_periods') return fiscalPeriod
      return { data: null, error: null }
    })
    return chain
  })
  return {
    userId: 'user-1',
    companyId: 'company-1',
    supabase: { from },
    settings: { get: settingsGet, set: vi.fn(), clear: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

function route(method: 'GET' | 'POST', path: string) {
  const found = testRoutes(skatteverketExtension).find((r) => r.method === method && r.path === path)
  if (!found) throw new Error(`${method} ${path} not registered`)
  return found
}

const upload = (body: unknown) =>
  route('POST', '/income-tax/upload').handler(
    new Request('http://localhost/api/extensions/ext/skatteverket/income-tax/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    makeCtx(),
  )

const filed = (status: string) =>
  JSON.stringify({
    raTom: '2025-12-31',
    form: 'INK2',
    current: { raTom: '2025-12-31', deklarationstyp: 'INK2', status, statusDatum: '2026-05-04' },
    checkedAt: '2026-05-05T08:00:00.000Z',
    environment: 'test',
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-1')
  role = 'owner'
  profile = { full_name: 'Test Testsson', email: 'test@example.se' }
  fiscalPeriod = { data: { period_end: '2025-12-31' }, error: null }
  settingsGet.mockResolvedValue(null)
  sandboxMock.mockResolvedValue(false)
  entityType.mockResolvedValue('aktiebolag')
  redovisare.mockResolvedValue('165560000000')
  buildMock.mockResolvedValue({ xbrl: XBRL, companyName: 'Testbolaget AB' })
  uploadMock.mockResolvedValue({ kind: 'saved', mottaget: 'e525c595', signingUrl: DEEP_LINK })
  latestMock.mockResolvedValue({ latest: null, latestSaved: null })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /income-tax/upload', () => {
  it('builds the INK2, sends it on the caller with the company as filframställare, and answers the deep link', async () => {
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      data: { outcome: 'saved', signingUrl: DEEP_LINK, mottaget: 'e525c595', savedAt: expect.any(String) },
    })
    const year = { raTom: '2025-12-31', form: 'INK2', idPers: '165560000000', fiscalPeriodId: FISCAL_PERIOD_ID }
    expect(buildMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), year)
    expect(uploadMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      year,
      { xbrl: XBRL, companyName: 'Testbolaget AB' },
      { namn: 'Testbolaget AB', kontaktperson: 'Test Testsson', epost: 'test@example.se' },
    )
  })

  it('404 while the API is off, before anything is read', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('404 for a company that is not switched on, before anything is read', async () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-2')
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({ code: 'INCOME_TAX_API_OFF' })
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('400 without a fiscal_period_id', async () => {
    const res = await upload({})
    expect(res.status).toBe(400)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it("404 for a räkenskapsår the company does not have", async () => {
    fiscalPeriod = { data: null, error: null }
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it('403 for a viewer, and for a sandbox company, before anything is built', async () => {
    role = 'viewer'
    expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID })).status).toBe(403)
    role = 'owner'
    sandboxMock.mockResolvedValue(true)
    expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID })).status).toBe(403)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('401 when the caller has no usable connection (the transport refuses)', async () => {
    uploadMock.mockRejectedValue(new SkatteverketAuthError('Inte ansluten till Skatteverket.', 'NOT_CONNECTED'))
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toMatchObject({ code: 'NOT_CONNECTED' })
  })

  it("sends an ideell förening's INK3 the same way", async () => {
    entityType.mockResolvedValue('ideell_forening')

    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })

    expect(res.status).toBe(200)
    const year = { raTom: '2025-12-31', form: 'INK3', idPers: '165560000000', fiscalPeriodId: FISCAL_PERIOD_ID }
    expect(buildMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), year)
    expect(uploadMock).toHaveBeenCalledWith(expect.anything(), year, expect.anything(), expect.anything())
  })

  it('422 for a caller without a name', async () => {
    profile = { full_name: null, email: 'test@example.se' }
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'INCOME_TAX_CONTACT_MISSING' })
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it("422 with the reasons when the figures cannot be filed (track H1's refusal)", async () => {
    buildMock.mockRejectedValue(new IncomeTaxXbrlRefusedError(['Fält 7104 och 7114 kan inte båda vara ifyllda.']))
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({
      code: 'TAX_DECL_XBRL_REFUSED',
      reasons: ['Fält 7104 och 7114 kan inte båda vara ifyllda.'],
    })
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it('409 for a return Skatteverket already has, sent again only when the caller confirms', async () => {
    settingsGet.mockResolvedValue(filed('Deklaration inlämnad'))
    const refused = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(refused.status).toBe(409)
    await expect(refused.json()).resolves.toMatchObject({ code: 'INCOME_TAX_ALREADY_FILED', status: 'Deklaration inlämnad' })
    expect(uploadMock).not.toHaveBeenCalled()

    settingsGet.mockResolvedValue(filed('Slutlig skatt fastställd'))
    const omprovning = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(omprovning.status).toBe(409)
    await expect(omprovning.json()).resolves.toMatchObject({ error: expect.stringContaining('omprövning') })

    expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID, replace_filed: true })).status).toBe(200)
  })

  it.each([
    [{ kind: 'refused', httpStatus: 400, messageSv: 'inte sparat', errors: ['Identifier är inte deklarant'] }, 422, 'INCOME_TAX_UNDERLAG_REFUSED'],
    [{ kind: 'not_found', httpStatus: 404, messageSv: 'inget räkenskapsår' }, 422, 'INCOME_TAX_YEAR_UNKNOWN_AT_SKATTEVERKET'],
    [{ kind: 'not_open', httpStatus: 503, messageSv: 'inte öppnat', opensOn: '2027-01-07' }, 409, 'INCOME_TAX_PERIOD_NOT_OPEN'],
    [{ kind: 'request_refused', httpStatus: 415, messageSv: 'vårt fel' }, 502, 'SKATTEVERKET_API_ERROR'],
    [{ kind: 'skv_failing', httpStatus: 500, messageSv: 'oklart' }, 502, 'SKATTEVERKET_API_ERROR'],
    [{ kind: 'unknown', messageSv: 'inget svar' }, 503, 'SKATTEVERKET_UNAVAILABLE'],
  ])("answers Skatteverket's %o with its own sentence", async (result, status, code) => {
    uploadMock.mockResolvedValue(result)
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(status)
    await expect(res.json()).resolves.toMatchObject({ error: result.messageSv, code, outcome: result.kind })
  })
})

describe('GET /income-tax/overview: the upload part', () => {
  const overview = () =>
    route('GET', '/income-tax/overview').handler(
      new Request(`http://localhost/api/extensions/ext/skatteverket/income-tax/overview?fiscal_period_id=${FISCAL_PERIOD_ID}`),
      makeCtx(),
    )
  const attempt = (outcome: string, sha: string, createdAt: string) => ({
    id: createdAt,
    form: 'INK2',
    ra_tom: '2025-12-31',
    outcome,
    mottaget: null,
    signing_url: outcome === 'saved' ? DEEP_LINK : null,
    skv_errors: outcome === 'refused' ? ['fel'] : null,
    opens_on: null,
    xbrl_sha256: sha,
    document_id: null,
    user_id: 'user-1',
    created_at: createdAt,
  })

  it('shows the saved underlag with its link, and that the books have not moved on', async () => {
    const saved = attempt('saved', xbrlSha256(XBRL), '2026-05-01T10:00:00.000Z')
    latestMock.mockResolvedValue({ latest: saved, latestSaved: saved })

    const res = await overview()

    await expect(res.json()).resolves.toMatchObject({
      data: {
        upload: {
          latestSaved: { outcome: 'saved', signingUrl: DEEP_LINK, createdAt: '2026-05-01T10:00:00.000Z' },
          stale: false,
        },
      },
    })
  })

  it('says when the books have moved on since, and keeps a later refused attempt apart', async () => {
    latestMock.mockResolvedValue({
      latest: attempt('refused', 'b'.repeat(64), '2026-05-02T10:00:00.000Z'),
      latestSaved: attempt('saved', 'a'.repeat(64), '2026-05-01T10:00:00.000Z'),
    })

    const body = await (await overview()).json()

    expect(body.data.upload.stale).toBe(true)
    expect(body.data.upload.latest).toMatchObject({ outcome: 'refused', errors: ['fel'] })
  })

  it('claims nothing about staleness when nothing is saved or today\'s underlag cannot be built', async () => {
    expect((await (await overview()).json()).data.upload).toEqual({ latest: null, latestSaved: null, stale: null })
    expect(buildMock).not.toHaveBeenCalled()

    latestMock.mockResolvedValue({ latest: null, latestSaved: attempt('saved', 'a'.repeat(64), '2026-05-01T10:00:00.000Z') })
    buildMock.mockRejectedValue(new IncomeTaxXbrlRefusedError(['x']))
    expect((await (await overview()).json()).data.upload.stale).toBeNull()
  })
})
