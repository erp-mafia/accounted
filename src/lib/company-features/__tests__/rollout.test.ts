import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  COMPANY_FEATURES_TTL_MS,
  companyFeatureConfigured,
  companyFeatureInTable,
  companyFeatureOn,
  companyFeatureRollout,
  companyFeaturesStale,
  envCompanyRollout,
  keepCompanyFeatureRows,
  parseCompanyAllowlist,
  registerCompanyFeaturesRefresher,
  resetCompanyFeatureSnapshot,
  setCompanyFeatureRows,
} from '../rollout'
import { COMPANY_FEATURE_KEYS, COMPANY_FEATURES, isCompanyFeatureKey } from '../registry'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'

afterEach(() => {
  resetCompanyFeatureSnapshot()
  vi.useRealTimers()
})

describe('parseCompanyAllowlist', () => {
  it('reads unset, blank and comma-only as nobody', () => {
    expect(parseCompanyAllowlist(undefined)).toEqual([])
    expect(parseCompanyAllowlist('')).toEqual([])
    expect(parseCompanyAllowlist('  ')).toEqual([])
    expect(parseCompanyAllowlist(' , ,, ')).toEqual([])
  })

  it('reads `*` as every company, and only the tokens it is given', () => {
    expect(parseCompanyAllowlist('*')).toBe('all')
    expect(parseCompanyAllowlist(' * ')).toBe('all')
    expect(parseCompanyAllowlist('true')).toEqual(['true'])
    expect(parseCompanyAllowlist('TRUE', ['*', '1', 'true'])).toBe('all')
    expect(parseCompanyAllowlist('*', [])).toEqual(['*'])
  })

  it('lowercases, trims and keeps each company once', () => {
    expect(parseCompanyAllowlist(` ${A.toUpperCase()} ,${B},${A}`)).toEqual([A, B])
  })
})

describe('the registry', () => {
  it('names one variable per key and every key passes isCompanyFeatureKey', () => {
    const variables = COMPANY_FEATURE_KEYS.map((key) => COMPANY_FEATURES[key].env)
    expect(new Set(variables).size).toBe(variables.length)
    for (const key of COMPANY_FEATURE_KEYS) expect(isCompanyFeatureKey(key)).toBe(true)
    expect(isCompanyFeatureKey('arkiv_brian')).toBe(false)
    expect(isCompanyFeatureKey('toString')).toBe(false)
  })
})

describe('companyFeatureOn', () => {
  it('answers from the variable alone while the table is unread', () => {
    const env = { ARKIV_COMPANY_IDS: `${A}, ${B}` }
    expect(companyFeatureOn('arkiv', A, env)).toBe(true)
    expect(companyFeatureOn('arkiv', A.toUpperCase(), env)).toBe(true)
    expect(companyFeatureOn('arkiv', C, env)).toBe(false)
    expect(companyFeatureOn('arkiv', C, { ARKIV_COMPANY_IDS: '*' })).toBe(true)
    expect(companyFeatureOn('arkiv', null, { ARKIV_COMPANY_IDS: '*' })).toBe(false)
    expect(companyFeatureOn('arkiv', A, {})).toBe(false)
  })

  it('adds the companies the table switched on, for that key only', () => {
    setCompanyFeatureRows([
      { company_id: C.toUpperCase(), feature_key: 'arkiv' },
      { company_id: B, feature_key: 'autogiro' },
    ])
    const env = { ARKIV_COMPANY_IDS: A }
    expect(companyFeatureOn('arkiv', A, env)).toBe(true)
    expect(companyFeatureOn('arkiv', C, env)).toBe(true)
    expect(companyFeatureOn('arkiv', C, {})).toBe(true)
    expect(companyFeatureOn('arkiv', B, env)).toBe(false)
    expect(companyFeatureOn('autogiro', B, {})).toBe(true)
    expect(companyFeatureInTable('arkiv', C)).toBe(true)
    expect(companyFeatureInTable('arkiv', A)).toBe(false)
    expect(companyFeatureInTable('arkiv', null)).toBe(false)
  })
})

