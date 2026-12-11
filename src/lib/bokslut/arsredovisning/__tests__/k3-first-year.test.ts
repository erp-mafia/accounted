/**
 * The first-K3-year decision the bokslut reads before the close
 * (loadK3FirstYearTransition): the inputs the årsredovisning reads, judged
 * by k3FirstYearStatus, k3TransitionIssue and k3TransitionLeaseIssue
 * (covered on their own in model-k3.test.ts and eligibility.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const previousMock = vi.fn()
vi.mock('@/lib/core/bookkeeping/period-service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolvePreviousFiscalPeriod: (...args: unknown[]) => previousMock(...args),
}))
const previousFrameworkMock = vi.fn()
vi.mock('@/lib/company/accounting-framework', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  previousYearFrameworkOf: (...args: unknown[]) => previousFrameworkMock(...args),
}))
const profileMock = vi.fn()
vi.mock('@/lib/bokslut/arsredovisning/profile-service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAnnualReportProfile: (...args: unknown[]) => profileMock(...args),
}))
const transitionMock = vi.fn()
vi.mock('@/lib/bokslut/k3-transition/transition-service', () => ({
  loadK3TransitionForYear: (...args: unknown[]) => transitionMock(...args),
}))

// The register's leases the opening balance misses (covered in leasing/__tests__/register.test.ts).
const missingLeasesMock = vi.fn()
vi.mock('@/lib/bokslut/leasing/register', () => ({
  financeLeasesMissingAtTransition: (...args: unknown[]) => missingLeasesMock(...args),
}))

import { k3TransitionLeaseIssue } from '../eligibility'
import { loadK3FirstYearTransition } from '../k3-first-year'
import { emptyAnnualReportProfile, type AnnualReportProfile } from '../compliance-types'

const supabase = {} as never
const COMPANY = 'company-1'
const PERIOD = { id: 'fy-2026', period_start: '2026-01-01' }
const PREVIOUS = { id: 'fy-2025', period_end: '2025-12-31' }

const recorded = (framework: 'k2' | 'k3') => ({ fiscal_period_id: PREVIOUS.id, framework, source: 'election', reliable: true })
const unrecorded = { fiscal_period_id: null, framework: null, source: null, reliable: false }
const profile = (answer: AnnualReportProfile['previous_year_framework']) => ({
  ...emptyAnnualReportProfile(COMPANY, PERIOD.id),
  previous_year_framework: answer,
})
const booked = {
  this_year: true,
  earlier: false,
  year_name: null,
  committed: true,
  journal_entry_id: 'je-1',
  deferred_tax_relief: false,
  relief_rules: [],
  changed_principles: 'Komponentavskrivning.',
}

beforeEach(() => {
  vi.clearAllMocks()
  previousMock.mockResolvedValue(PREVIOUS)
  previousFrameworkMock.mockResolvedValue(recorded('k2'))
  profileMock.mockResolvedValue(profile(null))
  transitionMock.mockResolvedValue(null)
  missingLeasesMock.mockResolvedValue([])
})

describe('loadK3FirstYearTransition', () => {
  it('reads a first K3 year after K2 from the previous year and judges its transition', async () => {
    const result = await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)

    expect(result.firstYear).toBe('after_k2')
    expect(result.transition).toBeNull()
    expect(result.issue?.code).toBe('AR-K3-TRANSITION-MISSING')
    expect(previousMock).toHaveBeenCalledWith(supabase, COMPANY, PERIOD, 'id, period_end')
    expect(previousFrameworkMock).toHaveBeenCalledWith(supabase, COMPANY, PREVIOUS.id)
    expect(profileMock).toHaveBeenCalledWith(supabase, COMPANY, PERIOD.id)
    expect(transitionMock).toHaveBeenCalledWith(supabase, COMPANY, PERIOD)
  })

  it('has no issue once the transition is booked for the year', async () => {
    transitionMock.mockResolvedValueOnce(booked)

    expect(await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)).toEqual({
      firstYear: 'after_k2',
      transition: booked,
      issue: null,
      leaseIssue: null,
    })
  })

  it('judges the finansiella leasingavtal the opening balance misses, per the first day of the year (K3 35.7, 35.9 a)', async () => {
    transitionMock.mockResolvedValueOnce(booked)
    missingLeasesMock.mockResolvedValueOnce(['Grävmaskin'])

    const result = await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)

    expect(result.issue).toBeNull()
    expect(result.leaseIssue?.code).toBe('AR-K3-TRANSITION-LEASES-UNSUPPORTED')
    expect(result.leaseIssue).toEqual(k3TransitionLeaseIssue(['Grävmaskin']))
    expect(missingLeasesMock).toHaveBeenCalledWith(supabase, COMPANY, PERIOD.period_start)
  })

  it('reads no transition for a later K3 year or a new company', async () => {
    previousFrameworkMock.mockResolvedValueOnce(recorded('k3'))
    expect(await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)).toEqual({ firstYear: 'not_first', transition: null, issue: null, leaseIssue: null })

    previousMock.mockResolvedValueOnce(null)
    previousFrameworkMock.mockResolvedValueOnce(unrecorded)
    profileMock.mockResolvedValueOnce(profile('none'))
    expect(await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)).toEqual({ firstYear: 'new_company', transition: null, issue: null, leaseIssue: null })
    expect(previousFrameworkMock).toHaveBeenLastCalledWith(supabase, COMPANY, null)

    expect(transitionMock).not.toHaveBeenCalled()
    expect(missingLeasesMock).not.toHaveBeenCalled()
  })

  it('lets the owner\'s answer decide when no record does, and leaves an open question unknown', async () => {
    previousMock.mockResolvedValueOnce(null)
    previousFrameworkMock.mockResolvedValueOnce(unrecorded)
    profileMock.mockResolvedValueOnce(profile('k2'))
    expect((await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)).firstYear).toBe('after_k2')

    previousFrameworkMock.mockResolvedValueOnce({ ...recorded('k2'), source: 'company_default', reliable: false })
    expect(await loadK3FirstYearTransition(supabase, COMPANY, PERIOD)).toEqual({ firstYear: 'unknown', transition: null, issue: null, leaseIssue: null })
  })
})
