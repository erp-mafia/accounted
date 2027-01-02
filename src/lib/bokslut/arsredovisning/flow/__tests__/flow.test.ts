import { describe, expect, it } from 'vitest'
import { sizeMetrics } from '@/tests/fixtures/size-metrics'
import {
  emptyAnnualReportProfile,
  type AnnualReportComplianceIssue,
  type AnnualReportProfile,
  type AnnualReportSizeMetrics,
  type AnnualReportVersionSummary,
} from '../../compliance-types'
import { PREVIOUS_YEAR_EQUITY_UNSTATED_CODE, PREVIOUS_YEAR_EQUITY_UNTIED_CODE } from '../../balance-file-equity'
import { DISCLOSURE_REQUIREMENTS, disclosureIssues, type DisclosureEvaluation, type K3FirstYearStatus } from '../../disclosures'
import { evaluateAnnualReportEligibility, type EvaluateAnnualReportEligibilityInput } from '../../eligibility'
import type { K3DeferredTaxState } from '../../k3-deferred-tax'
import { canonicalJson, fingerprintOf } from '../fingerprint'
import {
  approvalConfirmations,
  flowIssueKind,
  flowStepAnswering,
  flowStepForIssue,
  isK3DraftOnly,
  isOutsideSupportCode,
  issuesByFlowStep,
  outsideSupport,
  requiredQuestions,
} from '../issues'
import {
  contentApproved,
  deriveFlowSteps,
  firstOpenFlowStep,
  flowStepContent,
  lockingVersion,
  UNREAD_STEP_FINGERPRINT,
  type FlowFacts,
} from '../state'
import {
  ANNUAL_REPORT_APPROVABLE_STEP_KEYS,
  ANNUAL_REPORT_FLOW_STEP_KEYS,
  FLOW_STEP_SLUGS,
  flowCoversForm,
  flowStepFromOnePageAnchor,
  flowStepFromSlug,
  isApprovableStepKey,
} from '../steps'

function issue(code: string, section: AnnualReportComplianceIssue['section'], severity: AnnualReportComplianceIssue['severity'] = 'warning', message = 'x'): AnnualReportComplianceIssue {
  return { code, section, severity, message }
}

describe('the nine steps', () => {
  it('reads in document order, the first seven approved by a person', () => {
    expect(ANNUAL_REPORT_FLOW_STEP_KEYS).toHaveLength(9)
    expect(ANNUAL_REPORT_APPROVABLE_STEP_KEYS).toEqual(ANNUAL_REPORT_FLOW_STEP_KEYS.slice(0, 7))
    expect(isApprovableStepKey('notes')).toBe(true)
    expect(isApprovableStepKey('signatures')).toBe(false)
    expect(isApprovableStepKey('filing')).toBe(false)
  })

  it('has one Swedish address per step, read back to the same step', () => {
    const slugs = Object.values(FLOW_STEP_SLUGS)
    expect(new Set(slugs).size).toBe(9)
    for (const key of ANNUAL_REPORT_FLOW_STEP_KEYS) expect(flowStepFromSlug(FLOW_STEP_SLUGS[key])).toBe(key)
    expect(flowStepFromSlug('resultatrakning')).toBe('income_statement')
    expect(flowStepFromSlug('nope')).toBeNull()
    expect(flowStepFromSlug(null)).toBeNull()
  })

  it('takes links to the one-page sections to the step that holds them now', () => {
    expect(flowStepFromOnePageAnchor('#ar-step-agm')).toBe('filing')
    expect(flowStepFromOnePageAnchor('ar-step-signatures')).toBe('signatures')
    expect(flowStepFromOnePageAnchor('#elsewhere')).toBeNull()
    expect(flowStepFromOnePageAnchor('#constructor')).toBeNull()
  })

  it('covers the aktiebolag only', () => {
    expect(flowCoversForm('aktiebolag')).toBe(true)
    expect(flowCoversForm('ekonomisk_forening')).toBe(false)
    expect(flowCoversForm('bostadsrattsforening')).toBe(false)
    expect(flowCoversForm('enskild_firma')).toBe(false)
    expect(flowCoversForm('nonsense')).toBe(false)
  })
})

describe('fingerprintOf', () => {
  it('ignores key order and undefined values', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: undefined } })).toBe('{"a":{"d":[1,2]},"b":1}')
    expect(fingerprintOf({ a: 1, b: 2 })).toBe(fingerprintOf({ b: 2, a: 1 }))
  })

  it('changes with any figure or text', () => {
    const base = { rows: [{ label: 'Nettoomsättning', current: 1_250_000, previous: 980_000 }] }
    const changed = { rows: [{ label: 'Nettoomsättning', current: 1_250_001, previous: 980_000 }] }
    expect(fingerprintOf(base)).not.toBe(fingerprintOf(changed))
    expect(fingerprintOf('Verksamheten')).not.toBe(fingerprintOf('Verksamheten.'))
    expect(fingerprintOf(base)).toMatch(/^v1\.[0-9a-f]{16}$/)
  })
})

