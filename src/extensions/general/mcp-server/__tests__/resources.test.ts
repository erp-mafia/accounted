import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase, createRowsMockSupabase } from '@/tests/helpers'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { dataResources, findResource, parseResourceQuery } from '../resources'

describe('mcp resource registry', () => {
  it('exposes all data resources with required fields', () => {
    expect(dataResources).toHaveLength(13)
    const uris = dataResources.map((r) => r.uri).sort()
    expect(uris).toEqual([
      'Accounted://arkiv/graph',
      'Accounted://arkiv/map',
      'Accounted://arkiv/missing',
      'Accounted://attention',
      'Accounted://booking-templates',
      'Accounted://capabilities',
      'Accounted://chart-of-accounts',
      'Accounted://company/current',
      'Accounted://ledger/context',
      'Accounted://period/active',
      'Accounted://recent-activity',
      'Accounted://reconciliation/summary',
      'Accounted://settings/vat-treatments',
    ])

    for (const r of dataResources) {
      expect(r.name).toBeTruthy()
      expect(r.description.length).toBeGreaterThan(20)
      expect(r.mimeType).toBe('application/json')
      expect(typeof r.read).toBe('function')
    }
  })

  it('matches base URI ignoring query string', () => {
    const r = findResource('Accounted://recent-activity?limit=5')
    expect(r?.uri).toBe('Accounted://recent-activity')
  })

  it('returns null for unknown URI', () => {
    expect(findResource('Accounted://does-not-exist')).toBeNull()
  })

  it('parses query params from URI', () => {
    const q = parseResourceQuery('Accounted://recent-activity?limit=5&offset=10')
    expect(q?.get('limit')).toBe('5')
    expect(q?.get('offset')).toBe('10')
  })

  it('returns undefined when no query', () => {
    expect(parseResourceQuery('Accounted://capabilities')).toBeUndefined()
  })
})

describe('chart-of-accounts resource', () => {
  it('pages past the PostgREST 1000-row cap and reports the full total', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    const makeAccount = (n: number) => ({
      account_number: String(n),
      account_name: `Konto ${n}`,
      account_class: Math.floor(n / 1000),
      account_type: 'asset',
      normal_balance: 'debit',
      is_active: true,
      default_vat_code: null,
    })
    // Page 1: exactly PAGE_SIZE class-1 rows; page 2: 290 class-2 rows.
    enqueue({ data: Array.from({ length: 1000 }, (_, i) => makeAccount(1000 + i)) })
    enqueue({ data: Array.from({ length: 290 }, (_, i) => makeAccount(2000 + i)) })

    const r = findResource('Accounted://chart-of-accounts')!
    const result = (await r.read({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      scopes: [],
    })) as { total: number; classes: Record<string, { accounts: unknown[] }> }

    expect(result.total).toBe(1290)
    expect(result.classes['1'].accounts).toHaveLength(1000)
    expect(result.classes['2'].accounts).toHaveLength(290)
    // Paging invariant: ordered on the unique account_number, two ranges.
    expect(findCalls('chart_of_accounts', 'order')).toEqual([
      ['account_number', { ascending: true }],
      ['account_number', { ascending: true }],
    ])
    expect(findCalls('chart_of_accounts', 'range')).toEqual([
      [0, 999],
      [1000, 1999],
    ])
  })
})

describe('vat-treatments resource', () => {
  it('returns matrix for all customer types without DB access', async () => {
    const r = findResource('Accounted://settings/vat-treatments')!
    const result = (await r.read({
      // Pure-function resource: no DB calls
      supabase: undefined as never,
      companyId: 'irrelevant',
      userId: 'irrelevant',
      scopes: [],
    })) as {
      treatments: string[]
      by_customer_type: Record<string, unknown>
      individual_services_supplied_abroad: { default_rule: { treatment: string; rate: number; momsRuta: string } }
    }

    expect(result.treatments).toContain('standard_25')
    expect(result.treatments).toContain('reverse_charge')
    expect(Object.keys(result.by_customer_type)).toEqual([
      'individual',
      'swedish_business',
      'eu_business',
      'non_eu_business',
    ])
    // ML 6 kap. 58-59 §§: a private customer outside the EU whose card states it.
    expect(result.individual_services_supplied_abroad.default_rule).toMatchObject({
      treatment: 'export',
      rate: 0,
      momsRuta: '40',
    })
  })
})

