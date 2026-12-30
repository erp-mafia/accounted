import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const listAccountsMock = vi.fn()
const readinessMock = vi.fn()
vi.mock('@/lib/reconciliation/service', () => ({
  listReconciliationAccounts: (...args: unknown[]) => listAccountsMock(...args),
}))
vi.mock('@/lib/core/bookkeeping/year-end-service', () => ({
  validateYearEndReadiness: (...args: unknown[]) => readinessMock(...args),
}))
// The first-K3-year decision the årsredovisning reads (covered in
// arsredovisning/__tests__/k3-first-year.test.ts).
const k3FirstYearMock = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/k3-first-year', () => ({
  loadK3FirstYearTransition: (...args: unknown[]) => k3FirstYearMock(...args),
}))

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  BOKSLUT_CHECKLIST,
  assembleChecklist,
  buildBokslutChecklist,
  checklistItemShown,
  checklistPageSwitchesFor,
  computeAutoStates,
  setChecklistItem,
  type ChecklistRow,
} from '../checklist'
import { k3TransitionIssue } from '@/lib/bokslut/arsredovisning/eligibility'
import { getReport } from '@/lib/reports/catalog'

const COMPANY = 'company-1'
const USER = 'user-1'
const PERIOD = { id: 'fy-2026', name: 'Räkenskapsår 2026', period_start: '2026-01-01', period_end: '2026-12-31' }

function account(overrides: Record<string, unknown>) {
  return {
    account_key: 'manual:2350',
    kind: 'manual',
    account_number: '2350',
    name: 'Banklån',
    currency: 'SEK',
    logo_url: null,
    source: { type: 'manual', synced_at: null, stale: false },
    status: { state: 'open', as_of: '2026-12-31T00:00:00.000Z', unexplained_difference: null, open_counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0 } },
    superseded_by: null,
    signed_off_through: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listAccountsMock.mockReset()
  readinessMock.mockReset()
  k3FirstYearMock.mockReset()
  k3FirstYearMock.mockResolvedValue({ firstYear: 'unknown', transition: null, issue: null })
})

