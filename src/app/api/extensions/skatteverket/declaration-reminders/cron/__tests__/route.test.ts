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

const remind = vi.fn()
vi.mock('@/extensions/general/skatteverket/lib/declaration-reminder', () => ({
  sendSkvDeclarationReminders: (...args: unknown[]) => remind(...args),
}))

async function callRoute() {
  const { GET } = await import('../route')
  return GET(new Request('https://example.test/api/extensions/skatteverket/declaration-reminders/cron'))
}

beforeEach(() => {
  vi.clearAllMocks()
  verifyCronSecret.mockReturnValue(null)
  registryGet.mockReturnValue({ id: 'skatteverket' })
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co')
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key')
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  remind.mockResolvedValue({ deadlines: 0, mailed: 0, claimRefused: 0, failed: 0 })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('GET /api/extensions/skatteverket/declaration-reminders/cron', () => {
  it('returns 401 when the cron secret is wrong', async () => {
    verifyCronSecret.mockReturnValue({ error: 'unauthorized' })
    const res = await callRoute()
    expect(res.status).toBe(401)
    expect(remind).not.toHaveBeenCalled()
  })

  it('answers 200 skipped without the extension', async () => {
    registryGet.mockReturnValue(undefined)
    const res = await callRoute()
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ skipped: true, reason: 'extension_disabled' })
    expect(remind).not.toHaveBeenCalled()
  })

  it('answers 200 skipped while the Skatteverket integration is off', async () => {
    vi.stubEnv('SKATTEVERKET_ENABLED', '')
    const res = await callRoute()
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ skipped: true, reason: 'skatteverket_off', mailed: 0 })
    expect(remind).not.toHaveBeenCalled()
  })

  it('sends the reminders and reports what came of it', async () => {
    remind.mockResolvedValue({ deadlines: 4, mailed: 2, claimRefused: 0, failed: 1 })

    const res = await callRoute()

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ deadlines: 4, mailed: 2, claimRefused: 0, failed: 1 })
    expect(remind).toHaveBeenCalledTimes(1)
  })
})
