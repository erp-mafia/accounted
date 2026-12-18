import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetGlobalSingletons } from '@/lib/global-singleton'

/**
 * registerConfiguredPeppolTransports() wires the connector transport only on
 * a self-hosted instance in connector mode (connector key, no own Qvalia
 * keys). Hosted keeps its own keys, so nothing changes there. The registry is
 * process state (lib/global-singleton.ts), so every case gets a fresh module
 * graph and fresh process-wide state.
 */

const ENV = ['GNUBOK_CONNECTOR_KEY', 'GNUBOK_CONNECT_URL', 'QVALIA_API_KEY', 'QVALIA_PARTNER_REG_NO', 'QVALIA_BASE_URL', 'PEPPOL_TRANSPORT_PROVIDER'] as const

beforeEach(() => {
  vi.resetModules()
  resetGlobalSingletons()
  for (const key of ENV) vi.stubEnv(key, '')
})
afterEach(() => vi.unstubAllEnvs())

async function load() {
  const registry = await import('@/lib/invoices/peppol-transport')
  const transports = await import('@/lib/invoices/transports')
  return { ...registry, ...transports }
}

describe('registerConfiguredPeppolTransports in connector mode', () => {
  it('registers nothing without keys of any kind', async () => {
    const m = await load()
    expect(m.registerConfiguredPeppolTransports({}).map((t) => t.provider)).toEqual([])
    expect((await m.getPeppolTransportAvailability()).available).toBe(false)
  })

  it('registers the connector transport when a connector key is set and no Qvalia keys are', async () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    const m = await load()
    expect(m.registerConfiguredPeppolTransports({}).map((t) => t.provider)).toEqual(['connector'])
    expect(await m.getPeppolTransportAvailability()).toEqual({ available: true, provider: 'connector' })
    // Idempotent: a second call registers nothing new.
    expect(m.registerConfiguredPeppolTransports({})).toEqual([])
  })

  it('prefers own Qvalia keys over the connector (hosted, or a self-host with its own access point)', async () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    const env = { QVALIA_API_KEY: 'k', QVALIA_PARTNER_REG_NO: '5560000000', QVALIA_BASE_URL: 'https://api-test.qvalia.com' }
    vi.stubEnv('QVALIA_API_KEY', env.QVALIA_API_KEY)
    vi.stubEnv('QVALIA_PARTNER_REG_NO', env.QVALIA_PARTNER_REG_NO)
    const m = await load()
    expect(m.registerConfiguredPeppolTransports(env).map((t) => t.provider)).toEqual(['qvalia'])
    expect(await m.getPeppolTransport('connector')).toBeNull()
    // Own keys still need the explicit provider selection, exactly as before.
    expect(await m.getPeppolTransportAvailability()).toEqual({ available: false, provider: null, reason: 'provider_selection_required' })
  })
})

describe('the connector transport finds the company in its own tables', () => {
  afterEach(() => {
    vi.doUnmock('@/lib/auth/api-keys')
    vi.doUnmock('@/lib/invoices/transports/connector')
  })

  it('throws when that read fails, so no call goes out bound to no company', async () => {
    vi.stubEnv('GNUBOK_CONNECTOR_KEY', 'gnubok_ck_test')
    const { createTableMockSupabase } = await import('@/tests/helpers')
    const timeout = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const failing = createTableMockSupabase({ peppol_deliveries: timeout, peppol_registrations: timeout })
    vi.doMock('@/lib/auth/api-keys', async (importOriginal) => ({
      ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
      createServiceClientNoCookies: () => failing.supabase,
    }))
    type Deps = {
      companyFor: (providerSubmissionId: string) => Promise<string | null>
      companyForParticipant: (participant: { scheme: string; identifier: string }) => Promise<string | null>
    }
    const captured: { deps?: Deps } = {}
    vi.doMock('@/lib/invoices/transports/connector', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@/lib/invoices/transports/connector')>()
      return {
        ...actual,
        createConnectorPeppolTransport: (...args: Parameters<typeof actual.createConnectorPeppolTransport>) => {
          captured.deps = args[1] as unknown as Deps
          return actual.createConnectorPeppolTransport(...args)
        },
      }
    })
    const m = await load()
    m.registerConfiguredPeppolTransports({})

    const deps = captured.deps
    if (!deps) throw new Error('the connector transport was not created')
    await expect(deps.companyFor('submission-1')).rejects.toThrow(/statement timeout/)
    await expect(deps.companyForParticipant({ scheme: '0007', identifier: '5560000000' })).rejects.toThrow(/statement timeout/)
  })
})
