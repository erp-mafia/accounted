/**
 * GET /income-tax/status: Skatteverket's status for the company's income tax
 * returns, through the Inkomstdeklaration 2-4 API. Hidden (404) until
 * SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL is set; read on a member's own
 * BankID token. The dispatcher answers an unauthenticated caller 401 before
 * any handler runs (ext/[...path] route tests); the handler's own 401 is a
 * company with no usable Skatteverket connection. Skatteverket is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

const statusesMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  getIncomeTaxStatuses: (...args: unknown[]) => statusesMock(...args),
}))

const userReadAuth = vi.fn()
vi.mock('../lib/resolve-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/resolve-auth')>()),
  resolveUserReadAuth: (...args: unknown[]) => userReadAuth(...args),
}))

const redovisare = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  resolveRedovisare: (...args: unknown[]) => redovisare(...args),
}))

// The overview also lists the year's uploads (income-tax-upload-route.test.ts covers that part).
vi.mock('../lib/income-tax-submissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-submissions')>()),
  latestIncomeTaxSubmissions: vi.fn(async () => ({ latest: null, latestSaved: null, latestUnclear: null })),
}))

const completeMock = vi.fn()
vi.mock('@/lib/deadlines/complete-tax-deadline', () => ({
  completeTaxDeadline: (...args: unknown[]) => completeMock(...args),
}))

const entityType = vi.fn()
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: (...args: unknown[]) => entityType(...args),
}))

import { skatteverketExtension } from '../index'
import { SkatteverketAuthError } from '../lib/api-client'
import { INCOME_TAX_STATUS_ROLE_MISSING_SV } from '../lib/income-tax-client'

const FISCAL_PERIOD_ID = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'
const BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'
const USER_AUTH = { mode: 'user', supabase: {}, userId: 'user-1', companyId: 'company-1' }

let fiscalPeriod: { data: unknown; error: unknown }
const settingsGet = vi.fn()
const settingsSet = vi.fn()

function makeCtx(): ExtensionContext {
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq']) chain[m] = vi.fn(() => chain)
  chain.maybeSingle = vi.fn(async () => fiscalPeriod)
  return {
    userId: 'user-1',
    companyId: 'company-1',
    supabase: { from: vi.fn(() => chain) },
    settings: { get: settingsGet, set: settingsSet, clear: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

function route(path = '/income-tax/status') {
  const found = testRoutes(skatteverketExtension).find((r) => r.method === 'GET' && r.path === path)
  if (!found) throw new Error(`${path} not registered`)
  return found
}

const request = (query: string, path = '/income-tax/status') =>
  new Request(`http://localhost/api/extensions/ext/skatteverket${path}${query}`)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-1')
  fiscalPeriod = { data: { period_end: '2025-12-31' }, error: null }
  entityType.mockResolvedValue('aktiebolag')
  redovisare.mockResolvedValue('165560000000')
  userReadAuth.mockResolvedValue({ ok: true, auth: USER_AUTH, source: 'user', tokenUserId: 'user-1' })
  settingsGet.mockResolvedValue(null)
  settingsSet.mockResolvedValue(undefined)
  completeMock.mockResolvedValue({ completed: 1 })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /income-tax/status', () => {
  it("answers the year's status and the whole list, read on the caller's own token", async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
    const rows = [
      { raTom: '2025-12-31', deklarationstyp: 'INK2', status: 'Deklaration inlämnad', statusDatum: '2026-05-04' },
      { raTom: '2024-12-31', deklarationstyp: 'INK2', status: 'Slutlig skatt fastställd', statusDatum: null },
    ]
    statusesMock.mockResolvedValue({ ok: true, statuses: rows })

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toEqual({
      data: { raTom: '2025-12-31', form: 'INK2', current: rows[0], statuses: rows, checkedAt: expect.any(String) },
    })
    expect(userReadAuth).toHaveBeenCalledWith(expect.anything(), 'company-1', { userId: 'user-1' })
    expect(statusesMock).toHaveBeenCalledWith(USER_AUTH, '165560000000', { companyId: 'company-1', userId: 'user-1' })

    // The year's answer is kept for the page, and the filed return ticks off the year's deadline.
    const [key, kept] = settingsSet.mock.calls[0]
    expect(key).toBe(`income_tax_status_${FISCAL_PERIOD_ID}`)
    expect(JSON.parse(kept)).toMatchObject({
      raTom: '2025-12-31',
      form: 'INK2',
      current: rows[0],
      checkedAt: body.data.checkedAt,
      environment: 'production',
    })
    expect(completeMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      ['inkomstdeklaration_ab', 'inkomstdeklaration_ekonomisk_forening'],
      '2025',
      'submitted',
    )
  })

  it('answers current null when Skatteverket lists nothing for the year; an ideell förening reads as INK3', async () => {
    entityType.mockResolvedValue('ideell_forening')
    statusesMock.mockResolvedValue({ ok: true, statuses: [] })

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      data: { raTom: '2025-12-31', form: 'INK3', current: null, statuses: [], checkedAt: expect.any(String) },
    })
    expect(completeMock).not.toHaveBeenCalled()
  })

  it('404 while the API is off here: no base URL, or the integration off; nothing is read', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    const off = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())
    expect(off.status).toBe(404)
    await expect(off.json()).resolves.toMatchObject({ code: 'INCOME_TAX_API_OFF' })

    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
    vi.stubEnv('SKATTEVERKET_ENABLED', 'false')
    const disabled = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())
    expect(disabled.status).toBe(404)

    expect(userReadAuth).not.toHaveBeenCalled()
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('400 for a missing or malformed fiscal_period_id', async () => {
    const missing = await route().handler(request(''), makeCtx())
    expect(missing.status).toBe(400)
    const malformed = await route().handler(request('?fiscal_period_id=2025'), makeCtx())
    expect(malformed.status).toBe(400)
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it("404 for a räkenskapsår the company does not have", async () => {
    fiscalPeriod = { data: null, error: null }

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({ code: 'FISCAL_PERIOD_NOT_FOUND' })
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('422 for an enskild firma, whose NE goes with Inkomstdeklaration 1', async () => {
    entityType.mockResolvedValue('enskild_firma')

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'INCOME_TAX_FORM_NOT_SUPPORTED' })
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('401 when no member has a usable Skatteverket connection', async () => {
    userReadAuth.mockResolvedValue({ ok: false, reason: 'no_token' })
    const none = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())
    expect(none.status).toBe(401)
    await expect(none.json()).resolves.toMatchObject({ code: 'NOT_CONNECTED' })

    userReadAuth.mockResolvedValue({ ok: false, reason: 'needs_reconsent' })
    const expired = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())
    expect(expired.status).toBe(401)
    await expect(expired.json()).resolves.toMatchObject({ code: 'SESSION_EXPIRED' })
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it('403 naming the roles when the person may not see the status', async () => {
    statusesMock.mockRejectedValue(new SkatteverketAuthError(INCOME_TAX_STATUS_ROLE_MISSING_SV, 'BEHORIGHET_SAKNAS'))

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: INCOME_TAX_STATUS_ROLE_MISSING_SV, code: 'BEHORIGHET_SAKNAS' })
  })

  it("502 with Skatteverket's failure worded", async () => {
    statusesMock.mockResolvedValue({
      ok: false,
      kind: 'skv_failing',
      httpStatus: 500,
      messageSv: 'Skatteverkets tjänst svarade med ett fel (500). Försök igen om en minut.',
    })

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toMatchObject({ code: 'SKATTEVERKET_API_ERROR' })
    expect(settingsSet).not.toHaveBeenCalled()
  })

  it("the company's missing organisationsnummer is answered as the other doors answer it", async () => {
    const refusal = Object.assign(new Error('missing'), { code: 'SKV_ORG_NUMBER_MISSING' })
    redovisare.mockRejectedValue(refusal)

    const res = await route().handler(request(`?fiscal_period_id=${FISCAL_PERIOD_ID}`), makeCtx())

    expect(res.status).toBeGreaterThanOrEqual(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'SKV_ORG_NUMBER_MISSING' })
  })
})

describe('GET /income-tax/overview', () => {
  const overview = (query: string) => route('/income-tax/overview').handler(request(query, '/income-tax/overview'), makeCtx())
  const STORED = {
    raTom: '2025-12-31',
    form: 'INK2',
    current: { raTom: '2025-12-31', deklarationstyp: 'INK2', status: 'Deklaration utskickad', statusDatum: null },
    checkedAt: '2026-12-14T09:00:00.000Z',
    filed: null,
    filedBefore: null,
  }

  it('answers the year and the last status kept, without calling Skatteverket', async () => {
    settingsGet.mockResolvedValue(JSON.stringify({ ...STORED, environment: 'test' }))

    const res = await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      data: {
        raTom: '2025-12-31',
        form: 'INK2',
        stored: STORED,
        upload: { latest: null, latestSaved: null, latestUnclear: null, stale: null, refused: null },
      },
    })
    expect(settingsGet).toHaveBeenCalledWith(`income_tax_status_${FISCAL_PERIOD_ID}`)
    expect(userReadAuth).not.toHaveBeenCalled()
    expect(statusesMock).not.toHaveBeenCalled()
  })

  it("answers stored null when nothing was kept, or what was kept is for another year end or from Skatteverket's other service", async () => {
    const none = await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)
    await expect(none.json()).resolves.toMatchObject({ data: { stored: null } })

    settingsGet.mockResolvedValue(JSON.stringify({ ...STORED, environment: 'test', raTom: '2025-06-30' }))
    const redated = await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)
    await expect(redated.json()).resolves.toMatchObject({ data: { stored: null } })

    settingsGet.mockResolvedValue(JSON.stringify({ ...STORED, environment: 'production' }))
    const otherService = await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)
    await expect(otherService.json()).resolves.toMatchObject({ data: { stored: null } })
  })

  it('404 while the API is off, which is how the page knows to show nothing', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')

    const res = await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)

    expect(res.status).toBe(404)
    expect(settingsGet).not.toHaveBeenCalled()
  })

  it('400 for a malformed fiscal_period_id, 404 for a year the company does not have, 422 for an enskild firma', async () => {
    expect((await overview('?fiscal_period_id=x')).status).toBe(400)

    fiscalPeriod = { data: null, error: null }
    expect((await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)).status).toBe(404)

    fiscalPeriod = { data: { period_end: '2025-12-31' }, error: null }
    entityType.mockResolvedValue('enskild_firma')
    expect((await overview(`?fiscal_period_id=${FISCAL_PERIOD_ID}`)).status).toBe(422)
  })
})
