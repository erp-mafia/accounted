/**
 * K3 kassaflödesanalys omission (ÅRL 2 kap. 1 § andra stycket: a större
 * företag always includes one; BFNAR 2012:1 kap. 7: voluntary for mindre
 * företag; större företag defined in ÅRL 1 kap. 3 §).
 */
import { describe, it, expect } from 'vitest'
import { sizeMetrics } from '@/tests/fixtures/size-metrics'
import fs from 'node:fs'
import path from 'node:path'
import sv from '@/messages/sv.json'
import {
  cashFlowOmissionIssues,
  cashFlowOmissionRule,
  resolveCashFlowOmission,
} from '../cash-flow-omission'
import { applyCashFlowOmission } from '../model'
import { K3_CASH_FLOW_FAILED_WARNING, K3_CASH_FLOW_TAX_ALLOCATION_WARNING, k3ContentsNotice } from '../build-data'
import {
  emptyAnnualReportProfile,
  type AnnualReportEligibilityResult,
} from '../compliance-types'
import type { ArsredovisningData } from '../types'

const twoYears = sizeMetrics([2, 1_000_000, 2_000_000], [2, 1_000_000, 2_000_000])
const noYears = sizeMetrics(null, null)

describe('cashFlowOmissionRule', () => {
  it('allows omission for a determined smaller, unlisted company', () => {
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: 'smaller',
        metrics: twoYears,
        securitiesTradedOnRegulatedMarket: false,
      }),
    ).toBe('allowed')
  })

  it('forbids omission for a larger company', () => {
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: 'larger',
        metrics: twoYears,
        securitiesTradedOnRegulatedMarket: false,
      }),
    ).toBe('forbidden')
  })

  it('forbids omission for a form that must always have one (bostadsrättsförening), whatever the size', () => {
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: 'smaller',
        metrics: twoYears,
        securitiesTradedOnRegulatedMarket: false,
        formRequirement: 'always',
      }),
    ).toBe('forbidden')
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: 'smaller',
        metrics: twoYears,
        securitiesTradedOnRegulatedMarket: false,
        formRequirement: 'larger',
      }),
    ).toBe('allowed')
  })

  it('forbids omission when securities are traded on a regulated market, whatever the size', () => {
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: 'smaller',
        metrics: twoYears,
        securitiesTradedOnRegulatedMarket: true,
      }),
    ).toBe('forbidden')
  })

  it.each([
    ['unknown size', 'unknown' as const, twoYears, false],
    ['missing jämförelseår', 'smaller' as const, noYears, false],
    ['unanswered listing question', 'smaller' as const, twoYears, null],
  ])('requires confirmation on %s', (_label, size, metrics, listed) => {
    expect(
      cashFlowOmissionRule({
        framework: 'k3',
        sizeClassification: size,
        metrics,
        securitiesTradedOnRegulatedMarket: listed,
      }),
    ).toBe('requires_confirmation')
  })
})

describe('resolveCashFlowOmission', () => {
  it('omits only on request', () => {
    expect(resolveCashFlowOmission({ rule: 'allowed', requested: false, confirmed: false }).omitted).toBe(false)
    expect(resolveCashFlowOmission({ rule: 'allowed', requested: true, confirmed: false }).omitted).toBe(true)
  })

  it('needs the confirmation when the size cannot be determined', () => {
    expect(
      resolveCashFlowOmission({ rule: 'requires_confirmation', requested: true, confirmed: false }).omitted,
    ).toBe(false)
    expect(
      resolveCashFlowOmission({ rule: 'requires_confirmation', requested: true, confirmed: true }).omitted,
    ).toBe(true)
  })

  it('never omits for a larger company, even with a confirmation', () => {
    expect(
      resolveCashFlowOmission({ rule: 'forbidden', requested: true, confirmed: true }).omitted,
    ).toBe(false)
  })
})