describe('the checklist links', () => {
  it('name reports that exist', () => {
    const slugs = BOKSLUT_CHECKLIST.flatMap((item) => /^\/reports\/([^?#/]+)/.exec(item.href ?? '')?.[1] ?? [])
    expect(slugs).toContain('trial-balance')
    for (const slug of slugs) expect(getReport(slug), slug).toBeDefined()
  })
})

describe('catalogue', () => {
  it('has unique keys that satisfy the table CHECK, in work order', () => {
    const keys = BOKSLUT_CHECKLIST.map((d) => d.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const k of keys) expect(k).toMatch(/^[a-z0-9_]{1,64}$/)
    expect(keys[0]).toBe('bank_signed')
    expect(keys[keys.length - 1]).toBe('annual_accounts_reviewed')
  })
})

describe('computeAutoStates', () => {
  it('judges sign-offs through the balansdag, tie-outs, and readiness counts', () => {
    const accounts = [
      account({ account_key: 'bank:1', kind: 'bank', account_number: '1930', signed_off_through: '2026-12-31' }),
      account({ account_key: 'bank:2', kind: 'bank', account_number: '1931', signed_off_through: '2026-11-30', superseded_by: 'bank:1' }),
      account({ account_key: 'skattekonto', kind: 'skattekonto', account_number: '1630', signed_off_through: null }),
      account({ account_key: 'manual:1510', account_number: '1510', status: { state: 'reconciled', as_of: 'x', unexplained_difference: 0, open_counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0 } } }),
      account({ account_key: 'manual:2350', signed_off_through: '2026-12-31' }),
      account({ account_key: 'manual:2990', account_number: '2990', signed_off_through: '2026-06-30' }),
    ]
    const states = computeAutoStates(accounts as never, { draftCount: 2, unexplainedGaps: 0, trialBalanceBalanced: true }, '2026-12-31')
    expect(Object.fromEntries(states)).toEqual({
      bank_signed: 'done',
      skattekonto_signed: 'open',
      ar_reconciled: 'done',
      ap_reconciled: 'not_applicable',
      balance_accounts_signed: 'open',
      no_drafts: 'open',
      voucher_gaps_explained: 'done',
      trial_balance_balanced: 'done',
    })
  })

  it('marks feeds the company does not have as not applicable and leaves unknown inputs out', () => {
    const states = computeAutoStates([], null, '2026-12-31')
    expect(states.get('bank_signed')).toBe('not_applicable')
    expect(states.get('skattekonto_signed')).toBe('not_applicable')
    expect(states.has('no_drafts')).toBe(false)
    expect(computeAutoStates(null, null, '2026-12-31').size).toBe(0)
  })
})

describe('K3 steps', () => {
  const k3Only = ['depreciation_review', 'component_review', 'deferred_tax']

  it('rules the K3-only steps out of a K2 year and leaves them open in a K3 year', () => {
    const k2 = computeAutoStates(null, null, '2026-12-31', 'k2')
    for (const key of k3Only) expect(k2.get(key), key).toBe('not_applicable')
    expect(k2.has('impairment_indications')).toBe(false)
    const k3 = computeAutoStates(null, null, '2026-12-31', 'k3')
    for (const key of k3Only) expect(k3.has(key), key).toBe(false)

    const list = assembleChecklist(PERIOD, k2, [])
    const byKey = Object.fromEntries(list.items.map((i) => [i.key, i]))
    expect(byKey.deferred_tax).toMatchObject({ auto_state: 'not_applicable', effective_state: 'not_applicable' })
    expect(byKey.impairment_indications).toMatchObject({ auto_state: null, effective_state: 'open' })
  })

  it('reads the year\'s framework when it builds the checklist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: [] })
    // fiscal_period_frameworks: the year's own row.
    enqueue({ data: { fiscal_period_id: 'fy-2026', framework: 'k3', source: 'election' } })
    listAccountsMock.mockResolvedValue([])
    const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026', { readiness: null })
    const byKey = Object.fromEntries(list!.items.map((i) => [i.key, i]))
    expect(byKey.component_review.effective_state).toBe('open')
  })

  // B1: the company column holds the LATEST year's framework. A K2 year
  // still open while the next year is elected K3 keeps its K2 checklist.
  it('keeps the K3 steps out of a K2 year whose next year is K3', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: [] })
    enqueue({ data: { fiscal_period_id: 'fy-2026', framework: 'k2', source: 'company_default' } })
    listAccountsMock.mockResolvedValue([])
    const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026', { readiness: null })
    const byKey = Object.fromEntries(list!.items.map((i) => [i.key, i]))
    expect(byKey.component_review.effective_state).toBe('not_applicable')
    expect(byKey.deferred_tax.effective_state).toBe('not_applicable')
    expect(byKey.k3_transition.effective_state).toBe('not_applicable')
    expect(k3FirstYearMock).not.toHaveBeenCalled()
  })

  // The transition step reads the decision behind the årsredovisning's
  // AR-K3-TRANSITION-MISSING (k3-first-year.ts), not a copy of it.
  it('reads the transition step from the first-K3-year decision in a K3 year', async () => {
    const build = async (decision: unknown) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: PERIOD })
      enqueue({ data: [] })
      enqueue({ data: { fiscal_period_id: 'fy-2026', framework: 'k3', source: 'election' } })
      listAccountsMock.mockResolvedValue([])
      if (decision instanceof Error) k3FirstYearMock.mockRejectedValueOnce(decision)
      else k3FirstYearMock.mockResolvedValueOnce(decision)
      const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026', { readiness: null })
      return list!.items.find((i) => i.key === 'k3_transition')!
    }
    const booked = {
      this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: 'je-1', voucher_date: '2026-01-01', transition_date: '2026-01-01',
      deferred_tax_relief: false, relief_rules: [], changed_principles: '',
    }

    expect(await build({ firstYear: 'after_k2', transition: null, issue: k3TransitionIssue(null) })).toMatchObject({ auto_state: 'open', effective_state: 'open' })
    expect(await build({ firstYear: 'after_k2', transition: booked, issue: k3TransitionIssue(booked) })).toMatchObject({ auto_state: 'done', effective_state: 'done' })
    expect(await build({ firstYear: 'not_first', transition: null, issue: null })).toMatchObject({ auto_state: 'not_applicable' })
    expect(await build({ firstYear: 'new_company', transition: null, issue: null })).toMatchObject({ auto_state: 'not_applicable' })
    // Not decidable, or not read: the owner's to tick.
    expect(await build({ firstYear: 'unknown', transition: null, issue: null })).toMatchObject({ auto_state: null, effective_state: 'open' })
    expect(await build(new Error('down'))).toMatchObject({ auto_state: null, effective_state: 'open' })
    expect(k3FirstYearMock).toHaveBeenCalledWith(expect.anything(), COMPANY, expect.objectContaining({ id: 'fy-2026', period_start: '2026-01-01' }))
  })
})

