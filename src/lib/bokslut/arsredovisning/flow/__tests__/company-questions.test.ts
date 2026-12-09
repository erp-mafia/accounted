import { describe, expect, it } from 'vitest'
import { emptyAnnualReportProfile, type AnnualReportProfile, type AnnualReportSizeMetrics } from '../../compliance-types'
import { evaluateAnnualReportEligibility } from '../../eligibility'
import {
  companyFactsAnswer,
  companyQuestionCodes,
  companyQuestionOpen,
  companyQuestions,
  noFactApplies,
  type CompanyQuestionsInput,
} from '../company-questions'

const SMALL: AnnualReportSizeMetrics = {
  current: { employees: 1, balance_sheet_total: 400_000, net_revenue: 900_000 },
  previous: { employees: 1, balance_sheet_total: 350_000, net_revenue: 800_000 },
}
// Over two of the three punkt 1.1C limits both years: punkt 1.1B applies.
const OUTSIDE_RELIEF: AnnualReportSizeMetrics = {
  current: { employees: 6, balance_sheet_total: 2_000_000, net_revenue: 4_000_000 },
  previous: { employees: 5, balance_sheet_total: 1_800_000, net_revenue: 3_500_000 },
}

const YEAR_2025 = { periodStart: '2025-01-01', periodEnd: '2025-12-31' }
const YEAR_2026 = { periodStart: '2026-01-01', periodEnd: '2026-12-31' }

function eligibility(framework: 'k2' | 'k3', year: typeof YEAR_2025, metrics: AnnualReportSizeMetrics, profile: AnnualReportProfile) {
  return evaluateAnnualReportEligibility({
    entityType: 'aktiebolag',
    framework,
    ...year,
    profile,
    metrics,
    k3: { firstYear: profile.previous_year_framework === null ? 'unknown' : 'not_first', deferredTaxBooked: [], temporaryDifferenceHints: [] },
  })
}

function questionsFor(framework: 'k2' | 'k3', year: typeof YEAR_2025, metrics: AnnualReportSizeMetrics) {
  const result = eligibility(framework, year, metrics, emptyAnnualReportProfile('c', 'p'))
  const input: CompanyQuestionsInput = { framework, ...year, k2ReliefRule: result.k2_relief_rule }
  return { questions: companyQuestions(input), unanswered: result.issues }
}