describe('cashFlowOmissionIssues', () => {
  it('warns when a larger company asked to omit', () => {
    const issues = cashFlowOmissionIssues(
      resolveCashFlowOmission({ rule: 'forbidden', requested: true, confirmed: false }),
    )
    expect(issues.map((i) => i.code)).toEqual(['AR-K3-CASHFLOW-REQUIRED'])
  })

  it('names the form, not the size, when the form requires the statement', () => {
    const issues = cashFlowOmissionIssues(
      resolveCashFlowOmission({ rule: 'forbidden', requested: true, confirmed: true, requiredByForm: true }),
    )
    expect(issues.map((i) => i.code)).toEqual(['AR-K3-CASHFLOW-REQUIRED'])
    expect(issues[0].message).toContain('bostadsrättsförening')
    expect(issues[0].message).not.toContain('större företag')
  })

  it('names the controls in both views, under their labels', () => {
    const cashFlow = sv.annualReportFlow.balance_sheet.cash_flow
    const step = sv.annualReportFlow.steps.balance_sheet
    const classicPage = fs.readFileSync(
      path.resolve(__dirname, '../../../../app/(dashboard)/bookkeeping/year-end/arsredovisning/classic-page.tsx'),
      'utf8',
    )
    // A choice the law does not allow is withdrawn: in the nine steps in the
    // Kassaflödesanalys section of Balansräkning (CashFlowSection), in the
    // one-page view by the checkbox it shows for a saved choice.
    const [required] = cashFlowOmissionIssues(
      resolveCashFlowOmission({ rule: 'forbidden', requested: true, confirmed: false }),
    )
    expect(required.remediation).toContain(`"${cashFlow.withdraw}" under ${cashFlow.title} i steget ${step}`)
    expect(required.remediation).toContain(`"${sv.annualReportNotes.cashflow_omit}"`)
    expect(classicPage).toContain("{tNotes('cashflow_omit')}")
    // The size is confirmed: in the nine steps by the confirm question, which
    // saves on its own, in the one-page view by its checkbox.
    const [confirmation] = cashFlowOmissionIssues(
      resolveCashFlowOmission({ rule: 'requires_confirmation', requested: true, confirmed: false }),
    )
    expect(confirmation.remediation).toContain(
      `${sv.annualReportFlow.answer.yes} på "${cashFlow.confirm_question}" under ${cashFlow.title} i steget ${step}`,
    )
    expect(confirmation.remediation).toContain(`"${sv.annualReportNotes.cashflow_confirm}"`)
    expect(classicPage).toContain("{tNotes('cashflow_confirm')}")
    // The one-page view saves both with the texts.
    // The button reads its label from the catalogue: the remediation names it
    // by the Swedish label the one-page view shows.
    for (const issue of [required, confirmation]) {
      expect(issue.remediation).toContain(`"${sv.annualReportStudio.classic_save_text}"`)
    }
    expect(classicPage).toContain("{tStudio('classic_save_text')}")
  })

  it('warns when the confirmation is missing', () => {
    const issues = cashFlowOmissionIssues(
      resolveCashFlowOmission({ rule: 'requires_confirmation', requested: true, confirmed: false }),
    )
    expect(issues.map((i) => i.code)).toEqual(['AR-K3-CASHFLOW-CONFIRMATION-MISSING'])
  })

  it('is silent when honoured or not requested', () => {
    expect(
      cashFlowOmissionIssues(resolveCashFlowOmission({ rule: 'allowed', requested: true, confirmed: false })),
    ).toEqual([])
    expect(
      cashFlowOmissionIssues(resolveCashFlowOmission({ rule: 'forbidden', requested: false, confirmed: false })),
    ).toEqual([])
    expect(cashFlowOmissionIssues(undefined)).toEqual([])
  })
})

function makeReport(framework: 'k2' | 'k3', omit: boolean, confirmed = false): ArsredovisningData {
  return {
    accounting_framework: framework,
    company: { entity_type: 'aktiebolag' },
    kassaflodesanalys: { total_cash_flow: 1 },
    warnings: [K3_CASH_FLOW_FAILED_WARNING, k3ContentsNotice(true), 'annan varning'],
    disclosures: {
      omit_kassaflodesanalys: omit,
      kassaflodesanalys_omission_confirmed: confirmed,
    },
  } as unknown as ArsredovisningData
}

function eligibility(size: AnnualReportEligibilityResult['size_classification']): AnnualReportEligibilityResult {
  return {
    k2_eligible: false,
    digital_filing_eligible: false,
    size_classification: size,
    k2_relief_rule: 'eligible',
    issues: [],
    digital_issues: [],
  }
}

const unlistedProfile = {
  ...emptyAnnualReportProfile('co1', 'fp1'),
  securities_traded_on_regulated_market: false,
}

describe('applyCashFlowOmission', () => {
  it('drops the statement and its warnings when the omission is honoured', () => {
    const report = makeReport('k3', true)
    report.warnings.push(K3_CASH_FLOW_TAX_ALLOCATION_WARNING)
    applyCashFlowOmission(report, eligibility('smaller'), twoYears, unlistedProfile)
    expect(report.kassaflodesanalys).toBeUndefined()
    expect(report.kassaflodesanalys_omission).toMatchObject({ rule: 'allowed', omitted: true })
    expect(report.warnings).toEqual([k3ContentsNotice(false), 'annan varning'])
  })

  it('keeps the statement for a larger company that asked to omit it', () => {
    const report = makeReport('k3', true, true)
    applyCashFlowOmission(report, eligibility('larger'), twoYears, unlistedProfile)
    expect(report.kassaflodesanalys).toBeDefined()
    expect(report.kassaflodesanalys_omission).toMatchObject({ rule: 'forbidden', omitted: false })
    expect(report.warnings).toContain(k3ContentsNotice(true))
  })

  it('keeps the statement of a mindre företag that does not choose to leave it out (ÅRL 2 kap. 1 §)', () => {
    const report = makeReport('k3', false, false)
    applyCashFlowOmission(report, eligibility('smaller'), noYears, unlistedProfile)
    expect(report.kassaflodesanalys).toBeDefined()
    expect(report.kassaflodesanalys_omission).toEqual({
      rule: 'requires_confirmation',
      requested: false,
      confirmed: false,
      omitted: false,
    })
    expect(report.warnings).toContain(k3ContentsNotice(true))
  })

  it('leaves it out once a mindre företag whose size is not known has confirmed it is not a större företag', () => {
    const asked = makeReport('k3', true, false)
    applyCashFlowOmission(asked, eligibility('smaller'), noYears, unlistedProfile)
    expect(asked.kassaflodesanalys).toBeDefined()
    expect(asked.kassaflodesanalys_omission).toMatchObject({ rule: 'requires_confirmation', requested: true, omitted: false })
    const confirmed = makeReport('k3', true, true)
    applyCashFlowOmission(confirmed, eligibility('smaller'), noYears, unlistedProfile)
    expect(confirmed.kassaflodesanalys).toBeUndefined()
    expect(confirmed.kassaflodesanalys_omission).toMatchObject({ rule: 'requires_confirmation', requested: true, omitted: true })
  })

  it('leaves K2 untouched', () => {
    const report = makeReport('k2', true)
    applyCashFlowOmission(report, eligibility('smaller'), twoYears, unlistedProfile)
    expect(report.kassaflodesanalys_omission).toBeUndefined()
  })
})