describe('assembleChecklist', () => {
  it('lets a stored row override the computed state and counts the summary', () => {
    const rows: ChecklistRow[] = [
      { item_key: 'skattekonto_signed', state: 'not_applicable', note: 'Inget skattekonto kopplat', done_by: USER, done_at: '2027-01-05T08:00:00Z', updated_by: USER, updated_at: '2027-01-05T08:00:00Z' },
      { item_key: 'inventory_valued', state: 'done', note: null, done_by: USER, done_at: '2027-01-06T08:00:00Z', updated_by: USER, updated_at: '2027-01-06T08:00:00Z' },
    ]
    const auto = new Map([['skattekonto_signed', 'open' as const], ['no_drafts', 'done' as const]])
    const list = assembleChecklist(PERIOD, auto, rows, { finance_lease: true, contract_revenue: true })
    const byKey = Object.fromEntries(list.items.map((i) => [i.key, i]))
    expect(byKey.skattekonto_signed).toMatchObject({ auto_state: 'open', stored_state: 'not_applicable', effective_state: 'not_applicable', note: 'Inget skattekonto kopplat' })
    expect(byKey.inventory_valued).toMatchObject({ auto_state: null, effective_state: 'done', done_at: '2027-01-06T08:00:00Z' })
    expect(byKey.no_drafts).toMatchObject({ auto_state: 'done', stored_state: null, effective_state: 'done' })
    expect(byKey.accruals_posted.effective_state).toBe('open')
    expect(list.summary).toEqual({ total: BOKSLUT_CHECKLIST.length, done: 2, not_applicable: 1, open: BOKSLUT_CHECKLIST.length - 3 })
  })

  it('leads to the K3 registers in a K3 year while their pages are switched on, and leaves them out while they are off', () => {
    const registers = { finance_leases: '/bookkeeping/year-end/leasing', contracts_in_progress: '/bookkeeping/year-end/pagaende-arbeten' }
    const off = assembleChecklist(PERIOD, new Map(), [], { finance_lease: false, contract_revenue: false })
    expect(off.items.map((i) => i.key)).not.toContain('finance_leases')
    expect(off.items.map((i) => i.key)).not.toContain('contracts_in_progress')
    expect(off.summary.total).toBe(BOKSLUT_CHECKLIST.length - 2)
    // One switch leaves the other page out.
    const leasesOnly = assembleChecklist(PERIOD, new Map(), [], { finance_lease: true, contract_revenue: false })
    expect(leasesOnly.items.map((i) => i.key)).toContain('finance_leases')
    expect(leasesOnly.items.map((i) => i.key)).not.toContain('contracts_in_progress')
    const on = { finance_lease: true, contract_revenue: true }
    const k3 = assembleChecklist(PERIOD, computeAutoStates(null, null, PERIOD.period_end, 'k3'), [], on)
    for (const [key, href] of Object.entries(registers)) {
      expect(k3.items.find((i) => i.key === key)).toMatchObject({ href, effective_state: 'open', auto: false })
      // The page exists.
      expect(existsSync(join(__dirname, '..', '..', '..', 'app', '(dashboard)', ...href.split('/').filter(Boolean), 'page.tsx'))).toBe(true)
    }
    // Left out of the checklist by default (no switches given).
    expect(assembleChecklist(PERIOD, new Map(), []).summary.total).toBe(BOKSLUT_CHECKLIST.length - 2)
    // Every other step is in the checklist whatever the switches say.
    for (const def of BOKSLUT_CHECKLIST.filter((d) => !(d.key in registers))) {
      expect(checklistItemShown(def, { finance_lease: false, contract_revenue: false })).toBe(true)
    }
  })
})

describe('checklistPageSwitchesFor', () => {
  const env = { ...process.env }
  afterEach(() => {
    process.env = { ...env }
  })

  it('gives a K2 year, or one whose framework could not be read, no register page even with the switches on: its checklist is as before them', () => {
    process.env.NEXT_PUBLIC_FINANCE_LEASE_ENABLED = 'true'
    process.env.NEXT_PUBLIC_CONTRACT_REVENUE_ENABLED = 'true'
    for (const framework of ['k2', null] as const) {
      const switches = checklistPageSwitchesFor(framework)
      expect(switches).toEqual({ finance_lease: false, contract_revenue: false })
      const list = assembleChecklist(PERIOD, computeAutoStates(null, null, PERIOD.period_end, framework), [], switches)
      expect(list.items.map((i) => i.key)).not.toContain('finance_leases')
      expect(list.items.map((i) => i.key)).not.toContain('contracts_in_progress')
      expect(list.summary.total).toBe(BOKSLUT_CHECKLIST.length - 2)
    }
    expect(checklistPageSwitchesFor('k3')).toEqual({ finance_lease: true, contract_revenue: true })
  })
})