describe('companyQuestions', () => {
  it('asks a K2 year before 2026 the four facts the one-page view asks', () => {
    const { questions } = questionsFor('k2', YEAR_2025, SMALL)
    expect(questions).toEqual({
      facts: ['is_public_limited_company', 'is_in_liquidation', 'securities_traded_on_regulated_market', 'is_parent_company'],
      buildingRevenueShare: false,
      k3: false,
    })
  })

  it('adds the four BFNAR 2025:2 exclusions from 2026, and 1.1B only outside the relief rule', () => {
    const small = questionsFor('k2', YEAR_2026, SMALL).questions
    expect(small.facts.slice(4)).toEqual(['has_foreign_branch', 'has_crypto_assets', 'has_share_based_payments', 'has_convertible_debt'])
    expect(small.buildingRevenueShare).toBe(false)

    const larger = questionsFor('k2', YEAR_2026, OUTSIDE_RELIEF).questions
    expect(larger.facts.at(-1)).toBe('has_material_deferred_tax')
    expect(larger.buildingRevenueShare).toBe(true)
  })

  it('asks a K3 year its own two questions and none of the K2 exclusions', () => {
    const { questions } = questionsFor('k3', YEAR_2026, SMALL)
    expect(questions.facts).toHaveLength(4)
    expect(questions.k3).toBe(true)
    expect(questions.buildingRevenueShare).toBe(false)
  })

  it.each([
    ['K2 2025', 'k2', YEAR_2025, SMALL],
    ['K2 2026', 'k2', YEAR_2026, SMALL],
    ['K2 2026 outside the relief rule', 'k2', YEAR_2026, OUTSIDE_RELIEF],
    ['K3 2026', 'k3', YEAR_2026, SMALL],
  ] as const)('answers in place every question %s leaves open on an empty profile', (_name, framework, year, metrics) => {
    const { questions, unanswered } = questionsFor(framework, year, metrics)
    const codes = companyQuestionCodes(questions)
    const open = unanswered.filter((issue) => issue.code.endsWith('-UNKNOWN')).map((issue) => issue.code)
    expect(open.length).toBeGreaterThan(0)
    expect(open.filter((code) => !codes.has(code))).toEqual([])
  })

  it('answers in place the moderföretag questions a K3 year raises', () => {
    const parent = { ...emptyAnnualReportProfile('c', 'p'), is_parent_company: true }
    const result = eligibility('k3', YEAR_2026, SMALL, parent)
    const open = result.issues.filter((issue) => issue.code.endsWith('-UNKNOWN')).map((issue) => issue.code)
    expect(open).toEqual(expect.arrayContaining(['AR-K3-GROUP-SIZE-UNKNOWN', 'AR-K3-CONSOLIDATION-UNKNOWN']))
    const codes = companyQuestionCodes(companyQuestions({ framework: 'k3', ...YEAR_2026, k2ReliefRule: result.k2_relief_rule }))
    expect(open.filter((code) => !codes.has(code))).toEqual([])
    expect(companyQuestionOpen(result.issues, 'parent_group_size')).toBe(true)
    expect(companyQuestionOpen(result.issues, 'prepares_consolidated_accounts')).toBe(true)
    expect(companyQuestionOpen(result.issues, 'is_parent_company')).toBe(false)
    expect(companyQuestionOpen(eligibility('k3', YEAR_2026, SMALL, emptyAnnualReportProfile('c', 'p')).issues, 'is_parent_company')).toBe(true)
  })

  it('leaves the size classification to be listed: it is not an answer', () => {
    const codes = companyQuestionCodes(questionsFor('k2', YEAR_2026, SMALL).questions)
    expect(codes.has('AR-K2-SIZE-UNKNOWN')).toBe(false)
    expect(codes.has('AR-K3-SIZE-UNKNOWN')).toBe(false)
    expect(codes.has('AR-COMPANY-REGISTERED-OFFICE')).toBe(true)
  })
})

describe('the facts answered as one', () => {
  const facts = companyQuestions({ framework: 'k2', ...YEAR_2026, k2ReliefRule: 'eligible' }).facts

  it('reads none, some, or not answered yet', () => {
    const profile = emptyAnnualReportProfile('c', 'p')
    expect(companyFactsAnswer(profile, facts)).toBeNull()
    expect(companyFactsAnswer({ ...profile, ...noFactApplies(facts) }, facts)).toBe('none')
    expect(companyFactsAnswer({ ...profile, ...noFactApplies(facts), is_parent_company: true }, facts)).toBe('some')
    // One answered no and the rest open is not yet a no to all.
    expect(companyFactsAnswer({ ...profile, is_in_liquidation: false }, facts)).toBeNull()
  })

  it('settles every fact question with one no, as the eligibility check reads it', () => {
    const answered = { ...emptyAnnualReportProfile('c', 'p'), ...noFactApplies(facts) }
    const result = eligibility('k2', YEAR_2026, SMALL, answered)
    expect(result.issues.filter((issue) => issue.code.endsWith('-UNKNOWN'))).toEqual([])
    expect(result.k2_eligible).toBe(true)
  })

  it('finds a question still open by the issue it raises', () => {
    const open = [{ code: 'AR-K3-PUBLIC-UNKNOWN' }, { code: 'AR-K2-SIZE-UNKNOWN' }]
    expect(companyQuestionOpen(open, 'is_public_limited_company')).toBe(true)
    expect(companyQuestionOpen(open, 'is_in_liquidation')).toBe(false)
  })
})
