import { afterEach, describe, expect, it, vi } from 'vitest'
import { sizeMetrics } from '@/tests/fixtures/size-metrics'
import { CONNECTED_FILING_PUBLIC_RELEASED, getAnnualReportCapabilities } from '../../capabilities'
import { emptyAnnualReportProfile, type AnnualReportComplianceIssue } from '../../compliance-types'
import { evaluateAnnualReportEligibility } from '../../eligibility'
import {
  bolagsverketProgress,
  digitalFilingOffered,
  digitalFrameworkIssue,
  filingHubProgress,
  fiscalYearLabelOf,
  ink2DeadlineForYear,
  type BolagsverketSubmissionLike,
  type DeadlineRowLike,
} from '../filing'

function deadline(overrides: Partial<DeadlineRowLike>): DeadlineRowLike {
  return {
    id: 'd1',
    due_date: '2027-08-02',
    is_completed: false,
    completed_at: null,
    tax_deadline_type: 'inkomstdeklaration_ab',
    tax_period: '2026',
    ...overrides,
  }
}

function submission(overrides: Partial<BolagsverketSubmissionLike>): BolagsverketSubmissionLike {
  return {
    id: 's1',
    status: 'uploaded',
    handling_typ: 'arsredovisning_komplett',
    annual_report_version_id: 'v2',
    undertecknare_namn: 'Anna Andersson',
    bolagsverket_url: 'https://example.test/sign',
    uploaded_at: '2027-05-20T10:00:00Z',
    registered_at: null,
    created_at: '2027-05-20T09:59:00Z',
    ...overrides,
  }
}

describe('fiscalYearLabelOf', () => {
  it('labels a calendar year by its year and a broken year by both', () => {
    expect(fiscalYearLabelOf('2026-12-31')).toBe('2026')
    expect(fiscalYearLabelOf('2026-06-30')).toBe('2025/2026')
    expect(fiscalYearLabelOf('31 dec')).toBeNull()
  })
})

describe('ink2DeadlineForYear', () => {
  it('finds the INK2 deadline the calendar labels with the year the period ends in', () => {
    const rows = [
      deadline({ id: 'moms', tax_deadline_type: 'moms_yearly', tax_period: '2026' }),
      deadline({ id: 'previous', tax_period: '2025' }),
      deadline({ id: 'this' }),
    ]
    expect(ink2DeadlineForYear(rows, '2026-12-31')?.id).toBe('this')
  })

  it('reads a broken year by both calendar years, as the generator labels it', () => {
    const rows = [deadline({ id: 'broken', tax_period: '2025/2026', due_date: '2027-01-15' })]
    expect(ink2DeadlineForYear(rows, '2026-06-30')?.id).toBe('broken')
    expect(ink2DeadlineForYear(rows, '2026-12-31')).toBeNull()
  })

  it('answers null for a year without a deadline and for a date it cannot read', () => {
    expect(ink2DeadlineForYear([deadline({ tax_period: '2024' })], '2026-12-31')).toBeNull()
    expect(ink2DeadlineForYear([deadline({})], 'not a date')).toBeNull()
  })
})