describe('issues on the nine steps', () => {
  it('counts unanswered questions apart from deviations, and lets approvals settle themselves', () => {
    expect(flowIssueKind({ code: 'AR-K2-PUBLIC-UNKNOWN' })).toBe('question')
    expect(flowIssueKind({ code: 'AR-NOTE-LONG-DEBT-UNCONFIRMED' })).toBe('question')
    expect(flowIssueKind({ code: 'AR-MANAGEMENT-UNCONFIRMED' })).toBe('approval')
    expect(flowIssueKind({ code: 'AR-K2-ASSESSMENT-UNCONFIRMED' })).toBe('approval')
    expect(flowIssueKind({ code: 'AR-BALANCE-MISMATCH' })).toBe('deviation')
  })

  it('places each issue on the step that shows its content', () => {
    expect(flowStepForIssue(issue('AR-K2-PUBLIC-UNKNOWN', 'scope'))).toBe('company')
    expect(flowStepForIssue(issue('AR-BALANCE-MISMATCH', 'statements'))).toBe('balance_sheet')
    expect(flowStepForIssue(issue('AR-RESULT-MISMATCH', 'statements'))).toBe('income_statement')
    expect(flowStepForIssue(issue('AR-DIVIDEND-PRUDENCE-UNCONFIRMED', 'management_report'))).toBe('disposition')
    expect(flowStepForIssue(issue('AR-DIVIDEND-EXCEEDS-EQUITY', 'management_report'))).toBe('disposition')
    expect(flowStepForIssue(issue('AR-MANAGEMENT-DESCRIPTION', 'management_report'))).toBe('directors_report')
    expect(flowStepForIssue(issue('AR-NOTE-SECURITIES-UNCONFIRMED', 'notes'))).toBe('notes')
    expect(flowStepForIssue(issue('AR-SIGNERS-MISSING', 'signatures'))).toBe('signatures')
    expect(flowStepForIssue(issue('AR-K3-DRAFT-ONLY', 'filing'))).toBe('signatures')
    expect(flowStepForIssue(issue('AR-AGM-DATE', 'agm'))).toBe('filing')
  })

  it('places a report-build message by what its text is about', () => {
    const at = (message: string) => flowStepForIssue(issue('AR-SOURCE-WARNING', 'statements', 'warning', message))
    expect(at('Anläggningsnoten för Inventarier: redovisat värde 10 000 kr stämmer inte med balansräkningens bokförda värde 12 000 kr.')).toBe('balance_sheet')
    expect(at('Årsstämmans datum saknas: fastställelseintyget lämnas tomt.')).toBe('filing')
    expect(at('Ställda säkerheter: den manuella texten används i stället för registret.')).toBe('notes')
    expect(at('Något annat om siffrorna.')).toBe('income_statement')
  })

  it("shows the comparison year's movements in equity left to state on Förvaltningsberättelse, where they are stated", () => {
    const unstated = issue(
      PREVIOUS_YEAR_EQUITY_UNSTATED_CODE,
      'statements',
      'warning',
      'Balanserat resultat (2024): −5 000 kr av årets förändring framgår inte av SIE-filen, som bara har årets saldon, och visas som Övriga förändringar.',
    )
    const untied = issue(
      PREVIOUS_YEAR_EQUITY_UNTIED_CODE,
      'statements',
      'warning',
      'Balanserat resultat (2024): de angivna förändringarna summerar till −10 000 kr, men det som SIE-filen inte visar av postens förändring är −5 000 kr. De används inte förrän de summerar till det.',
    )
    for (const found of [unstated, untied]) {
      expect(flowStepForIssue(found)).toBe('directors_report')
      expect(flowIssueKind(found)).toBe('deviation')
      // By its code: the same words as a report-build message land elsewhere.
      expect(flowStepForIssue({ ...found, code: 'AR-SOURCE-WARNING' })).not.toBe('directors_report')
    }
    const directorsReport = issuesByFlowStep([unstated, untied]).directors_report
    expect(directorsReport.deviations).toEqual([unstated, untied])
    // Findings, not answers: neither holds the step nor its approval.
    expect(directorsReport.questions).toEqual([])
    expect(outsideSupport(directorsReport)).toEqual([])
    expect(requiredQuestions(directorsReport)).toEqual([])
  })

  it('lists no info-level issue, and keeps what an approval confirms apart from the questions', () => {
    const byStep = issuesByFlowStep([
      issue('AR-DIGITAL-AUDIT', 'filing', 'info'),
      issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error'),
      issue('AR-K2-PUBLIC-UNKNOWN', 'scope', 'error'),
      issue('AR-BALANCE-MISMATCH', 'statements', 'error'),
    ])
    expect(byStep.company.questions).toHaveLength(1)
    expect(byStep.balance_sheet.deviations).toHaveLength(1)
    expect(byStep.directors_report.questions).toHaveLength(0)
    expect(byStep.directors_report.confirmations.map((open) => open.code)).toEqual(['AR-MANAGEMENT-UNCONFIRMED'])
    expect(byStep.filing.questions).toHaveLength(0)
    expect(byStep.filing.confirmations).toHaveLength(0)
  })

  it('confirms on approval what the one-page buttons confirm, and only what is open', () => {
    const byStep = issuesByFlowStep([
      issue('AR-K2-ASSESSMENT-UNCONFIRMED', 'scope', 'error'),
      issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error'),
      issue('AR-SIGNER-ROSTER-UNCONFIRMED', 'signatures', 'error'),
    ])
    expect(approvalConfirmations(byStep.company)).toEqual({ k2_assessment_confirmed: true })
    expect(approvalConfirmations(byStep.directors_report)).toEqual({ narrative_confirmed: true })
    expect(approvalConfirmations(byStep.signatures)).toEqual({ signer_roster_confirmed: true })
    expect(approvalConfirmations(byStep.notes)).toEqual({})
  })

  it('blocks an approval only on the questions that would block the lock', () => {
    const byStep = issuesByFlowStep([
      issue('AR-K3-CASHFLOW-CONFIRMATION-MISSING', 'statements', 'warning'),
      issue('AR-NOTE-LONG-DEBT-UNCONFIRMED', 'notes', 'error'),
    ])
    expect(byStep.balance_sheet.questions).toHaveLength(1)
    expect(requiredQuestions(byStep.balance_sheet)).toHaveLength(0)
    expect(requiredQuestions(byStep.notes).map((open) => open.code)).toEqual(['AR-NOTE-LONG-DEBT-UNCONFIRMED'])
  })

  it('counts the open K3 disclosure questions as questions that hold Noter and Förvaltningsberättelse', () => {
    for (const code of ['AR-K3-FB-EXTERNAL-FACTORS', 'AR-K3-GOING-CONCERN', 'AR-K3-NOTE-EVENTS-AFTER', 'AR-K3-PRINCIPLES-GRANTS', 'AR-K3-PRINCIPLES-FX', 'AR-K3-EQUITY-UNCLASSIFIED']) {
      expect(flowIssueKind({ code })).toBe('question')
    }
    // Fixed in the asset register, or outside what Accounted supports: deviations still.
    for (const code of ['AR-K3-NOTE-FIXED-ASSETS', 'AR-K3-GOING-CONCERN-UNSUPPORTED', 'AR-K3-FAIR-VALUE-UNSUPPORTED', 'AR-K3-DRAFT-ONLY']) {
      expect(flowIssueKind({ code })).toBe('deviation')
    }
    const byStep = issuesByFlowStep([
      issue('AR-K3-FB-MAJOR-OWNERS', 'management_report', 'error'),
      issue('AR-K3-NOTE-EVENTS-AFTER', 'notes', 'error'),
      issue('AR-K3-PRINCIPLES-FX', 'notes', 'error'),
      issue('AR-K3-NOTE-FIXED-ASSETS', 'notes', 'error'),
    ])
    expect(requiredQuestions(byStep.directors_report).map((open) => open.code)).toEqual(['AR-K3-FB-MAJOR-OWNERS'])
    expect(requiredQuestions(byStep.notes).map((open) => open.code)).toEqual(['AR-K3-NOTE-EVENTS-AFTER', 'AR-K3-PRINCIPLES-FX'])
    expect(byStep.notes.deviations.map((open) => open.code)).toEqual(['AR-K3-NOTE-FIXED-ASSETS'])
  })

  it('answers each K3 question in the step that prints it, and every other question where it is shown', () => {
    expect(flowStepAnswering({ code: 'AR-K3-EQUITY-UNCLASSIFIED' })).toBe('directors_report')
    expect(flowStepAnswering({ code: 'AR-K3-FB-MAJOR-OWNERS' })).toBe('directors_report')
    expect(flowStepAnswering({ code: 'AR-K3-GOING-CONCERN' })).toBe('directors_report')
    expect(flowStepAnswering({ code: 'AR-K3-PRINCIPLES-FX' })).toBe('notes')
    expect(flowStepAnswering({ code: 'AR-K3-NOTE-EVENTS-AFTER' })).toBe('notes')
    expect(flowStepAnswering({ code: 'AR-K3-NOTE-SECURITIES' })).toBe('notes')
    // An answer outside what Accounted supports is no question: it is changed where it was given.
    expect(flowStepAnswering({ code: 'AR-K3-NOTE-DEPARTURES-UNSUPPORTED' })).toBeNull()
    expect(flowStepAnswering({ code: 'AR-K3-NOTE-FIXED-ASSETS' })).toBeNull()
    expect(flowStepAnswering({ code: 'AR-MANAGEMENT-DESCRIPTION' })).toBeNull()
    expect(flowStepAnswering({ code: 'AR-K2-PUBLIC-UNKNOWN' })).toBeNull()
  })

  it('holds the step that shows a year outside what the K3 document covers, and nothing else', () => {
    const byStep = issuesByFlowStep([
      issue('AR-K3-STORRE-UNSUPPORTED', 'scope', 'error'),
      issue('AR-K3-FIRST-YEAR-UNSUPPORTED', 'scope', 'error'),
      issue('AR-K3-CONSOLIDATION-UNSUPPORTED', 'scope', 'error'),
      // Deferred tax the year-end has a way back for: no hold of this kind.
      issue('AR-K3-DEFERRED-TAX-MISMATCH', 'scope', 'error'),
      issue('AR-K3-GOING-CONCERN-UNSUPPORTED', 'management_report', 'error'),
      issue('AR-K3-FAIR-VALUE-UNSUPPORTED', 'notes', 'error'),
      issue('AR-K2-LARGE-GROUP', 'scope', 'error'),
      issue('AR-K3-FIRST-YEAR-UNKNOWN', 'scope', 'error'),
      issue('AR-K3-NOTE-FIXED-ASSETS', 'notes', 'error'),
      issue('AR-BALANCE-MISMATCH', 'statements', 'error'),
    ])
    expect(outsideSupport(byStep.company).map((open) => open.code)).toEqual([
      'AR-K3-STORRE-UNSUPPORTED',
      'AR-K3-FIRST-YEAR-UNSUPPORTED',
      'AR-K3-CONSOLIDATION-UNSUPPORTED',
    ])
    expect(outsideSupport(byStep.directors_report).map((open) => open.code)).toEqual(['AR-K3-GOING-CONCERN-UNSUPPORTED'])
    // Fixed in the asset register, so it does not hold Noter; fair value is outside what the document covers.
    expect(outsideSupport(byStep.notes).map((open) => open.code)).toEqual(['AR-K3-FAIR-VALUE-UNSUPPORTED'])
    expect(outsideSupport(byStep.balance_sheet)).toEqual([])
    // A question is answered on the step: it holds the approval as a question, not as this.
    expect(byStep.company.questions.map((open) => open.code)).toEqual(['AR-K3-FIRST-YEAR-UNKNOWN'])
  })

  it('leaves the granskningsutkast off every step: it is said above them all', () => {
    const issues = [issue('AR-K3-DRAFT-ONLY', 'scope', 'error'), issue('AR-AUDITOR-SIGNER-MISSING', 'signatures', 'warning')]
    expect(isK3DraftOnly(issues)).toBe(true)
    expect(isK3DraftOnly(issues.slice(1))).toBe(false)
    const byStep = issuesByFlowStep(issues)
    for (const step of ANNUAL_REPORT_FLOW_STEP_KEYS) {
      const { questions, deviations, confirmations } = byStep[step]
      expect([...questions, ...deviations, ...confirmations].map((open) => open.code)).not.toContain('AR-K3-DRAFT-ONLY')
    }
    expect(byStep.signatures.deviations.map((open) => open.code)).toEqual(['AR-AUDITOR-SIGNER-MISSING'])
  })
})

