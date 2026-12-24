import { describe, expect, it } from 'vitest'
import {
  emptyAnnualReportProfile,
  type AnnualReportComplianceIssue,
  type AnnualReportProfile,
  type AnnualReportSizeMetrics,
} from '../../compliance-types'
import type { K3FirstYearStatus } from '../../disclosures'
import { evaluateAnnualReportEligibility, type PreviousYearGap } from '../../eligibility'
import {
  companyFactsAnswer,
  companyQuestionCodes,
  companyQuestionOpen,
  companyQuestions,
  firstYearAnswersSize,
  noFactApplies,
  sieImportSettlesSize,
  type CompanyQuestionsInput,
} from '../company-questions'
import { issuesByFlowStep, outsideSupport, requiredQuestions, type FlowIssueReport } from '../issues'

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
    k3: {
      firstYear: profile.previous_year_framework === null ? 'unknown' : 'not_first',
      temporaryDifferenceHints: [],
      deferredTax: { balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs' as const, computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [] },
    },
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

  it("does not answer a K2 year's size classification", () => {
    const codes = companyQuestionCodes(questionsFor('k2', YEAR_2026, SMALL).questions)
    expect(codes.has('AR-K2-SIZE-UNKNOWN')).toBe(false)
    expect(codes.has('AR-K3-SIZE-UNKNOWN')).toBe(false)
    expect(codes.has('AR-COMPANY-REGISTERED-OFFICE')).toBe(true)
  })
})