describe('bolagsverketProgress', () => {
  const signed = { id: 'v2', status: 'signed' as const }

  it('has nothing sent before the first submission', () => {
    expect(bolagsverketProgress(signed, [])).toEqual({ reached: 0, submission: null, attention: null })
    expect(bolagsverketProgress(null, [submission({})]).reached).toBe(0)
  })

  it('waits for the fastställelseintyg once uploaded, reading the newest submission of the version', () => {
    const older = submission({ id: 'old', status: 'error', created_at: '2027-05-19T08:00:00Z' })
    const newer = submission({ id: 'new' })
    const other = submission({ id: 'other', annual_report_version_id: 'v1', status: 'registrerad', created_at: '2027-05-21T08:00:00Z' })
    const progress = bolagsverketProgress({ id: 'v2', status: 'filed' }, [older, other, newer])
    expect(progress.reached).toBe(1)
    expect(progress.submission?.id).toBe('new')
    expect(progress.attention).toBeNull()
  })

  it('takes a filed version as sent when no submission could be read', () => {
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, []).reached).toBe(1)
  })

  it('is under review once received, and says so when Bolagsverket asks for something', () => {
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, [submission({ status: 'inkommen' })]).reached).toBe(3)
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, [submission({ status: 'forelagd' })])).toMatchObject({
      reached: 3,
      attention: 'forelagd',
    })
  })

  it('is done once registered, by the version or by the submission', () => {
    expect(bolagsverketProgress({ id: 'v2', status: 'registered' }, []).reached).toBe(4)
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, [submission({ status: 'registrerad' })]).reached).toBe(4)
  })

  it('leaves out a revisionsberättelse sent on its own', () => {
    const report = submission({ id: 'report', status: 'inkommen' })
    const auditor = submission({ id: 'auditor', handling_typ: 'revisionsberattelse', status: 'uploaded', created_at: '2027-05-25T08:00:00Z' })
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, [report, auditor]).submission?.id).toBe('report')
  })

  it('flags a failed, closed or unknown sending', () => {
    expect(bolagsverketProgress(signed, [submission({ status: 'error' })])).toMatchObject({ reached: 0, attention: 'error' })
    expect(bolagsverketProgress(signed, [submission({ status: 'avslutad' })])).toMatchObject({ reached: 0, attention: 'avslutad' })
    expect(bolagsverketProgress(signed, [submission({ status: 'unknown' })])).toMatchObject({ reached: 0, attention: 'unknown' })
    expect(bolagsverketProgress({ id: 'v2', status: 'filed' }, [submission({ status: 'unknown' })])).toMatchObject({
      reached: 1,
      attention: 'unknown',
    })
  })

  it('reads a closed case or a failed sending before the filed status the version keeps', () => {
    const filed = { id: 'v2', status: 'filed' as const }
    expect(bolagsverketProgress(filed, [submission({ status: 'avslutad' })])).toMatchObject({ reached: 0, attention: 'avslutad' })
    expect(bolagsverketProgress(filed, [submission({ status: 'error' })])).toMatchObject({ reached: 0, attention: 'error' })
  })

  it("flags a version Bolagsverket's kontroll stopped with errors, but not one with warnings only", () => {
    const stopped = submission({
      status: 'kontrollerad',
      uploaded_at: null,
      kontrollera_utfall: [{ typ: 'warn' }, { typ: 'ERROR' }],
    })
    expect(bolagsverketProgress(signed, [stopped])).toMatchObject({ reached: 0, attention: 'kontrollera_stopped' })
    const warned = submission({ status: 'kontrollerad', uploaded_at: null, kontrollera_utfall: [{ typ: 'warn' }] })
    expect(bolagsverketProgress(signed, [warned])).toMatchObject({ reached: 0, attention: null })
    expect(bolagsverketProgress(signed, [submission({ status: 'kontrollerad', uploaded_at: null })]).attention).toBeNull()
    // A new version starts clean: the stop belongs to the version it checked.
    expect(bolagsverketProgress({ id: 'v3', status: 'signed' }, [stopped])).toMatchObject({ reached: 0, attention: null })
  })
})

describe('filingHubProgress', () => {
  const done = { agmRecorded: true, registered: true, ink2Filed: true, decisionBooked: true }

  it('counts the four things the step says finish the year', () => {
    expect(filingHubProgress({ ...done, registered: false, ink2Filed: false })).toEqual({ done: 2, total: 4, complete: false })
    expect(filingHubProgress(done)).toEqual({ done: 4, total: 4, complete: true })
  })

  it('does not call the year done while the decision of the stämma is not booked', () => {
    expect(filingHubProgress({ ...done, decisionBooked: false })).toEqual({ done: 3, total: 4, complete: false })
  })

  it('leaves out an INK2 the calendar has no deadline for, and a decision the books cannot tell about', () => {
    expect(filingHubProgress({ ...done, ink2Filed: null })).toEqual({ done: 3, total: 3, complete: true })
    expect(filingHubProgress({ ...done, decisionBooked: null })).toEqual({ done: 3, total: 3, complete: true })
  })
})