describe('buildBokslutChecklist', () => {
  it('reads the period and rows, computes readiness when not given, and survives a failed reconciliation read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: [{ item_key: 'inventory_valued', state: 'done', note: null, done_by: USER, done_at: '2027-01-06T08:00:00Z', updated_by: USER, updated_at: '2027-01-06T08:00:00Z' }] })
    listAccountsMock.mockRejectedValue(new Error('down'))
    readinessMock.mockResolvedValue({ draftCount: 0, unexplainedGaps: [{ series: 'A', from: 12, to: 12 }], trialBalanceBalanced: true, blockers: [] })

    const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026')
    expect(list?.period.id).toBe('fy-2026')
    const byKey = Object.fromEntries(list!.items.map((i) => [i.key, i]))
    expect(byKey.inventory_valued.effective_state).toBe('done')
    expect(byKey.voucher_gaps_explained.effective_state).toBe('open')
    expect(byKey.bank_signed).toMatchObject({ auto_state: null, effective_state: 'open' })
    expect(listAccountsMock).toHaveBeenCalledWith(supabase, COMPANY, { today: '2026-12-31', windowFrom: '2026-01-01', windowTo: '2026-12-31' })
    expect(readinessMock).toHaveBeenCalledWith(supabase, COMPANY, USER, 'fy-2026')
  })

  it('links the inventory step to the stock count page only where the stock count is on', async () => {
    const build = async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: PERIOD })
      enqueue({ data: [] })
      listAccountsMock.mockResolvedValue([])
      const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026', { readiness: null })
      return list!.items.find((i) => i.key === 'inventory_valued')!
    }
    vi.stubEnv('BOLAGET_COMPANY_IDS', '')
    expect((await build()).href).toBeUndefined()
    vi.stubEnv('BOLAGET_COMPANY_IDS', COMPANY)
    expect((await build()).href).toBe('/bookkeeping/year-end/inventering')
    vi.unstubAllEnvs()
  })

  it('leaves the drafts and the gaps undone when their checks could not be made: the zero they answer is not a count', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: [] })
    listAccountsMock.mockResolvedValue([])
    readinessMock.mockResolvedValue({
      draftCount: 0,
      unexplainedGaps: [],
      trialBalanceBalanced: true,
      blockers: [
        { code: 'DRAFT_CHECK_FAILED', message: 'utkast' },
        { code: 'VOUCHER_GAP_CHECK_FAILED', message: 'luckor' },
      ],
    })
    const list = await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026')
    const stateOf = (key: string) => list?.items.find((i) => i.key === key)
    expect(stateOf('no_drafts')).toMatchObject({ auto_state: null, effective_state: 'open' })
    expect(stateOf('voucher_gaps_explained')).toMatchObject({ auto_state: null, effective_state: 'open' })
    expect(stateOf('trial_balance_balanced')).toMatchObject({ effective_state: 'done' })
  })

  it('skips the readiness computation when told to, and returns null for a foreign period', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: PERIOD })
    enqueue({ data: [] })
    listAccountsMock.mockResolvedValue([])
    await buildBokslutChecklist(supabase as never, COMPANY, USER, 'fy-2026', { readiness: null })
    expect(readinessMock).not.toHaveBeenCalled()

    enqueue({ data: null })
    expect(await buildBokslutChecklist(supabase as never, COMPANY, USER, 'nope')).toBeNull()
  })
})

describe('setChecklistItem', () => {
  it('upserts as the acting user with the done stamp, and refuses unknown items or bad states', async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { item_key: 'inventory_valued', state: 'done', note: 'Inventerat 2026-12-30', done_by: USER, done_at: 'x', updated_by: USER, updated_at: 'x' } })
    const row = await setChecklistItem(supabase as never, COMPANY, USER, 'fy-2026', { item_key: 'inventory_valued', state: 'done', note: ' Inventerat 2026-12-30 ' })
    expect(row.state).toBe('done')
    const [payload, opts] = findCall('bokslut_checklist_items', 'upsert') as [Record<string, unknown>, { onConflict: string }]
    expect(payload).toMatchObject({ company_id: COMPANY, fiscal_period_id: 'fy-2026', item_key: 'inventory_valued', state: 'done', note: 'Inventerat 2026-12-30', done_by: USER, updated_by: USER })
    expect(payload.done_at).toBeTruthy()
    expect(opts.onConflict).toBe('company_id,fiscal_period_id,item_key')

    enqueue({ data: { item_key: 'inventory_valued', state: 'open', note: null, done_by: null, done_at: null, updated_by: USER, updated_at: 'x' } })
    await setChecklistItem(supabase as never, COMPANY, USER, 'fy-2026', { item_key: 'inventory_valued', state: 'open' })
    const upserts = findCalls('bokslut_checklist_items', 'upsert')
    const [reopened] = upserts[upserts.length - 1] as [Record<string, unknown>]
    expect(reopened).toMatchObject({ done_by: null, done_at: null })

    await expect(setChecklistItem(supabase as never, COMPANY, USER, 'fy-2026', { item_key: 'nope', state: 'done' })).rejects.toMatchObject({ code: 'UNKNOWN_ITEM' })
    await expect(setChecklistItem(supabase as never, COMPANY, USER, 'fy-2026', { item_key: 'no_drafts', state: 'maybe' as never })).rejects.toMatchObject({ code: 'INVALID_STATE' })
  })
})