describe('companyFeatureRollout', () => {
  it('is the variable\'s list when the table names nobody', () => {
    expect(companyFeatureRollout('arkiv_brain', { ARKIV_BRAIN_COMPANY_IDS: `${A},${B}` })).toEqual([A, B])
    expect(companyFeatureRollout('arkiv_brain', {})).toEqual([])
    expect(companyFeatureConfigured('arkiv_brain', {})).toBe(false)
  })

  it('joins the table\'s companies to the list, each once, and stays `all` under `*`', () => {
    setCompanyFeatureRows([
      { company_id: B, feature_key: 'arkiv_brain' },
      { company_id: C, feature_key: 'arkiv_brain' },
    ])
    expect(companyFeatureRollout('arkiv_brain', { ARKIV_BRAIN_COMPANY_IDS: `${A},${B}` })).toEqual([A, B, C])
    expect(companyFeatureRollout('arkiv_brain', {})).toEqual([B, C])
    expect(companyFeatureConfigured('arkiv_brain', {})).toBe(true)
    expect(companyFeatureRollout('arkiv_brain', { ARKIV_BRAIN_COMPANY_IDS: '*' })).toBe('all')
  })

  it('uses the key\'s own "every company" values', () => {
    expect(envCompanyRollout('signing', { SIGNING_ENABLED: 'true' })).toBe('all')
    expect(envCompanyRollout('receipt_hunt', { RECEIPT_HUNT_COMPANY_IDS: '*' })).toEqual(['*'])
  })

  it('opens the mail reader for every company with `*`', () => {
    expect(envCompanyRollout('mail_reader', { MAIL_READER_COMPANY_IDS: '*' })).toBe('all')
    expect(companyFeatureRollout('mail_reader', { MAIL_READER_COMPANY_IDS: '*' })).toBe('all')
    expect(companyFeatureOn('mail_reader', C, { MAIL_READER_COMPANY_IDS: '*' })).toBe(true)
    expect(companyFeatureRollout('mail_reader', {})).toEqual([])
  })
})

describe('the snapshot', () => {
  it('asks the registered loader once it is older than the TTL, and answers from what it has', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'))
    const refresh = vi.fn()
    registerCompanyFeaturesRefresher(refresh)
    setCompanyFeatureRows([{ company_id: A, feature_key: 'arkiv' }])

    expect(companyFeatureOn('arkiv', A, {})).toBe(true)
    expect(refresh).not.toHaveBeenCalled()

    vi.setSystemTime(Date.now() + COMPANY_FEATURES_TTL_MS + 1)
    expect(companyFeaturesStale()).toBe(true)
    expect(companyFeatureOn('arkiv', A, {})).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('asks nobody when no loader is registered (a browser bundle, a script)', () => {
    expect(companyFeaturesStale()).toBe(true)
    expect(companyFeatureOn('arkiv', A, {})).toBe(false)
  })

  it('keeps the rows it has after a failed load and waits a full TTL before asking again', () => {
    const refresh = vi.fn()
    setCompanyFeatureRows([{ company_id: A, feature_key: 'arkiv' }], 0)
    registerCompanyFeaturesRefresher(refresh)
    keepCompanyFeatureRows()

    expect(companyFeatureOn('arkiv', A, {})).toBe(true)
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('one snapshot per process', () => {
  // Production holds several copies of this module (the instrumentation hook
  // loads the table through one, a route reads through another): a row loaded
  // through one copy has to be on in every other.
  it('a second copy of the module sees the rows the first one loaded', async () => {
    setCompanyFeatureRows([{ company_id: A, feature_key: 'signing' }])
    let refreshed = 0
    registerCompanyFeaturesRefresher(() => {
      refreshed += 1
    })

    vi.resetModules()
    const other = await import('../rollout')
    expect(other.companyFeatureInTable('signing', A)).toBe(true)
    expect(other.companyFeatureOn('signing', B, {})).toBe(false)

    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + COMPANY_FEATURES_TTL_MS + 1)
    other.companyFeatureInTable('signing', A)
    expect(refreshed).toBe(1)
  })
})