describe('capabilities resource: payroll:write', () => {
  type CapabilitiesResult = {
    pays_salaries: boolean
    capabilities: Array<{ tool: string; scope: string; state_blocked: boolean; reason: string | null }>
  }

  async function readPayroll(settings: Record<string, unknown> | null, companyRow: unknown = null) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-1', is_closed: false, locked_at: null, opening_balances_set: true, period_end: '2099-12-31' } })
    enqueue({ data: settings })
    enqueue({ data: companyRow })
    const r = findResource('Accounted://capabilities')!
    const result = (await r.read({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      scopes: ['payroll:write'],
    })) as CapabilitiesResult
    const payroll = result.capabilities.find((c) => c.tool === 'gnubok_create_salary_run')!
    return { result, payroll, findCalls }
  }

  // Same rule as the dashboard's payroll section (offersPayroll): on by
  // default for a juridisk person, opt-in via pays_salaries for an enskild firma.
  it.each([
    ['aktiebolag', false, false],
    ['aktiebolag', true, false],
    ['ideell_forening', false, false],
    ['ideell_forening', true, false],
    ['enskild_firma', false, true],
    ['enskild_firma', true, false],
  ] as const)('%s with pays_salaries=%s -> blocked=%s', async (entityType, paysSalaries, blocked) => {
    const { result, payroll, findCalls } = await readPayroll({
      bookkeeping_locked_through: null,
      vat_registered: true,
      pays_salaries: paysSalaries,
      entity_type: entityType,
    })
    expect(payroll.scope).toBe('payroll:write')
    expect(payroll.state_blocked).toBe(blocked)
    expect(payroll.reason === null).toBe(!blocked)
    // The raw flag is still reported as stored.
    expect(result.pays_salaries).toBe(paysSalaries)
    // A resolved settings form needs no second read.
    expect(findCalls('companies', 'select')).toHaveLength(0)
  })

  it('falls back to the canonical companies row when settings carry no form', async () => {
    const { payroll, findCalls } = await readPayroll(
      { bookkeeping_locked_through: null, vat_registered: true, pays_salaries: false, entity_type: null },
      { entity_type: 'aktiebolag' },
    )
    expect(findCalls('companies', 'select')).toHaveLength(1)
    expect(payroll.state_blocked).toBe(false)
  })

  it('leaves an unresolvable form to the flag instead of failing the resource', async () => {
    const off = await readPayroll({ bookkeeping_locked_through: null, vat_registered: true, pays_salaries: false, entity_type: null }, null)
    expect(off.payroll.state_blocked).toBe(true)
    const on = await readPayroll({ bookkeeping_locked_through: null, vat_registered: true, pays_salaries: true, entity_type: null }, null)
    expect(on.payroll.state_blocked).toBe(false)
  })

  it('propagates a failed companies read instead of reporting payroll as blocked', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-1', is_closed: false, locked_at: null, opening_balances_set: true, period_end: '2099-12-31' } })
    enqueue({ data: { bookkeeping_locked_through: null, vat_registered: true, pays_salaries: false, entity_type: null } })
    enqueue({ data: null, error: { message: 'connection reset' } })
    const r = findResource('Accounted://capabilities')!
    await expect(r.read({
      supabase: supabase as never,
      companyId: 'company-1',
      userId: 'user-1',
      scopes: ['payroll:write'],
    })).rejects.toThrow('Failed to load company entity type')
  })
})

describe('capabilities and period/active: a failed read is never a blocker or a lock that is not there', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }
  const ctx = (supabase: unknown) => ({ supabase: supabase as never, companyId: 'company-1', userId: 'user-1', scopes: ['transactions:write' as const] })

  it('capabilities: an unread period is not "no fiscal period covers today"', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: TIMEOUT })
    enqueue({ data: { bookkeeping_locked_through: null, vat_registered: true, pays_salaries: false, entity_type: 'aktiebolag' } })
    await expect(findResource('Accounted://capabilities')!.read(ctx(supabase))).rejects.toThrow(/Failed to read active period/)
  })

  it('capabilities: unread settings do not hide the company lock', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-1', is_closed: false, locked_at: null, opening_balances_set: true, period_end: '2099-12-31' } })
    enqueue({ data: null, error: TIMEOUT })
    await expect(findResource('Accounted://capabilities')!.read(ctx(supabase))).rejects.toThrow(/Failed to read company settings/)
  })

  it('period/active: an unread company lock is not "no company lock"', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: 'period-1', name: '2026', is_closed: false, locked_at: null } })
    enqueue({ data: null, error: TIMEOUT })
    await expect(findResource('Accounted://period/active')!.read(ctx(supabase))).rejects.toThrow(/Failed to read company lock/)
  })
})