describe('digitalFilingOffered', () => {
  afterEach(() => vi.unstubAllEnvs())

  /** What the route answers for the report's company: its capabilities and its eligibility. */
  function compliance(entityType: string, framework: 'k2' | 'k3') {
    const eligibility = evaluateAnnualReportEligibility({
      entityType,
      framework,
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: emptyAnnualReportProfile('company-1', 'period-1'),
      metrics: sizeMetrics([2, 1_000_000, 2_000_000], [2, 900_000, 1_800_000]),
      k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: { balanceSheet: { liability: 0, asset: 0 }, basis: 'inputs' as const, computed: 0, access: { lockedThrough: null, year: null }, withoutTaxPlan: [], laterTaxPlan: [] } },
    })
    return { capabilities: getAnnualReportCapabilities(entityType, framework, eligibility, 'company-1'), eligibility }
  }

  it('offers a K2 aktiebolag the digital filing exactly while the release gate is open, as before', () => {
    for (const gate of ['', 'true']) {
      vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', gate)
      const k2 = compliance('aktiebolag', 'k2')
      // The gate it replaces: the release switch on, a K2 report, an iXBRL document made.
      const before = gate === 'true' && k2.capabilities.ixbrl_preview.enabled
      expect(digitalFilingOffered(k2)).toBe(before)
      expect(digitalFilingOffered(k2)).toBe(gate === 'true')
    }
  })

  it('reads the release gate the client reads', () => {
    expect(getAnnualReportCapabilities('aktiebolag', 'k2').connected_filing.release_gate_open).toBe(CONNECTED_FILING_PUBLIC_RELEASED)
  })

  it('offers a K3 report nothing until its release flags are on, then what K2 gets', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    expect(digitalFilingOffered(compliance('aktiebolag', 'k3'))).toBe(false)
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    expect(digitalFilingOffered(compliance('aktiebolag', 'k3'))).toBe(true)
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', '')
    expect(digitalFilingOffered(compliance('aktiebolag', 'k3'))).toBe(false)
  })

  it('sends the K3 report of a company with its own K3 switch to paper: the switch builds the document, never files it', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
    const switchedOn = compliance('aktiebolag', 'k3')
    expect(switchedOn.capabilities.ixbrl_preview.enabled).toBe(true)
    expect(digitalFrameworkIssue(switchedOn.eligibility.digital_issues)?.remediation).toBe(
      'Lämna in årsredovisningen till Bolagsverket på papper.',
    )
    expect(digitalFilingOffered(switchedOn)).toBe(false)
  })

  it('offers no form without a Bolagsverket taxonomy, K2 or not', () => {
    vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
    expect(digitalFilingOffered(compliance('ekonomisk_forening', 'k2'))).toBe(false)
  })
})

describe('digitalFrameworkIssue', () => {
  const issue = (code: string): AnnualReportComplianceIssue => ({ code, severity: 'error', section: 'scope', message: code })

  it('finds why a K3 report is not filed digitally, and nothing in a K2 list', () => {
    expect(digitalFrameworkIssue([issue('AR-DIGITAL-AUDIT'), issue('AR-DIGITAL-FRAMEWORK')])?.code).toBe('AR-DIGITAL-FRAMEWORK')
    expect(digitalFrameworkIssue([issue('AR-DIGITAL-AUDIT'), issue('AR-DIGITAL-ENTITY')])).toBeNull()
    expect(digitalFrameworkIssue([])).toBeNull()
  })
})