/**
 * Outside what Accounted's K3 document covers is what only a
 * redovisningskonsult or revisor can take further: every K3 check says so in
 * those words, and names the code -UNSUPPORTED (isOutsideSupportCode).
 */
const SENT_ELSEWHERE = /redovisningskonsult eller revisor/i

describe('a K3 check that finds the year outside what the K3 document covers', () => {
  it('names each disclosure the K3 document cannot give -UNSUPPORTED, and it holds the step that shows it', () => {
    const unsupported = DISCLOSURE_REQUIREMENTS.flatMap((requirement) =>
      requirement.unsupported ? [{ requirement, unsupported: requirement.unsupported }] : [],
    )
    expect(unsupported.length).toBeGreaterThan(0)
    // Unanswered is a question, never outside support.
    for (const requirement of DISCLOSURE_REQUIREMENTS) expect(isOutsideSupportCode(requirement.code)).toBe(false)
    for (const { requirement, unsupported: { code, message } } of unsupported) {
      expect(message).toMatch(SENT_ELSEWHERE)
      expect(isOutsideSupportCode(code)).toBe(true)
      // As the matrix raises it (disclosureIssues), on the step of its placement.
      const raised = disclosureIssues([
        { code, status: 'unsupported', placement: requirement.placement, title: requirement.title, message } as DisclosureEvaluation,
      ])
      expect(raised).toHaveLength(1)
      const step = flowStepForIssue(raised[0])
      expect(['notes', 'directors_report']).toContain(step)
      expect(outsideSupport(issuesByFlowStep(raised)[step]).map((open) => open.code)).toEqual([code])
    }
  })

  it('names each scope check that sends the year elsewhere -UNSUPPORTED, and it holds Företaget; an open answer is a question', () => {
    const small = [2, 1_000_000, 2_000_000] as const
    // Over every limit of ÅRL 1 kap. 3 § in both years.
    const large = [80, 60_000_000, 120_000_000] as const
    const sizes = [sizeMetrics(small, small), sizeMetrics(large, large), sizeMetrics(large, null), sizeMetrics(null, null)]
    const firstYears: K3FirstYearStatus[] = ['not_first', 'new_company', 'after_k2', 'unknown']
    const inScope: AnnualReportProfile = {
      ...emptyAnnualReportProfile('company-1', 'period-1'),
      is_public_limited_company: false,
      is_in_liquidation: false,
      securities_traded_on_regulated_market: false,
      is_parent_company: false,
      prepares_consolidated_accounts: false,
      has_foreign_branch: false,
      has_crypto_assets: false,
      has_share_based_payments: false,
      has_convertible_debt: false,
      building_revenue_share_pct: 0,
      has_material_deferred_tax: false,
      has_other_temporary_differences: false,
      auditor_report_required: false,
    }
    // Every yes/no answer open, yes and no, and the two choices, alone and in pairs.
    const choices: Array<[keyof AnnualReportProfile, readonly unknown[]]> = [
      ...(Object.keys(inScope) as Array<keyof AnnualReportProfile>)
        .filter((key) => typeof inScope[key] === 'boolean')
        .map((key): [keyof AnnualReportProfile, readonly unknown[]] => [key, [true, false, null]]),
      ['parent_group_size', ['none', 'small', 'large', null]],
      ['previous_year_framework', ['k2', 'k3', 'none', null]],
    ]
    const profiles: AnnualReportProfile[] = [inScope]
    for (let i = 0; i < choices.length; i++) {
      for (let j = i; j < choices.length; j++) {
        for (const a of choices[i][1]) {
          for (const b of choices[j][1]) profiles.push({ ...inScope, [choices[i][0]]: a, [choices[j][0]]: b })
        }
      }
    }
    // The deferred tax as the year-end left it: nothing, a balance it
    // computed nothing for, a posting the computation has moved away from in
    // a closed year, and real property waiting on a tax plan or with one that
    // applies from a later year. Each has a way back in Accounted.
    const noDeferredTax: K3DeferredTaxState = {
      balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs', computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [],
    }
    const deferredTaxStates: K3DeferredTaxState[] = [
      noDeferredTax,
      { ...noDeferredTax, basis: 'none', balanceSheet: { liability: 70_600, asset: 0 } },
      { ...noDeferredTax, basis: 'posted', balanceSheet: { liability: 70_600, asset: 0 }, access: { lockedThrough: null, year: 'closed' } },
      { ...noDeferredTax, withoutTaxPlan: ['Kontorshuset'], laterTaxPlan: ['Lagerhuset'] },
    ]
    type Transition = NonNullable<EvaluateAnnualReportEligibilityInput['k3']>['transition']
    const year = (
      profile: AnnualReportProfile,
      metrics: AnnualReportSizeMetrics,
      firstYear: K3FirstYearStatus,
      deferredTax: K3DeferredTaxState,
      transition: Transition = null,
    ): EvaluateAnnualReportEligibilityInput => ({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
      k3: { firstYear, temporaryDifferenceHints: [], deferredTax, transition },
    })
    // The transition to K3 as the year reads it: none, started, committed on
    // the year, with or without the 35.27 relief, and committed on an earlier
    // year (a return to K3 after K2).
    const transitions: Transition[] = [
      null,
      { this_year: true, earlier: false, year_name: null, committed: false, journal_entry_id: null, voucher_date: null, transition_date: '2026-01-01', deferred_tax_relief: false },
      { this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: 'je-k3', voucher_date: '2026-01-01', transition_date: '2026-01-01', deferred_tax_relief: false },
      { this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: 'je-k3', voucher_date: '2026-01-01', transition_date: '2026-01-01', deferred_tax_relief: true },
      // Booked, its voucher dated another day since: put right in Accounted.
      { this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: 'je-k3', voucher_date: '2026-07-01', transition_date: '2026-01-01', deferred_tax_relief: false },
      { this_year: false, earlier: true, year_name: '2023', committed: true, journal_entry_id: 'je-k3', voucher_date: '2023-01-01', transition_date: '2023-01-01', deferred_tax_relief: false },
    ]
    const inputs = profiles.map((profile) => year(profile, sizes[0], 'not_first', noDeferredTax))
    for (const metrics of sizes) {
      for (const firstYear of firstYears) {
        for (const deferredTax of deferredTaxStates) {
          for (const transition of transitions) inputs.push(year(inScope, metrics, firstYear, deferredTax, transition))
        }
      }
    }

    const raised = new Map<string, AnnualReportComplianceIssue>()
    for (const input of inputs) {
      for (const found of evaluateAnnualReportEligibility(input).issues) {
        if (found.code.startsWith('AR-K3-')) raised.set(found.code, found)
      }
    }
    const elsewhere = [...raised.values()].filter((found) => SENT_ELSEWHERE.test(`${found.message} ${found.remediation ?? ''}`))
    expect(elsewhere.map((found) => found.code)).toEqual(
      expect.arrayContaining(['AR-K3-STORRE-UNSUPPORTED', 'AR-K3-FIRST-YEAR-UNSUPPORTED', 'AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED']),
    )
    // The first K3 year after K2 without its transition is finished in
    // Accounted: a deviation on Företaget, whose action leads to the transition.
    const missing = raised.get('AR-K3-TRANSITION-MISSING')
    expect(missing).toBeDefined()
    expect(flowIssueKind(missing!)).toBe('deviation')
    expect(flowStepForIssue(missing!)).toBe('company')
    for (const found of raised.values()) {
      const sentElsewhere = elsewhere.includes(found)
      expect(isOutsideSupportCode(found.code), found.code).toBe(sentElsewhere)
      if (sentElsewhere) {
        expect(outsideSupport(issuesByFlowStep([found]).company).map((open) => open.code)).toEqual([found.code])
      } else if (found.code.endsWith('-UNKNOWN')) {
        // The size is a question only while Accounted holds no earlier year (company-questions.test.ts).
        expect(flowIssueKind(found, { k3_previous_year: { held: false, recorded_framework: null } }), found.code).toBe('question')
      }
    }
  })
})

