import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const verifyCronSecret = vi.fn((..._args: unknown[]) => null as unknown)
vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: (...args: unknown[]) => verifyCronSecret(...args),
}))

const registryGet = vi.fn()
vi.mock('@/lib/extensions/registry', () => ({
  extensionRegistry: { get: (...args: unknown[]) => registryGet(...args) },
}))

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn(() => ({ from: vi.fn() })) }))

const check = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/income-tax-status-check', () => ({
  checkUploadedIncomeTaxReturns: (...args: unknown[]) => check(...args),
}))

async function callRoute() {
  const { GET } = await import('../route')
  return GET(new Request('https://example.test/api/extensions/skatteverket/income-tax/status/cron'))
}

beforeEach(() => {
  vi.clearAllMocks()
  verifyCronSecret.mockReturnValue(null)
  registryGet.mockReturnValue({ id: 'skatteverket' })
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key')
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
  check.mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/extensions/skatteverket/income-tax/status/cron', () => {
  it('returns 401 when the cron secret is wrong', async () => {
    verifyCronSecret.mockReturnValue({ error: 'unauthorized' })
    const res = await callRoute()
    expect(res.status).toBe(401)
    expect(check).not.toHaveBeenCalled()
  })

  it('answers 200 skipped without the extension', async () => {
    registryGet.mockReturnValue(undefined)
    const res = await callRoute()
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ skipped: true, reason: 'extension_disabled', processed: 0 })
    expect(check).not.toHaveBeenCalled()
  })

  it('answers 200 skipped while the Inkomstdeklaration 2-4 API is off', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    const res = await callRoute()
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ skipped: true, reason: 'income_tax_api_off', processed: 0 })
    expect(check).not.toHaveBeenCalled()
  })

  it('runs the check within its time budget and reports what came of it', async () => {
    check.mockResolvedValue([
      { companyId: 'c1', fiscalPeriodId: 'f1', outcome: 'filed' },
      { companyId: 'c2', fiscalPeriodId: 'f2', outcome: 'waiting' },
      { companyId: 'c3', fiscalPeriodId: 'f3', outcome: 'no_connection', detail: 'no_token' },
    ])

    const res = await callRoute()

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ processed: 3, filed: 1, waiting: 1, noConnection: 1, errors: 0 })
    expect(check).toHaveBeenCalledWith(expect.anything(), { budgetMs: 60_000 })
  })
})