describe("the size of a K3 year without the previous year's figures", () => {
  // What the report says Accounted holds (k3-first-year.ts, k3PreviousYear).
  const noEarlierYear: FlowIssueReport = { k3_previous_year: { held: false, recorded_framework: null } }
  const earlierYear: FlowIssueReport = { k3_previous_year: { held: true, recorded_framework: null } }
  const answeredHere = companyQuestionCodes(companyQuestions({ framework: 'k3', ...YEAR_2026, k2ReliefRule: 'unknown' }))
  /** What the step lists with Svara: its questions not answered in place (CompanyStep). */
  const listed = (questions: readonly AnnualReportComplianceIssue[]) =>
    questions.filter((issue) => !answeredHere.has(issue.code)).map((issue) => issue.code)
  const codes = (issues: readonly AnnualReportComplianceIssue[]) => issues.map((issue) => issue.code)
  const NO_PREVIOUS: AnnualReportSizeMetrics = { current: SMALL.current, previous: null }
  const ZERO = { employees: 0, balance_sheet_total: 0, net_revenue: 0 }

  function sizeIssues(firstYear: K3FirstYearStatus, metrics: AnnualReportSizeMetrics, previousYearGap?: PreviousYearGap) {
    return evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      ...YEAR_2026,
      profile: emptyAnnualReportProfile('c', 'p'),
      metrics,
      k3: { firstYear, temporaryDifferenceHints: [], previousYearGap, deferredTax: { balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs' as const, computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [] } },
    }).issues.filter((issue) => issue.code === 'AR-K3-SIZE-UNKNOWN' || issue.code === 'AR-K3-FIRST-YEAR-UNKNOWN')
  }

  it('is answered in place by the first-year question while Accounted holds no earlier year', () => {
    const open = sizeIssues('unknown', NO_PREVIOUS)
    expect(codes(open)).toEqual(['AR-K3-SIZE-UNKNOWN', 'AR-K3-FIRST-YEAR-UNKNOWN'])
    const step = issuesByFlowStep(open, noEarlierYear).company
    expect(codes(step.questions)).toEqual(['AR-K3-SIZE-UNKNOWN', 'AR-K3-FIRST-YEAR-UNKNOWN'])
    expect(step.deviations).toEqual([])
    expect(listed(step.questions)).toEqual([])
    expect(companyQuestionOpen(step.questions, 'previous_year_framework')).toBe(true)
    expect(firstYearAnswersSize(step.questions)).toBe(true)
    // "Ingen, första året" settles both (k3FirstYearStatus: new_company).
    expect(sizeIssues('new_company', NO_PREVIOUS)).toEqual([])
    // An earlier K3 report leaves the previous year to be brought in: the question still has it, and says so.
    const afterK3 = issuesByFlowStep(sizeIssues('not_first', NO_PREVIOUS), noEarlierYear).company
    expect(codes(afterK3.questions)).toEqual(['AR-K3-SIZE-UNKNOWN'])
    expect(listed(afterK3.questions)).toEqual([])
    expect(firstYearAnswersSize(afterK3.questions)).toBe(true)
  })

  it.each(['empty', 'opening_balances', 'unreadable'] as const)(
    'is a deviation with what to do once Accounted holds the previous year (%s): no answer reaches it',
    (gap) => {
      const step = issuesByFlowStep(sizeIssues('not_first', { current: SMALL.current, previous: ZERO }, gap), earlierYear).company
      expect(step.questions).toEqual([])
      expect(codes(step.deviations)).toEqual(['AR-K3-SIZE-UNKNOWN'])
      expect(step.deviations[0].remediation).toBeTruthy()
      expect(step.deviations[0].remediation).not.toMatch(/Omfattning och regelverk|första räkenskapsår/)
      expect(firstYearAnswersSize(step.questions)).toBe(false)
      // Shown, and the lock refuses it, but it does not hold step 1: that is for a year outside support.
      expect(requiredQuestions(step)).toEqual([])
      expect(outsideSupport(step)).toEqual([])
    },
  )

  it('offers the SIE import where the previous year lacks verifikat, and no action for figures that could not be read', () => {
    expect(sieImportSettlesSize({ figures_gap: 'empty' })).toBe(true)
    expect(sieImportSettlesSize({ figures_gap: 'opening_balances' })).toBe(true)
    // A page load reads them again: the line says so, and nothing else brings them.
    expect(sieImportSettlesSize({ figures_gap: 'unreadable' })).toBe(false)
    const unreadable = sizeIssues('not_first', { current: SMALL.current, previous: ZERO }, 'unreadable')[0]
    expect(unreadable.remediation).toMatch(/^Ladda om sidan .*Kontakta supporten om felet kvarstår\.$/)
    // A year Accounted holds with figures of its own, or not at all, or a report built before the gap was recorded.
    expect(sieImportSettlesSize({ figures_gap: null })).toBe(false)
    expect(sieImportSettlesSize({})).toBe(false)
    expect(sieImportSettlesSize(undefined)).toBe(false)
  })

  it('is a deviation for a comparative figure missing from a year Accounted holds, and when that is not known', () => {
    const large = { employees: 60, balance_sheet_total: 45_000_000, net_revenue: 10_000_000 }
    const missingFigure = sizeIssues('not_first', { current: large, previous: { ...large, employees: null } })
    expect(codes(issuesByFlowStep(missingFigure, earlierYear).company.deviations)).toEqual(['AR-K3-SIZE-UNKNOWN'])
    // Not knowing whether Accounted holds the year reads as holding it: shown, never behind an answer.
    expect(codes(issuesByFlowStep(missingFigure).company.deviations)).toEqual(['AR-K3-SIZE-UNKNOWN'])
    expect(codes(issuesByFlowStep(sizeIssues('unknown', NO_PREVIOUS)).company.deviations)).toEqual(['AR-K3-SIZE-UNKNOWN'])
  })
})

describe('the moderföretag questions of a K3 year', () => {
  it("answers the group's size in place, a stored size of 'none' too, and lists it nowhere else", () => {
    const answeredHere = companyQuestionCodes(companyQuestions({ framework: 'k3', ...YEAR_2026, k2ReliefRule: 'unknown' }))
    for (const parent_group_size of [null, 'none'] as const) {
      const parent = { ...emptyAnnualReportProfile('c', 'p'), is_parent_company: true, parent_group_size, prepares_consolidated_accounts: false }
      const step = issuesByFlowStep(eligibility('k3', YEAR_2026, SMALL, parent).issues).company
      expect(step.questions.map((issue) => issue.code), String(parent_group_size)).toContain('AR-K3-GROUP-SIZE-UNKNOWN')
      expect(step.questions.filter((issue) => !answeredHere.has(issue.code)).map((issue) => issue.code)).not.toContain(
        'AR-K3-GROUP-SIZE-UNKNOWN',
      )
      expect(companyQuestionOpen(step.questions, 'parent_group_size')).toBe(true)
    }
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
