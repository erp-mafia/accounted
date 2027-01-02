import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

type Answer = { data: unknown[] | null; error: { message: string } | null }

const answers: Array<Answer | Promise<Answer>> = []
const calls: Array<{ table: string; filters: Array<[string, unknown]> }> = []

function query(table: string) {
  const call = { table, filters: [] as Array<[string, unknown]> }
  calls.push(call)
  const chain = {
    select: () => chain,
    eq: (column: string, value: unknown) => {
      call.filters.push([column, value])
      return chain
    },
    order: () => chain,
    range: () => answers.shift() ?? Promise.resolve({ data: [], error: null }),
  }
  return chain
}

const createServiceRoleClient = vi.fn((_url: string, _key: string) => ({ from: query }))

vi.mock('@/lib/supabase/service-client', () => ({
  createServiceRoleClient: (url: string, key: string) => createServiceRoleClient(url, key),
}))

import { refreshCompanyFeatures, startCompanyFeatures } from '../load'
import { companyFeatureOn, companyFeaturesStale, resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '../rollout'

beforeEach(() => {
  vi.clearAllMocks()
  answers.length = 0
  calls.length = 0
  resetCompanyFeatureSnapshot()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('refreshCompanyFeatures', () => {
  it('reads the enabled rows of company_features into the snapshot', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://db.example')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-role-key')
    answers.push({ data: [{ company_id: A, feature_key: 'arkiv' }], error: null })

    await refreshCompanyFeatures()

    expect(createServiceRoleClient).toHaveBeenCalledWith('https://db.example', 'service-role-key')
    expect(calls).toEqual([{ table: 'company_features', filters: [['enabled', true]] }])
    expect(companyFeatureOn('arkiv', A, {})).toBe(true)
    expect(companyFeatureOn('arkiv', B, {})).toBe(false)
    expect(companyFeaturesStale()).toBe(false)
  })

  it('runs one read at a time', async () => {
    answers.push({ data: [{ company_id: A, feature_key: 'arkiv' }], error: null })

    await Promise.all([refreshCompanyFeatures(), refreshCompanyFeatures()])

    expect(calls).toHaveLength(1)
  })

  it('never throws: a failed read keeps the last rows and waits a TTL', async () => {
    setCompanyFeatureRows([{ company_id: A, feature_key: 'arkiv' }], 0)
    answers.push({ data: null, error: { message: 'relation "public.company_features" does not exist' } })

    await expect(refreshCompanyFeatures()).resolves.toBeUndefined()

    expect(companyFeatureOn('arkiv', A, {})).toBe(true)
    expect(companyFeaturesStale()).toBe(false)
  })

  it('never throws when the service client cannot be made', async () => {
    createServiceRoleClient.mockImplementationOnce(() => {
      throw new Error('supabaseKey is required.')
    })

    await expect(refreshCompanyFeatures()).resolves.toBeUndefined()
    expect(calls).toHaveLength(0)

    expect(companyFeatureOn('arkiv', A, { ARKIV_COMPANY_IDS: A })).toBe(true)
    expect(companyFeatureOn('arkiv', B, { ARKIV_COMPANY_IDS: A })).toBe(false)

    // The next refresh reads again: a failure before the first await leaves no stuck read behind.
    answers.push({ data: [{ company_id: B, feature_key: 'arkiv' }], error: null })
    await refreshCompanyFeatures()
    expect(calls).toHaveLength(1)
    expect(companyFeatureOn('arkiv', B, {})).toBe(true)
  })
})

describe('startCompanyFeatures', () => {
  it('loads the table before it returns and registers the background refresh', async () => {
    answers.push({ data: [{ company_id: A, feature_key: 'autogiro' }], error: null })

    await startCompanyFeatures()

    expect(companyFeatureOn('autogiro', A, {})).toBe(true)

    // Stale: the next read starts a refresh in the background and answers from the snapshot.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    answers.push({ data: [{ company_id: B, feature_key: 'autogiro' }], error: null })
    expect(companyFeatureOn('autogiro', A, {})).toBe(true)
    expect(calls).toHaveLength(2)
    await refreshCompanyFeatures()
    expect(companyFeatureOn('autogiro', B, {})).toBe(true)
    expect(companyFeatureOn('autogiro', A, {})).toBe(false)
  })

  it('stops waiting after the timeout and lets the load finish in the background', async () => {
    let finish: (answer: Answer) => void = () => {}
    answers.push(new Promise<Answer>((resolve) => (finish = resolve)))

    await startCompanyFeatures(5)

    expect(companyFeatureOn('autogiro', A, {})).toBe(false)
    finish({ data: [{ company_id: A, feature_key: 'autogiro' }], error: null })
    await refreshCompanyFeatures()
    expect(companyFeatureOn('autogiro', A, {})).toBe(true)
  })
})