describe('capabilities and period/active: today before the first booking of a new year', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-01-02T09:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  type Books = { years?: Array<{ period_start: string; period_end: string }>; role?: string; lockedThrough?: string; connected?: boolean }

  /** Both resources as a connection of user-1 reads them, for a company whose latest year is 2026. */
  async function readBoth({ years = [{ period_start: '2026-01-01', period_end: '2026-12-31' }], role = 'owner', lockedThrough, connected = true }: Books = {}) {
    const { supabase } = createRowsMockSupabase({
      fiscal_periods: years.map((year, i) => ({ id: `fy-${i}`, company_id: 'company-1', is_closed: false, locked_at: null, ...year })),
      companies: [{ id: 'company-1', entity_type: 'aktiebolag' }],
      company_settings: [{ company_id: 'company-1', entity_type: 'aktiebolag', bookkeeping_locked_through: lockedThrough ?? null }],
      company_members: [{ company_id: 'company-1', user_id: 'user-1', role }],
    })
    const read = async () => {
      const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', scopes: ['transactions:write' as const, 'invoices:write' as const] }
      const period = (await findResource('Accounted://period/active')!.read(ctx)) as Record<string, unknown>
      const capabilities = (await findResource('Accounted://capabilities')!.read(ctx)) as Record<string, unknown> & {
        capabilities: Array<{ scope: string; state_blocked: boolean; reason: string | null }>
      }
      const reasonFor = (scope: string) => [...new Set(capabilities.capabilities.filter((c) => c.scope === scope).map((c) => c.reason))]
      return { period, capabilities, transactions: reasonFor('transactions:write'), invoices: reasonFor('invoices:write') }
    }
    return connected ? runWithActor({ type: 'api_key', userId: 'user-1' }, read) : read()
  }

  const OPENED = {
    active_period: null,
    opens_fiscal_year: { start: '2027-01-01', end: '2027-12-31' },
    note: 'No fiscal year is opened for today yet. Nothing has to be created first: the first booking dated in the new year (2027-01-01 to 2027-12-31) opens it.',
  }

  it('says that no year is opened yet and that the first booking opens it, and blocks nothing', async () => {
    const { period, capabilities, transactions, invoices } = await readBoth()

    expect(period).toEqual({
      ...OPENED,
      company_lock: { bookkeeping_locked_through: null, auto_lock_period_days: null },
      can_post_entries: true,
      reason_blocked: null,
    })
    expect(capabilities).toMatchObject({ ...OPENED, summary: { state_blocked: 0 } })
    expect(transactions).toEqual([null])
    expect(invoices).toEqual([null])
  })

  it('still names the company lock that covers today', async () => {
    const { transactions } = await readBoth({ lockedThrough: '2027-01-31' })
    expect(transactions).toEqual(['Company-wide bookkeeping lock is in effect'])
  })

  it.each<[string, Books]>([
    ['the person only reads the books', { role: 'viewer' }],
    ['a whole year is missing before today', { years: [{ period_start: '2025-01-01', period_end: '2025-12-31' }] }],
    ['the short first year may still be extended', { years: [{ period_start: '2026-09-01', period_end: '2026-12-31' }] }],
    ['the company has no year at all', { years: [] }],
    ['nobody is known to be asking', { connected: false }],
  ])('says that no period covers today when no booking opens one: %s', async (_case, books) => {
    const { period, capabilities, transactions, invoices } = await readBoth(books)

    expect(period).toMatchObject({ active_period: null, can_post_entries: false, reason_blocked: 'No fiscal period covers today\'s date' })
    for (const result of [period, capabilities]) {
      expect(result).not.toHaveProperty('opens_fiscal_year')
      expect(result).not.toHaveProperty('note')
    }
    expect(transactions).toEqual(['No fiscal period covers today\'s date: open a period first'])
    expect(invoices).toEqual(['No fiscal period covers today\'s date'])
  })

  it('says nothing of it once the year is there', async () => {
    const { period, capabilities } = await readBoth({
      years: [{ period_start: '2026-01-01', period_end: '2026-12-31' }, { period_start: '2027-01-01', period_end: '2027-12-31' }],
    })
    expect(period).toMatchObject({ active_period: { id: 'fy-1' }, can_post_entries: true, reason_blocked: null })
    expect(period).not.toHaveProperty('note')
    expect(capabilities).not.toHaveProperty('note')
  })
})
