import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetGlobalSingletons } from '@/lib/global-singleton'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn, error: vi.fn(), info: vi.fn() }) }))

const CORE = ['NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_APP_URL', 'CRON_SECRET']

async function validate() {
  const { validateEnvironment } = await import('../validate-environment')
  validateEnvironment()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  resetGlobalSingletons()
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example')
  for (const name of CORE) vi.stubEnv(name, 'set')
})
afterEach(() => vi.unstubAllEnvs())

describe('validateEnvironment', () => {
  it('names every setting an installation needs that is missing', async () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
    vi.stubEnv('CRON_SECRET', '')
    await expect(validate()).rejects.toThrow('Missing required environment variables: SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET')
  })

  it('checks nothing in a build, where the settings are absent or placeholders', async () => {
    for (const name of CORE) vi.stubEnv(name, '')
    for (const url of ['', '__NEXT_PUBLIC_SUPABASE_URL__']) {
      vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url)
      await expect(validate()).resolves.toBeUndefined()
    }
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns once per process about what only some extensions need, and takes either name of a setting', async () => {
    vi.stubEnv('ENABLE_BANKING_APP_ID', '')
    vi.stubEnv('ENABLE_BANKING_APP_ID_PRODUCTION', 'set')
    vi.stubEnv('WHATSAPP_ACCESS_TOKEN', '')
    await validate()
    vi.resetModules()
    await validate()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('WHATSAPP_ACCESS_TOKEN')
    expect(warn.mock.calls[0][0]).not.toContain('ENABLE_BANKING_APP_ID')
  })
})