describe('deriveFlowSteps', () => {
  const fingerprints = {
    company: 'v1.a',
    income_statement: 'v1.b',
    balance_sheet: 'v1.c',
    tax: 'v1.d',
    disposition: 'v1.e',
    notes: 'v1.f',
    directors_report: 'v1.g',
  }

  function facts(overrides: Partial<FlowFacts> = {}): FlowFacts {
    return {
      approvals: {},
      fingerprints,
      issues: [],
      locked: false,
      signatures: 'open',
      filing: 'open',
      agmRecorded: false,
      ...overrides,
    }
  }

  it('reads a step as approved only while it shows what was approved', () => {
    const states = deriveFlowSteps(facts({ approvals: { company: 'v1.a', income_statement: 'v1.old' } }))
    expect(states[0].status).toBe('approved')
    expect(states[1].status).toBe('changed')
    expect(states[2].status).toBe('open')
    expect(firstOpenFlowStep(states)).toBe('income_statement')
    expect(contentApproved(states)).toBe(false)
  })

  it('keeps an approval while the step could not be read, and compares again once it can', () => {
    const unread = deriveFlowSteps(facts({ approvals: { tax: 'v1.d' }, fingerprints: { ...fingerprints, tax: null } }))
    expect(unread[3]).toMatchObject({ key: 'tax', status: 'approved' })
    const changed = deriveFlowSteps(facts({ approvals: { tax: 'v1.old' } }))
    expect(changed[3].status).toBe('changed')
    expect(deriveFlowSteps(facts({ fingerprints: { ...fingerprints, tax: null } }))[3].status).toBe('open')
    // Approved while unread: approved until the content can be read, then asked again.
    const unreadApproval = { tax: UNREAD_STEP_FINGERPRINT }
    expect(
      deriveFlowSteps(facts({ approvals: unreadApproval, fingerprints: { ...fingerprints, tax: null } }))[3].status,
    ).toBe('approved')
    expect(deriveFlowSteps(facts({ approvals: unreadApproval }))[3].status).toBe('changed')
  })

  it('reads an approved step as changed while the confirmation its approval recorded is open again', () => {
    const states = deriveFlowSteps(
      facts({
        approvals: { ...fingerprints },
        issues: [issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error')],
      }),
    )
    expect(states[6]).toMatchObject({ key: 'directors_report', status: 'changed', questions: 0, required: 0 })
    expect(contentApproved(states)).toBe(false)
    expect(firstOpenFlowStep(states)).toBe('directors_report')
  })

  it('reads an approved step as changed while a required question is open on it, its content unchanged', () => {
    // The K2 relief lapsed with later bookings: two answers are asked on Företaget, which reads the same.
    const states = deriveFlowSteps(
      facts({
        approvals: { ...fingerprints },
        issues: [
          issue('AR-K2-PROPERTY-UNKNOWN', 'scope', 'error'),
          issue('AR-K2-DEFERRED-TAX-UNKNOWN', 'scope', 'error'),
        ],
      }),
    )
    expect(states[0]).toMatchObject({ key: 'company', status: 'changed', required: 2 })
    expect(states.slice(1, 7).every((state) => state.status === 'approved')).toBe(true)
    expect(firstOpenFlowStep(states)).toBe('company')
    expect(contentApproved(states)).toBe(false)
  })

  it('keeps an approved step approved while its questions only warn', () => {
    const states = deriveFlowSteps(
      facts({
        approvals: { ...fingerprints },
        issues: [issue('AR-K3-CASHFLOW-CONFIRMATION-MISSING', 'statements', 'warning')],
      }),
    )
    expect(states[2]).toMatchObject({ key: 'balance_sheet', status: 'approved', questions: 1, required: 0 })
    expect(contentApproved(states)).toBe(true)
  })

  it('reads the content as settled once every step is approved, and opens on Underskrifter', () => {
    const states = deriveFlowSteps(facts({ approvals: { ...fingerprints } }))
    expect(contentApproved(states)).toBe(true)
    expect(firstOpenFlowStep(states)).toBe('signatures')
  })

  it('freezes the content steps while a version is out for signature', () => {
    const states = deriveFlowSteps(facts({ locked: true, signatures: 'waiting' }))
    expect(states.slice(0, 7).every((state) => state.status === 'done')).toBe(true)
    expect(states[7].status).toBe('waiting')
    expect(firstOpenFlowStep(states)).toBe('signatures')
  })

  it('asks for a confirmation opened after the lock while a new version can still be locked', () => {
    // Version 1 is out for signature; a text saved since cleared the förvaltningsberättelse's
    // confirmation, which holds "Lås ny version" until Förvaltningsberättelse records it again.
    const unconfirmed = [issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error')]
    const out = deriveFlowSteps(
      facts({ approvals: { ...fingerprints }, issues: unconfirmed, locked: true, signatures: 'waiting' }),
    )
    expect(out[6]).toMatchObject({ key: 'directors_report', status: 'changed' })
    expect(out.slice(0, 6).every((state) => state.status === 'done')).toBe(true)
    // The page still opens on Underskrifter, where "Lås ny version" links to the step.
    expect(firstOpenFlowStep(out)).toBe('signatures')

    // Signed, the årsstämma not held yet: the same while nothing is filed, and the page
    // still opens on Lämna in, which does not need the confirmation.
    const signed = deriveFlowSteps(
      facts({ approvals: { ...fingerprints }, issues: unconfirmed, locked: true, signatures: 'done' }),
    )
    expect(signed[6].status).toBe('changed')
    expect(firstOpenFlowStep(signed)).toBe('filing')

    // Locked from the one-page view, never approved in the steps: asked for all the same.
    const neverApproved = deriveFlowSteps(facts({ issues: unconfirmed, locked: true, signatures: 'waiting' }))
    expect(neverApproved[6].status).toBe('open')

    // Recorded again: frozen in the version once more.
    const confirmed = deriveFlowSteps(facts({ approvals: { ...fingerprints }, locked: true, signatures: 'waiting' }))
    expect(confirmed[6].status).toBe('done')
  })

  it('asks for a required question that came up after the lock while a new version can still be locked', () => {
    const states = deriveFlowSteps(
      facts({
        approvals: { ...fingerprints },
        issues: [issue('AR-K2-PROPERTY-UNKNOWN', 'scope', 'error'), issue('AR-K2-LISTED-UNKNOWN', 'scope')],
        locked: true,
        signatures: 'waiting',
      }),
    )
    expect(states[0]).toMatchObject({ key: 'company', status: 'changed', required: 1 })
    // A question that only warns does not hold a lock, so it does not open a frozen step.
    const warned = deriveFlowSteps(
      facts({ issues: [issue('AR-K2-LISTED-UNKNOWN', 'scope')], locked: true, signatures: 'waiting' }),
    )
    expect(warned[0].status).toBe('done')
  })

  it('keeps the content steps done once the årsstämma is recorded, though saving it opened the confirmation again', () => {
    // Signed, then the stämma recorded in Lämna in: that save cleared the förvaltningsberättelse's
    // confirmation (#4695). The report is adopted, and filing does not need the confirmation.
    const unconfirmed = [issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error')]
    const signed = { approvals: { ...fingerprints }, issues: unconfirmed, locked: true, signatures: 'done' as const }
    const adopted = deriveFlowSteps(facts({ ...signed, agmRecorded: true }))
    expect(adopted[6]).toMatchObject({ key: 'directors_report', status: 'done' })
    expect(adopted.slice(0, 7).every((state) => state.status === 'done')).toBe(true)
    expect(firstOpenFlowStep(adopted)).toBe('filing')
    // The same version before the stämma still asks for it: a new version can still be locked.
    expect(deriveFlowSteps(facts({ ...signed, agmRecorded: false }))[6].status).toBe('changed')
    // A required question that comes up after the stämma does not reopen a step either.
    const property = [issue('AR-K2-PROPERTY-UNKNOWN', 'scope', 'error')]
    expect(deriveFlowSteps(facts({ ...signed, issues: property, agmRecorded: true }))[0].status).toBe('done')
  })

  it('keeps the steps of a filed or registered version done, whatever the working copy asks', () => {
    const asks = [
      issue('AR-MANAGEMENT-UNCONFIRMED', 'management_report', 'error'),
      issue('AR-K2-PROPERTY-UNKNOWN', 'scope', 'error'),
    ]
    for (const filing of ['waiting', 'done'] as const) {
      const states = deriveFlowSteps(
        facts({ approvals: { ...fingerprints }, issues: asks, locked: true, signatures: 'done', filing }),
      )
      expect(states.slice(0, 7).every((state) => state.status === 'done')).toBe(true)
      expect(firstOpenFlowStep(states)).toBe('filing')
    }
  })

  it('opens on Lämna in when everything is done', () => {
    const states = deriveFlowSteps(facts({ locked: true, signatures: 'done', filing: 'done' }))
    expect(firstOpenFlowStep(states)).toBe('filing')
  })

  it('counts each step\'s questions and deviations', () => {
    const states = deriveFlowSteps(
      facts({
        issues: [
          issue('AR-K2-PUBLIC-UNKNOWN', 'scope', 'error'),
          issue('AR-K2-LISTED-UNKNOWN', 'scope'),
          issue('AR-BALANCE-MISMATCH', 'statements', 'error'),
        ],
      }),
    )
    expect(states[0]).toMatchObject({ key: 'company', questions: 2, required: 1, deviations: 0, blocked: 0 })
    expect(states[2]).toMatchObject({ key: 'balance_sheet', questions: 0, required: 0, deviations: 1, blocked: 0 })
  })

  it('holds Företaget, approved or not, while the year is outside what the K3 document covers', () => {
    const storre = [issue('AR-K3-STORRE-UNSUPPORTED', 'scope', 'error')]
    const open = deriveFlowSteps(facts({ issues: storre }))
    expect(open[0]).toMatchObject({ key: 'company', status: 'open', questions: 0, required: 0, deviations: 1, blocked: 1 })
    expect(firstOpenFlowStep(open)).toBe('company')
    // Approved before the answer that put the year outside: asked again, so nothing hides behind a green step.
    const approved = deriveFlowSteps(facts({ approvals: { ...fingerprints }, issues: storre }))
    expect(approved[0]).toMatchObject({ key: 'company', status: 'changed', blocked: 1 })
    expect(approved.slice(1, 7).every((state) => state.status === 'approved' && state.blocked === 0)).toBe(true)
    expect(contentApproved(approved)).toBe(false)
  })

  it('holds no step of a K2 report: what rules out K2 is a deviation as before', () => {
    const states = deriveFlowSteps(
      facts({
        approvals: { ...fingerprints },
        issues: [issue('AR-K2-LARGE', 'scope', 'error'), issue('AR-K2-PUBLIC', 'scope', 'error'), issue('AR-SCOPE-ENTITY', 'scope', 'error')],
      }),
    )
    expect(states[0]).toMatchObject({ key: 'company', status: 'approved', deviations: 3, blocked: 0 })
    expect(states.every((state) => state.blocked === 0)).toBe(true)
  })
})

describe('lockingVersion', () => {
  function version(version_number: number, status: AnnualReportVersionSummary['status']): AnnualReportVersionSummary {
    return {
      id: `v${version_number}`,
      version_number,
      status,
      framework: 'k2',
      content_hash: 'h',
      taxonomy_version: null,
      entry_point: null,
      finalized_at: null,
      created_at: '2026-12-01T00:00:00Z',
    }
  }

  it('is the newest version out for signature or past it, never a draft or a superseded one', () => {
    expect(lockingVersion([version(1, 'draft')])).toBeNull()
    expect(lockingVersion([version(1, 'superseded'), version(2, 'ready_for_signature'), version(3, 'draft')])?.id).toBe('v2')
    expect(lockingVersion([version(1, 'signed'), version(2, 'filed')])?.id).toBe('v2')
  })
})

describe('flowStepContent: the Skatt step', () => {
  const content = (tax: { ink2s: Record<string, number>; gavaUnderlag?: number }) =>
    flowStepContent('tax', { report: { forvaltningsberattelse: {} } as never, profile: null, tax })

  it('holds the gåva underlag when there is one, and keeps the content an earlier approval was given on when not', () => {
    expect(content({ ink2s: { '7670': 500_000 } })).toEqual({ ink2s: { '7670': 500_000 } })
    expect(content({ ink2s: { '7670': 500_000 }, gavaUnderlag: 10_000 })).toEqual({ ink2s: { '7670': 500_000 }, gava_underlag: 10_000 })
  })
})
