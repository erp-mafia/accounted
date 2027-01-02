import { beforeEach, describe, expect, it, vi } from 'vitest'

const captureException = vi.fn()
const flushAnalytics = vi.fn(async () => {})

vi.mock('@/lib/analytics/posthog-server', () => ({
  getPostHogServer: () => ({ captureException }),
  flushAnalytics: () => flushAnalytics(),
}))

const loaders = vi.hoisted(() => ({ registerInitLoader: vi.fn(), registerExtensionLoader: vi.fn() }))
vi.mock('@/lib/initialized', () => loaders)
vi.mock('@/lib/company-features/load', () => ({ startCompanyFeatures: vi.fn(async () => {}) }))
const ran = vi.hoisted((): string[] => [])
vi.mock('@/lib/init', () => ({ ensureInitialized: () => void ran.push('lib/init') }))
vi.mock('@/lib/init-core', () => ({ ensureCoreInitialized: () => void ran.push('lib/init-core') }))
vi.mock('@/lib/extensions/load-one', () => ({ loadOneExtension: async (id: string) => void ran.push(`extension ${id}`) }))

import { onRequestError, register } from '../instrumentation'

type RequestInfo = Parameters<typeof onRequestError>[1]
type ContextInfo = Parameters<typeof onRequestError>[2]

function requestFor(path: string): RequestInfo {
  return { path, method: 'GET', headers: { 'x-posthog-distinct-id': 'd1' } } as RequestInfo
}

const context = { routerKind: 'App Router', routePath: '/api/x', routeType: 'route' } as ContextInfo

beforeEach(() => {
  vi.clearAllMocks()
})

describe('register', () => {
  it('says how the process loads all of lib/init, its core half and one extension, and loads none of them', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'nodejs')
    await register()
    vi.unstubAllEnvs()
    expect(ran).toEqual([])

    const [[all, core]] = loaders.registerInitLoader.mock.calls
    const [[one]] = loaders.registerExtensionLoader.mock.calls
    await core()
    await one('mail')
    await all()
    expect(ran).toEqual(['lib/init-core', 'extension mail', 'lib/init'])
  })
})

describe('onRequestError', () => {
  it('sends the path without the org number in its query string (#95)', async () => {
    await onRequestError(new Error('lookup failed'), requestFor('/api/company/check-org-number?org_number=8001011234'), context)

    expect(captureException).toHaveBeenCalledTimes(1)
    const [error, distinctId, properties] = captureException.mock.calls[0]
    expect(distinctId).toBe('d1')
    expect(properties).toEqual({ path: '/api/company/check-org-number?org_number=[REDACTED]', method: 'GET' })
    expect(JSON.stringify(properties)).not.toContain('8001011234')
    expect((error as Error).message).toBe('lookup failed')
    expect(flushAnalytics).toHaveBeenCalled()
  })

  it('redacts a personnummer quoted in the error message', async () => {
    await onRequestError(new Error('no company 800101-1234'), requestFor('/api/x'), context)

    const [error, , properties] = captureException.mock.calls[0]
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('[REDACTED]')
    expect(properties.path).toBe('/api/x')
  })
})
