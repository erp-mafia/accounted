import { afterEach, describe, expect, it, vi } from 'vitest'
import { sizeMetrics } from '@/tests/fixtures/size-metrics'
import { getAnnualReportCapabilities } from '../capabilities'
import { emptyAnnualReportProfile, type AnnualReportProfile } from '../compliance-types'
import { evaluateAnnualReportEligibility, k3DeferredTaxIssues, k3TransitionIssue } from '../eligibility'
import { issuesByFlowStep, requiredQuestions } from '../flow/issues'
import type { K3DeferredTaxState } from '../k3-deferred-tax'
import { laterTaxPlanWarning } from '@/lib/bokslut/assets/building-tax'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'

/**
 * An open year with no deferred tax on the balance sheet, inputs saved that
 * compute to nothing, and every building on its tax plan.
 */
const NO_DEFERRED_TAX: K3DeferredTaxState = {
  balanceSheet: { liability: 0, asset: 0 },
  basis: 'inputs',
  computed: 0,
  access: { lockedThrough: null, year: null },
  withoutTaxPlan: [],
  laterTaxPlan: [],
}

const metrics = sizeMetrics([2, 1_000_000, 2_000_000], [2, 900_000, 1_800_000])

/** Over all three limits in ÅRL 1 kap. 3 §. */
const LARGE = [60, 50_000_000, 90_000_000] as const

function completeProfile() {
  return {
    ...emptyAnnualReportProfile('company-1', 'period-1'),
    is_public_limited_company: false,
    is_in_liquidation: false,
    securities_traded_on_regulated_market: false,
    is_parent_company: false,
    has_foreign_branch: false,
    has_crypto_assets: false,
    has_share_based_payments: false,
    has_convertible_debt: false,
    building_revenue_share_pct: 0,
    has_material_deferred_tax: false,
    auditor_report_required: false,
  }
}

afterEach(() => vi.unstubAllEnvs())

describe('evaluateAnnualReportEligibility', () => {
  it.each(['ideell_forening', 'enskild_firma', 'handelsbolag'])(
    'blocks a form whose profile prepares no årsredovisning (%s)',
    (entityType) => {
      const result = evaluateAnnualReportEligibility({
        entityType,
        framework: 'k2',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        profile: completeProfile(),
        metrics,
      })
      expect(result.digital_filing_eligible).toBe(false)
      expect(result.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'AR-SCOPE-ENTITY' })]),
      )
    },
  )

  // ÅRL 1 kap. 3 § 4: "företag vars överlåtbara värdepapper är upptagna till
  // handel på en reglerad marknad". A company that only holds listed shares is
  // not listed, so every wording of the question names what the company issued.
  it('asks about securities the company itself issued, not listed shares it holds', () => {
    expect(sv.annualReportStudio.listed_securities).toContain('bolaget självt har gett ut')
    expect(en.annualReportStudio.listed_securities).toContain('the company itself has issued')
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: { ...completeProfile(), securities_traded_on_regulated_market: null },
      metrics,
    })
    const unanswered = result.issues.find((issue) => issue.code === 'AR-K2-LISTED-UNKNOWN')
    expect(unanswered?.message).toContain('bolaget självt har gett ut')
  })

  it('accepts a confirmed smaller private K2 company without auditor report', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: completeProfile(),
      metrics,
    })
    expect(result.k2_eligible).toBe(true)
    expect(result.digital_filing_eligible).toBe(true)
    expect(result.issues).toEqual([])
  })

  it('accepts an ekonomisk förening under K2 but keeps it off the digital AB taxonomy', () => {
    const profile = completeProfile()
    profile.auditor_report_required = true
    const result = evaluateAnnualReportEligibility({
      entityType: 'ekonomisk_forening',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })
    expect(result.issues.map((issue) => issue.code)).not.toContain('AR-SCOPE-ENTITY')
    expect(result.k2_eligible).toBe(true)
    expect(result.digital_filing_eligible).toBe(false)
    expect(result.digital_issues.map((issue) => issue.code)).toContain('AR-DIGITAL-ENTITY')
  })

  it('requires the revisionsberättelse for an ekonomisk förening (EFL 8 kap. 1 §)', () => {
    const profile = completeProfile()
    profile.auditor_report_required = false
    const result = evaluateAnnualReportEligibility({
      entityType: 'ekonomisk_forening',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })
    const issue = result.issues.find((item) => item.code === 'AR-AUDITOR-REQUIRED-FORENING')
    expect(issue?.message).toContain('EFL 8 kap. 1 §')
    expect(result.k2_eligible).toBe(false)
  })

  it('fails closed for an ekonomisk förening under K3 until its equity statement ships', () => {
    const profile = completeProfile()
    profile.auditor_report_required = true
    const result = evaluateAnnualReportEligibility({
      entityType: 'ekonomisk_forening',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })
    expect(result.issues.map((issue) => issue.code)).toContain('AR-SCOPE-ENTITY-FRAMEWORK')
  })

  it('keeps the generic scope message for forms that never prepare an årsredovisning here', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'ideell_forening',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: completeProfile(),
      metrics,
    })
    const scope = result.issues.find((issue) => issue.code === 'AR-SCOPE-ENTITY')
    expect(scope?.message).toContain('företagsformen')
  })

  it('blocks EUR reports before they can be finalized or filed digitally', () => {
    const profile = completeProfile()
    profile.reporting_currency = 'EUR'
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })

    expect(result.k2_eligible).toBe(false)
    expect(result.digital_filing_eligible).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'AR-SCOPE-CURRENCY', severity: 'error' }),
      ]),
    )
    expect(result.digital_issues.filter((item) => item.code === 'AR-SCOPE-CURRENCY')).toHaveLength(
      1,
    )
    expect(
      result.digital_issues.filter((item) => item.code === 'AR-DIGITAL-CURRENCY'),
    ).toHaveLength(0)
  })

  it('keeps an audited K2 aktiebolag eligible for digital filing: the revisionsberättelse is kompletteras', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: { ...completeProfile(), auditor_report_required: true },
      metrics,
    })
    expect(result.digital_filing_eligible).toBe(true)
    const audit = result.digital_issues.find((item) => item.code === 'AR-DIGITAL-AUDIT')
    expect(audit).toMatchObject({ severity: 'info', section: 'filing' })
    expect(audit?.message).toMatch(/separat/)
  })

  it('does not treat unanswered legal facts as false', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: emptyAnnualReportProfile('company-1', 'period-1'),
      metrics,
    })
    expect(result.k2_eligible).toBe(false)
    expect(result.issues.some((item) => item.code === 'AR-K2-PUBLIC-UNKNOWN')).toBe(true)
    expect(result.digital_issues.some((item) => item.code === 'AR-DIGITAL-AUDIT-UNKNOWN')).toBe(
      true,
    )
  })

  it('blocks a larger company after two consecutive threshold years', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
      profile: completeProfile(),
      metrics: sizeMetrics([51, 41_000_000, 10_000_000], [52, 42_000_000, 10_000_000]),
    })
    expect(result.size_classification).toBe('larger')
    expect(result.issues.some((item) => item.code === 'AR-K2-LARGE')).toBe(true)
  })

  it('blocks liquidation reports because they need a separate measurement model', () => {
    const profile = completeProfile()
    profile.is_in_liquidation = true
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })
    expect(result.issues.some((item) => item.code === 'AR-SCOPE-LIQUIDATION')).toBe(true)
  })

  it('applies the new K2 exclusions to financial years starting in 2026', () => {
    const profile = completeProfile()
    profile.has_crypto_assets = true
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics,
    })
    expect(result.issues.some((item) => item.code === 'AR-K2-CRYPTO')).toBe(true)
  })

  it('keeps K3 available for paper but does not claim digital K3 support', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: completeProfile(),
      metrics,
    })
    expect(result.k2_eligible).toBe(false)
    expect(result.digital_filing_eligible).toBe(false)
    const framework = result.digital_issues.find((item) => item.code === 'AR-DIGITAL-FRAMEWORK')
    expect(framework).toBeDefined()
    // The copy points at no paper flow: K3 paper is off until the reviewed K3 document.
    expect(`${framework?.message} ${framework?.remediation}`).not.toMatch(/pappersflödet/i)
  })

  it('lets a K3 year file digitally once the K3 iXBRL document is switched on', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    // A K3 year inside the scope the K3 document covers (the K3 scope
    // checks): a mindre aktiebolag, not its first K3 year, no deferred tax
    // the year-end did not compute.
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: { ...completeProfile(), has_other_temporary_differences: false },
      metrics,
      k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
    })
    expect(result.digital_issues.some((item) => item.code === 'AR-DIGITAL-FRAMEWORK')).toBe(false)
    expect(result.digital_filing_eligible).toBe(true)
  })

  it('keeps the K3 framework gate while only the iXBRL flag is on', () => {
    vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
    vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
    // A K3 year inside the scope the K3 document covers: only the flags
    // keep it from filing digitally.
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: { ...completeProfile(), has_other_temporary_differences: false },
      metrics,
      k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
    })
    expect(result.digital_filing_eligible).toBe(false)
    expect(result.digital_issues.some((item) => item.code === 'AR-DIGITAL-FRAMEWORK')).toBe(true)
  })

  describe('with the company K3 switch (K3_ARSREDOVISNING_COMPANY_IDS)', () => {
    // A K3 year inside the scope the K3 document covers: only the flags or
    // the switch decide whether it files digitally.
    const k3Year = (companyId: string) =>
      evaluateAnnualReportEligibility({
        entityType: 'aktiebolag',
        framework: 'k3',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        profile: { ...completeProfile(), company_id: companyId, has_other_temporary_differences: false },
        metrics,
        k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
      })

    it('never makes the switched-on company eligible for direct filing while the K3 flags are off: it points at paper', () => {
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
      const result = k3Year('company-1')
      expect(result.digital_filing_eligible).toBe(false)
      const framework = result.digital_issues.find((item) => item.code === 'AR-DIGITAL-FRAMEWORK')
      expect(framework?.message).toContain('iXBRL-dokumentet går att förhandsgranska och ladda ned')
      expect(framework?.remediation).toBe('Lämna in årsredovisningen till Bolagsverket på papper.')
    })

    it.each(['ekonomisk_forening', 'bostadsrattsforening'] as const)(
      'tells a switched-on %s, whose K3 document is not built, what it tells every other company',
      (entityType) => {
        vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
        vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
        vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
        const result = evaluateAnnualReportEligibility({
          entityType,
          framework: 'k3',
          periodStart: '2026-01-01',
          periodEnd: '2026-12-31',
          profile: { ...completeProfile(), has_other_temporary_differences: false },
          metrics,
          k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
        })
        const framework = result.digital_issues.find((item) => item.code === 'AR-DIGITAL-FRAMEWORK')
        // As capabilities.ts says for the form: neither paper nor iXBRL.
        expect(framework?.message).toContain('inget iXBRL-dokument skapas för det än')
        expect(`${framework?.message} ${framework?.remediation}`).not.toMatch(/förhandsgranska|på papper/)
        expect(result.digital_filing_eligible).toBe(false)
      },
    )

    it('says to every other company what it says today', () => {
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
      const switchedOff = k3Year('company-2')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
      expect(switchedOff).toEqual(k3Year('company-2'))
      expect(switchedOff.digital_issues.find((item) => item.code === 'AR-DIGITAL-FRAMEWORK')?.message).toContain(
        'inget iXBRL-dokument skapas för det än',
      )
    })

    it('lets the switched-on company file digitally once the K3 flags are on, as every company', () => {
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', 'true')
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', 'true')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
      const result = k3Year('company-1')
      expect(result.digital_issues.some((item) => item.code === 'AR-DIGITAL-FRAMEWORK')).toBe(false)
      expect(result.digital_filing_eligible).toBe(true)
    })

    it('changes nothing for a K2 year', () => {
      const k2Year = () =>
        evaluateAnnualReportEligibility({
          entityType: 'aktiebolag',
          framework: 'k2',
          periodStart: '2026-01-01',
          periodEnd: '2026-12-31',
          profile: completeProfile(),
          metrics,
        })
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
      const before = k2Year()
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'company-1')
      expect(k2Year()).toEqual(before)
    })
  })

  // What the K3 filing notice says follows what the company has: the paper
  // flow once the K3 report is released for it, the iXBRL document once it
  // is built for it (capabilities.ts), and no notice once K3 files digitally.
  describe('the K3 filing notice, for each release state', () => {
    const DRAFT = 'Accounted kan ännu inte lämna in en K3-årsredovisning digitalt: K3-dokumentet finns som PDF för granskning, men inget iXBRL-dokument skapas för det än.'
    const PAPER = 'Accounted lämnar ännu inte in K3-årsredovisningar digitalt, och inget iXBRL-dokument skapas för K3-årsredovisningar än.'
    const PAPER_WITH_IXBRL =
      'Accounted lämnar ännu inte in K3-årsredovisningar digitalt. iXBRL-dokumentet går att förhandsgranska och ladda ned, men direktinlämningen av K3 är inte öppnad.'
    const ON_PAPER = 'Lämna in årsredovisningen till Bolagsverket på papper.'

    it.each([
      ['every flag off', '', '', '', DRAFT],
      ['the iXBRL flag alone', '', 'true', '', DRAFT],
      ['the årsredovisning flag alone', 'true', '', '', PAPER],
      ['the company switch', '', '', 'company-1', PAPER_WITH_IXBRL],
      ['the årsredovisning flag and the company switch', 'true', '', 'company-1', PAPER_WITH_IXBRL],
      ['both release flags', 'true', 'true', '', null],
    ] as const)('with %s', (_state, arsredovisning, ixbrl, switchedOn, message) => {
      vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', arsredovisning)
      vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', ixbrl)
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', switchedOn)
      const result = evaluateAnnualReportEligibility({
        entityType: 'aktiebolag',
        framework: 'k3',
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        profile: { ...completeProfile(), has_other_temporary_differences: false },
        metrics,
        k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
      })
      const notice = result.digital_issues.find((item) => item.code === 'AR-DIGITAL-FRAMEWORK') ?? null
      expect(notice?.message ?? null).toBe(message)
      // The notice offers what the capabilities give the company, and no more.
      const capabilities = getAnnualReportCapabilities('aktiebolag', 'k3', result, 'company-1')
      if (notice) {
        expect(notice.remediation === ON_PAPER).toBe(capabilities.paper.enabled)
        expect(notice.message.includes('går att förhandsgranska')).toBe(capabilities.ixbrl_preview.enabled)
      } else {
        expect(result.digital_filing_eligible).toBe(true)
      }
    })
  })
})

describe('the K3 scope checks (fail closed)', () => {
  const k3Profile = () => ({ ...completeProfile(), has_other_temporary_differences: false })
  const k3 = {
    firstYear: 'not_first' as const,
    temporaryDifferenceHints: [] as string[],
    deferredTax: NO_DEFERRED_TAX,
  }
  const evaluate = (overrides: Partial<Parameters<typeof evaluateAnnualReportEligibility>[0]> = {}) =>
    evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k3',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: k3Profile(),
      metrics,
      k3,
      ...overrides,
    })
  const codes = (result: ReturnType<typeof evaluateAnnualReportEligibility>) => result.issues.map((issue) => issue.code)

  it('accepts a mindre aktiebolag in a later K3 year without other temporary differences', () => {
    expect(evaluate().issues).toEqual([])
  })

  it('blocks a större företag, by size or by listed securities', () => {
    expect(codes(evaluate({ metrics: sizeMetrics(LARGE, LARGE) }))).toContain('AR-K3-STORRE-UNSUPPORTED')
    const listed = { ...k3Profile(), securities_traded_on_regulated_market: true }
    expect(codes(evaluate({ profile: listed }))).toContain('AR-K3-STORRE-UNSUPPORTED')
  })

  it('blocks an unknown size, an unanswered listing and an unanswered publikt question', () => {
    // One limit exceeded in both years: the medelantal that is not known decides.
    const unknown = sizeMetrics([null, 50_000_000, 10_000_000], [60, 50_000_000, 10_000_000])
    expect(codes(evaluate({ metrics: unknown }))).toContain('AR-K3-SIZE-UNKNOWN')
    const unanswered = { ...k3Profile(), securities_traded_on_regulated_market: null, is_public_limited_company: null }
    expect(codes(evaluate({ profile: unanswered }))).toEqual(
      expect.arrayContaining(['AR-K3-LISTED-UNKNOWN', 'AR-K3-PUBLIC-UNKNOWN']),
    )
  })

  it('blocks an unknown history', () => {
    expect(codes(evaluate({ k3: { ...k3, firstYear: 'unknown' } }))).toContain('AR-K3-FIRST-YEAR-UNKNOWN')
    expect(codes(evaluate({ k3: undefined }))).toContain('AR-K3-FIRST-YEAR-UNKNOWN')
    expect(codes(evaluate({ k3: { ...k3, firstYear: 'new_company' } }))).not.toContain('AR-K3-FIRST-YEAR-UNKNOWN')
  })

  it('accepts deferred tax the year-end computed for the year, whatever the answer', () => {
    const posted: K3DeferredTaxState = { ...NO_DEFERRED_TAX, balanceSheet: { liability: 41_200, asset: 0 }, basis: 'posted', computed: 41_200 }
    expect(evaluate({ k3: { ...k3, deferredTax: posted } }).issues).toEqual([])
    const yes = { ...k3Profile(), has_other_temporary_differences: true }
    expect(evaluate({ profile: yes, k3: { ...k3, deferredTax: posted } }).issues).toEqual([])
    // A skattefordran on an underskott, to the öre, from the year's saved inputs.
    const asset: K3DeferredTaxState = { ...NO_DEFERRED_TAX, balanceSheet: { liability: 0, asset: 2_543.07 }, computed: -2_543.07 }
    expect(evaluate({ k3: { ...k3, deferredTax: asset } }).issues).toEqual([])
    // Inputs that compute to nothing answer a yes: an underskott not judged usable (K3 29.29).
    expect(evaluate({ profile: yes }).issues).toEqual([])
  })

  it('blocks deferred tax in the balance sheet the computation does not close at (K3 29.14, 29.17-29.19, 29.25)', () => {
    // Booked by hand or imported, and this year's inputs say otherwise.
    const imported = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 12_000, asset: 0 } } } })
    const issue = imported.issues.find((i) => i.code === 'AR-K3-DEFERRED-TAX-MISMATCH')
    expect(issue?.severity).toBe('error')
    expect(issue?.section).toBe('scope')
    expect(issue?.message).toMatch(/skatteskuld 12\s000\skr/)
    expect(issue?.message).toMatch(/K3 29\.14, 29\.17-29\.19\), med de skattesatser som är beslutade före balansdagen \(29\.25\)/)
    // The finding names no account; the way out names the two the year-end
    // posts on, so a balance elsewhere is moved there before, not counted twice.
    expect(issue?.message).not.toMatch(/2240|1370|8940/)
    expect(issue?.remediation).toMatch(/konto 2240 och 1370, så uppskjuten skatt på ett annat konto behöver först flyttas dit/)
    expect(issue?.remediation).toMatch(/Uppskjuten skatt i steget Dispositioner/)
    // A skattefordran the year no longer stands behind, and one öre apart.
    const asset = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 0, asset: 5_000 } } } })
    expect(asset.issues.find((i) => i.code === 'AR-K3-DEFERRED-TAX-MISMATCH')?.message).toMatch(/skattefordran 5\s000\skr/)
    const ore = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 100.01, asset: 0 }, computed: 100 } } })
    expect(codes(ore)).toContain('AR-K3-DEFERRED-TAX-MISMATCH')
    // The year has posted its deferred tax, and the computation has moved
    // since: the posting only decides the way back, a storno and a new one.
    const afterPosting = evaluate({
      k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, basis: 'posted', balanceSheet: { liability: 41_200, asset: 0 }, computed: 50_000 } },
    })
    const posted = afterPosting.issues.find((i) => i.code === 'AR-K3-DEFERRED-TAX-MISMATCH')
    expect(posted?.message).toMatch(/stämmer inte med den som bokslutet beräknar för året nu \(skatteskuld 50\s000\skr\)/)
    expect(posted?.remediation).toMatch(/^Årets uppskjutna skatt är redan bokförd i bokslutet, men saldot eller det beräkningen bygger på har ändrats efter det\. Vänd bokslutets verifikation för uppskjuten skatt med storno/)
    expect(posted?.way_out).toBe('bokslut')
  })

  it('blocks a balance or a yes with nothing computed for the year (K3 29.19 a, 29.30)', () => {
    const none: K3DeferredTaxState = { ...NO_DEFERRED_TAX, basis: 'none' }
    // Nothing on the balance sheet and no yes: nothing to compute.
    expect(evaluate({ k3: { ...k3, deferredTax: none } }).issues).toEqual([])
    const balance = evaluate({ k3: { ...k3, deferredTax: { ...none, balanceSheet: { liability: 10_300, asset: 0 }, computed: 0 } } })
    expect(codes(balance)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(balance.issues[0].message).toMatch(/skatteskuld 10\s300\skr/)
    expect(balance.issues[0].remediation).toMatch(/Uppskjuten skatt i steget Dispositioner/)
    const yes = evaluate({ profile: { ...k3Profile(), has_other_temporary_differences: true }, k3: { ...k3, deferredTax: none } })
    expect(yes.issues).toHaveLength(1)
    expect(yes.issues[0]).toMatchObject({ code: 'AR-K3-DEFERRED-TAX-NOT-COMPUTED', severity: 'error', section: 'scope' })
    expect(yes.issues[0].message).toMatch(/K3 29\.19 a/)
    // The retired refusal and the retired warning are gone for good.
    expect(codes(yes)).not.toContain('AR-K3-TEMPORARY-DIFFERENCES-UNSUPPORTED')
    expect(codes(yes)).not.toContain('AR-K3-DEFERRED-TAX-NOT-BOOKED')
    // A skattefordran and a skatteskuld that net to nothing: each post counts
    // on its own, as the balance sheet shows each.
    const both = evaluate({ k3: { ...k3, deferredTax: { ...none, balanceSheet: { liability: 10_000, asset: 10_000 }, computed: 0 } } })
    expect(codes(both)).toEqual(['AR-K3-DEFERRED-TAX-NOT-COMPUTED'])
    expect(both.issues[0].message).toMatch(/uppskjuten skatt \(skattefordran 10\s000\skr och skatteskuld 10\s000\skr\)/)
  })

  it('holds each post to what the year-end posts on it, the deferred tax net on one post (K3 29.32)', () => {
    // The saved inputs give a skatteskuld of 10 300 kr; the ledger holds
    // 15 300 kr on the skatteskuld and 5 000 kr on the skattefordran. The net
    // is the computation, but the year-end posts it net on one post.
    const both = evaluate({
      k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 15_300, asset: 5_000 }, computed: 10_300 } },
    })
    expect(codes(both)).toEqual(['AR-K3-DEFERRED-TAX-MISMATCH'])
    expect(both.issues[0].message).toMatch(
      /\(skattefordran 5\s000\skr och skatteskuld 15\s300\skr\) stämmer inte med den som bokslutet beräknar för året nu \(skatteskuld 10\s300\skr\)/,
    )
    expect(both.issues[0].message).toMatch(/nettoredovisar uppskjuten skattefordran och skatteskuld \(K3 29\.32\) och bokför den uppskjutna skatten på en av posterna/)
    // The same net on its one post holds, either way round.
    const liability = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 10_300, asset: 0 }, computed: 10_300 } } })
    expect(liability.issues).toEqual([])
    const asset = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 0, asset: 10_300 }, computed: -10_300 } } })
    expect(asset.issues).toEqual([])
    // A balance on one post alone that the computation does not give says nothing of the other post.
    const one = evaluate({ k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, balanceSheet: { liability: 12_000, asset: 0 }, computed: 10_300 } } })
    expect(one.issues[0].message).not.toMatch(/K3 29\.32/)
  })

  describe('the way to the step from a year that does not take it now', () => {
    const notComputed = (access: K3DeferredTaxState['access']) => {
      const deferredTax: K3DeferredTaxState = { ...NO_DEFERRED_TAX, basis: 'none', balanceSheet: { liability: 10_300, asset: 0 }, access }
      const [found] = evaluate({ k3: { ...k3, deferredTax } }).issues
      expect(found.code).toBe('AR-K3-DEFERRED-TAX-NOT-COMPUTED')
      return found
    }

    it('takes an open year straight to the step in the bokslut', () => {
      const open = notComputed({ lockedThrough: null, year: null })
      expect(open.way_out).toBe('bokslut')
      expect(open.remediation).toMatch(/^Ange underlaget under Uppskjuten skatt i steget Dispositioner/)
    })

    it('sends a year closed with a bokslut to its owner, and the bokslut is made again after the step', () => {
      const closed = notComputed({ lockedThrough: null, year: 'closed' })
      expect(closed.way_out).toBe('reopen_year')
      expect(closed.remediation).toMatch(
        /^Bokslutet för räkenskapsåret är gjort, och bara företagets ägare eller en administratör på redovisningsbyrån kan öppna året igen, med Öppna igen under Inställningar, Räkenskapsår\. Ange underlaget/,
      )
      expect(closed.remediation).toMatch(/Gör sedan bokslutet för året igen\.$/)
    })

    it('lets an owner or admin open a year marked closed in an earlier program, or unlock a locked one', () => {
      const marked = notComputed({ lockedThrough: null, year: 'marked_closed' })
      expect(marked.way_out).toBe('reopen_year')
      expect(marked.remediation).toMatch(/^Räkenskapsåret är markerat som avslutat i ett tidigare program, och en ägare eller administratör öppnar det igen med Öppna igen under Inställningar, Räkenskapsår\./)
      expect(marked.remediation).not.toMatch(/Gör sedan bokslutet/)
      const locked = notComputed({ lockedThrough: null, year: 'locked' })
      expect(locked.way_out).toBe('unlock_year')
      expect(locked.remediation).toMatch(/^Räkenskapsåret är låst, och en ägare eller administratör låser upp det med Lås upp under Inställningar, Räkenskapsår\./)
    })

    it('moves the company lock date first, before any other gate', () => {
      const behind = notComputed({ lockedThrough: '2027-03-31', year: null })
      expect(behind.way_out).toBe('lock_date')
      expect(behind.remediation).toMatch(
        /^Företagets bokföringslås \(Bokföring låst t\.o\.m\. 2027-03-31\) täcker räkenskapsårets sista dag, så först flyttar en ägare eller administratör låsdatumet till före den dagen under Inställningar, Bokföring\./,
      )
      expect(behind.remediation).not.toMatch(/Öppna igen|Lås upp/)
      const both = notComputed({ lockedThrough: '2027-03-31', year: 'closed' })
      expect(both.way_out).toBe('lock_date')
      const steps = both.remediation ?? ''
      expect(steps.indexOf('Bokföring låst')).toBeGreaterThanOrEqual(0)
      expect(steps.indexOf('Bokföring låst')).toBeLessThan(steps.indexOf('Öppna igen'))
      // The same gates stand before a storno and a new posting.
      const mismatch = evaluate({
        k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, basis: 'posted', balanceSheet: { liability: 10_300, asset: 0 }, access: { lockedThrough: null, year: 'locked' } } },
      }).issues[0]
      expect(mismatch).toMatchObject({ code: 'AR-K3-DEFERRED-TAX-MISMATCH', way_out: 'unlock_year' })
      expect(mismatch.remediation).toMatch(/Lås upp.*storno/)
    })
  })

  it('blocks real property waiting on a tax plan (K3 29.14, 29.15, 29.17)', () => {
    const result = evaluate({
      k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, withoutTaxPlan: ['Kontorshuset', 'Parkeringen'] } },
    })
    const issue = result.issues.find((i) => i.code === 'AR-K3-TAX-PLAN-MISSING')
    expect(issue?.severity).toBe('error')
    expect(issue?.message).toContain('Kontorshuset, Parkeringen')
    expect(issue?.message).toMatch(/okänt \(K3 29\.15 och 29\.17\).*\(29\.14 och 29\.19\)/)
    // The finding opens the register, not a gate.
    expect(issue?.way_out).toBeUndefined()
    // Already posted for the year without it: the way out reposts.
    const posted = evaluate({
      k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, basis: 'posted', withoutTaxPlan: ['Kontorshuset'] } },
    })
    expect(posted.issues.find((i) => i.code === 'AR-K3-TAX-PLAN-MISSING')?.remediation).toMatch(/storno/)
  })

  it('warns, without blocking, of real property whose tax plan applies from a later year', () => {
    const result = evaluate({
      k3: { ...k3, deferredTax: { ...NO_DEFERRED_TAX, laterTaxPlan: ['Kontorshuset'] } },
    })
    expect(result.issues).toEqual([
      {
        code: 'AR-K3-TAX-PLAN-LATER-YEAR',
        severity: 'warning',
        section: 'scope',
        message: laterTaxPlanWarning(['Kontorshuset']),
      },
    ])
    const [issue] = result.issues
    expect(issue.message).toMatch(/^Den skattemässiga avskrivningsplanen för Kontorshuset gäller först från ett senare räkenskapsår:/)
    expect(issue.message).toContain('tar du bort den under Skattemässig avskrivning på tillgången i Anläggningstillgångar (töm Procent per år och spara) och anger den sedan igen, men bara om årets inkomstdeklaration inte är inlämnad.')
    // A deviation on the company step, nothing the step or the lock waits on.
    const company = issuesByFlowStep(result.issues).company
    expect(company.deviations.map((i) => i.code)).toEqual(['AR-K3-TAX-PLAN-LATER-YEAR'])
    expect(requiredQuestions(company)).toEqual([])
    expect(laterTaxPlanWarning(['Kontorshuset', 'Parkeringen'])).toMatch(
      /^De skattemässiga avskrivningsplanerna för Kontorshuset, Parkeringen gäller först från ett senare räkenskapsår: de angavs .* utan uppskjuten skatt på tillgångarna\. Ska en plan gälla/,
    )
  })

  describe('the first K3 year after K2 (K3 kapitel 35)', () => {
    const afterK2 = (transition?: NonNullable<Parameters<typeof evaluateAnnualReportEligibility>[0]['k3']>['transition']) =>
      evaluate({ k3: { ...k3, firstYear: 'after_k2', ...(transition !== undefined ? { transition } : {}) } })
    const committedHere = {
      this_year: true, earlier: false, year_name: null, committed: true, journal_entry_id: 'je-k3', voucher_date: '2026-01-01', transition_date: '2026-01-01', deferred_tax_relief: false,
    }

    it('is prepared on the transition committed on the year', () => {
      expect(afterK2(committedHere).issues).toEqual([])
    })

    it('waits for a transition not made, not booked or made on another year, and says where it is made', () => {
      const none = afterK2(null)
      expect(codes(none)).toEqual(['AR-K3-TRANSITION-MISSING'])
      expect(none.issues[0]).toMatchObject({ severity: 'error', section: 'scope' })
      expect(none.issues[0].message).toContain('inte gjord')
      expect(none.issues[0].remediation).toContain('steg Kontroll')
      // Absent reads as none: the year fails closed.
      expect(codes(afterK2())).toEqual(['AR-K3-TRANSITION-MISSING'])
      // Started, or booked and reversed since (a storno opens it again).
      const started = afterK2({ ...committedHere, committed: false })
      expect(codes(started)).toEqual(['AR-K3-TRANSITION-MISSING'])
      expect(started.issues[0].message).toContain('inte bokförd')
      const later = afterK2({ this_year: false, earlier: false, year_name: '2027', committed: false, journal_entry_id: null, voucher_date: null, transition_date: '2027-01-01', deferred_tax_relief: false })
      expect(codes(later)).toEqual(['AR-K3-TRANSITION-MISSING'])
      expect(later.issues[0].message).toContain('räkenskapsåret 2027')
      // Started on an earlier year and never booked: still this year's to make.
      expect(codes(afterK2({ this_year: false, earlier: true, year_name: '2024', committed: false, journal_entry_id: null, voucher_date: null, transition_date: '2024-01-01', deferred_tax_relief: false }))).toEqual([
        'AR-K3-TRANSITION-MISSING',
      ])
      // None of them sends the year elsewhere: the year is finished in Accounted.
      for (const result of [none, started, later]) {
        expect(`${result.issues[0].message} ${result.issues[0].remediation}`).not.toMatch(/redovisningskonsult eller revisor/)
      }
    })

    it('waits for a transition whose voucher is dated another day since, and says to reverse it and book it again (K3 35.7, 35.11)', () => {
      // An inline rättelse moved the voucher from the year's first day to 1 July.
      const moved = afterK2({ ...committedHere, voucher_date: '2026-07-01' })
      expect(codes(moved)).toEqual(['AR-K3-TRANSITION-MISSING'])
      expect(moved.issues[0]).toMatchObject({ severity: 'error', section: 'scope' })
      expect(moved.issues[0].message).toContain(
        'är bokförd med ett verifikat daterat 2026-07-01, men övergången görs per räkenskapsårets första dag, 2026-01-01 (K3 punkt 35.7 andra stycket)',
      )
      expect(moved.issues[0].remediation).toBe('Vänd verifikatet med storno och bokför sedan övergången på nytt i bokslutet, steg Kontroll.')
      // Put right in Accounted, not sent elsewhere.
      expect(`${moved.issues[0].message} ${moved.issues[0].remediation}`).not.toMatch(/redovisningskonsult eller revisor/)
      // Committed with nothing to book: no voucher to hold to the date.
      expect(afterK2({ ...committedHere, journal_entry_id: null, voucher_date: null }).issues).toEqual([])
    })

    it('sends a return to K3 after K2 elsewhere: the transition is made once per company (K3 35.1 andra stycket)', () => {
      const result = afterK2({ this_year: false, earlier: true, year_name: '2023', committed: true, journal_entry_id: 'je-k3', voucher_date: '2023-01-01', transition_date: '2023-01-01', deferred_tax_relief: false })
      expect(codes(result)).toEqual(['AR-K3-FIRST-YEAR-UNSUPPORTED'])
      expect(result.issues[0].message).toContain('redan räkenskapsåret 2023')
      expect(result.issues[0].remediation).toMatch(/redovisningskonsult eller revisor/)
    })

    it('is one decision: what the year-end pre-check reads is what the year is judged by (k3TransitionIssue)', () => {
      const transitions = [
        null,
        committedHere,
        { ...committedHere, committed: false },
        { ...committedHere, voucher_date: '2026-07-01' },
        { this_year: false, earlier: false, year_name: '2027', committed: true, journal_entry_id: 'je-k3', voucher_date: '2027-01-01', transition_date: '2027-01-01', deferred_tax_relief: false },
        { this_year: false, earlier: true, year_name: '2023', committed: true, journal_entry_id: 'je-k3', voucher_date: '2023-01-01', transition_date: '2023-01-01', deferred_tax_relief: false },
      ]
      for (const transition of transitions) {
        const issue = k3TransitionIssue(transition)
        expect(afterK2(transition).issues).toEqual(issue ? [issue] : [])
      }
    })

    // K3 35.27: the relief books no deferred tax in the opening balance.
    // Whether the first balansdag's deferred tax then goes through the result
    // (29.22) or against equity (35.11) the text does not settle.
    describe('under the 35.27 relief', () => {
      type Transition = NonNullable<Parameters<typeof evaluateAnnualReportEligibility>[0]['k3']>['transition']
      const relief = { ...committedHere, deferred_tax_relief: true }
      const withDeferredTax = (deferredTax: K3DeferredTaxState, transition: Transition = relief) =>
        evaluate({ k3: { ...k3, firstYear: 'after_k2', transition, deferredTax } })
      const posted: K3DeferredTaxState = { ...NO_DEFERRED_TAX, balanceSheet: { liability: 18_540, asset: 0 }, basis: 'posted', computed: 18_540 }

      it('sends a year that carries deferred tax elsewhere, posted or only computed, so the close can say so before it posts', () => {
        const onBalanceSheet = withDeferredTax(posted)
        expect(codes(onBalanceSheet)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
        expect(onBalanceSheet.issues[0]).toMatchObject({ severity: 'error', section: 'scope' })
        expect(onBalanceSheet.issues[0].message).toMatch(/lättnadsregeln i K3 punkt 35\.27/)
        expect(onBalanceSheet.issues[0].message).toMatch(/Balansräkningen har ändå uppskjuten skatt \(skatteskuld 18\s540\skr\)/)
        expect(onBalanceSheet.issues[0].message).toMatch(/resultaträkningen \(punkt 29\.22\) eller direkt mot eget kapital \(punkt 35\.11\)/)
        expect(onBalanceSheet.issues[0].remediation).toMatch(/redovisningskonsult eller revisor/)
        // Computed and not yet posted: refused, and not asked to post it.
        const computed = withDeferredTax({ ...NO_DEFERRED_TAX, computed: -2_060 })
        expect(codes(computed)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
        expect(computed.issues[0].message).toMatch(/Bokslutet beräknar ändå uppskjuten skatt för året \(skattefordran 2\s060\skr\)/)
        // Nor asked for a tax plan to compute it with.
        const withoutPlan = withDeferredTax({ ...posted, withoutTaxPlan: ['Kontorshuset'], laterTaxPlan: ['Lagerhuset'] })
        expect(codes(withoutPlan)).toEqual(['AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED'])
        // Chosen on a transition not booked yet: said already, with the transition still to book.
        expect(codes(withDeferredTax(posted, { ...relief, committed: false }))).toEqual([
          'AR-K3-TRANSITION-MISSING',
          'AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED',
        ])
      })

      it('accepts a year that carries none, and the first K3 year without the relief or on another year', () => {
        expect(withDeferredTax(NO_DEFERRED_TAX).issues).toEqual([])
        expect(withDeferredTax(posted, committedHere).issues).toEqual([])
        // A transition made on another year is not this year's: the year is judged by that alone.
        const other = { this_year: false, earlier: true, year_name: '2023', committed: true, journal_entry_id: 'je-k3', voucher_date: '2023-01-01', transition_date: '2023-01-01', deferred_tax_relief: true }
        expect(codes(withDeferredTax(posted, other))).toEqual(['AR-K3-FIRST-YEAR-UNSUPPORTED'])
      })

      it('is one decision: the close reads the same findings (k3DeferredTaxIssues)', () => {
        for (const deferredTax of [NO_DEFERRED_TAX, posted, { ...NO_DEFERRED_TAX, computed: -2_060 }]) {
          const scope = withDeferredTax(deferredTax).issues.filter((issue) => issue.code.includes('DEFERRED-TAX'))
          expect(k3DeferredTaxIssues(k3Profile(), { deferredTax, temporaryDifferenceHints: [], transition: relief })).toEqual(scope)
        }
      })
    })
  })

  it('asks the question when unanswered, with the hints to check', () => {
    const unanswered = evaluate({
      profile: { ...k3Profile(), has_other_temporary_differences: null },
      k3: { ...k3, temporaryDifferenceHints: ['företaget har byggnader eller markanläggningar'] },
    })
    const issue = unanswered.issues.find((i) => i.code === 'AR-K3-TEMPORARY-DIFFERENCES-UNKNOWN')
    expect(issue?.message).toMatch(/byggnader eller markanläggningar/)
    // Without the K3 inputs the question is still asked, and the year fails closed.
    const blind = evaluate({ profile: { ...k3Profile(), has_other_temporary_differences: null }, k3: undefined })
    expect(codes(blind)).toEqual(expect.arrayContaining(['AR-K3-TEMPORARY-DIFFERENCES-UNKNOWN', 'AR-K3-FIRST-YEAR-UNKNOWN']))
  })

  // ÅRL 7 kap. 1 och 3 §§: a moderföretag prepares koncernredovisning unless
  // its group is a mindre koncern (or 7 kap. 2 or 3 a § exempts it). The K3
  // package is the årsredovisning alone.
  describe('the moderföretag answers', () => {
    const parent = (group: Pick<AnnualReportProfile, 'parent_group_size' | 'prepares_consolidated_accounts'>) =>
      evaluate({ profile: { ...k3Profile(), is_parent_company: true, ...group } })

    it('blocks a moderföretag in a större koncern, which must prepare koncernredovisning', () => {
      const result = parent({ parent_group_size: 'large', prepares_consolidated_accounts: false })
      expect(codes(result)).toEqual(['AR-K3-CONSOLIDATION-UNSUPPORTED'])
      expect(result.issues[0]).toMatchObject({ severity: 'error', section: 'scope' })
      expect(result.issues[0].message).toContain('ÅRL 7 kap. 1 och 3 §§')
      expect(result.issues[0].message).toContain('7 kap. 2 eller 3 a §')
      expect(codes(parent({ parent_group_size: 'large', prepares_consolidated_accounts: true }))).toEqual([
        'AR-K3-CONSOLIDATION-UNSUPPORTED',
      ])
    })

    it('blocks a moderföretag that prepares koncernredovisning by choice', () => {
      const result = parent({ parent_group_size: 'small', prepares_consolidated_accounts: true })
      expect(codes(result)).toEqual(['AR-K3-CONSOLIDATION-UNSUPPORTED'])
      expect(result.issues[0].message).toMatch(/^Bolaget upprättar koncernredovisning/)
    })

    it('accepts a moderföretag in a mindre koncern that prepares none (ÅRL 7 kap. 3 §)', () => {
      expect(parent({ parent_group_size: 'small', prepares_consolidated_accounts: false }).issues).toEqual([])
    })

    it("asks again for a group size of 'none', which no form offers a moderföretag", () => {
      expect(codes(parent({ parent_group_size: 'none', prepares_consolidated_accounts: false }))).toEqual([
        'AR-K3-GROUP-SIZE-UNKNOWN',
      ])
    })

    it('asks each answer it reads, in step 1', () => {
      expect(codes(evaluate({ profile: { ...k3Profile(), is_parent_company: null } }))).toEqual(['AR-K3-PARENT-UNKNOWN'])
      const open = parent({ parent_group_size: null, prepares_consolidated_accounts: null })
      expect(codes(open)).toEqual(['AR-K3-GROUP-SIZE-UNKNOWN', 'AR-K3-CONSOLIDATION-UNKNOWN'])
      const step = issuesByFlowStep(open.issues).company
      expect(requiredQuestions(step).map((issue) => issue.code)).toEqual(codes(open))
      // An open koncernredovisning answer does not hold back the block: a större koncern blocks at once.
      expect(codes(parent({ parent_group_size: 'large', prepares_consolidated_accounts: null }))).toEqual([
        'AR-K3-CONSOLIDATION-UNKNOWN',
        'AR-K3-CONSOLIDATION-UNSUPPORTED',
      ])
    })
  })

  // ÅRL 1 kap. 3 § första stycket 4: the limits must be exceeded in each of
  // the two räkenskapsår before the report's.
  describe('a year with no previous year in Accounted', () => {
    const noPrevious = sizeMetrics(null, null)

    it("is a mindre företag in the company's first räkenskapsår", () => {
      const first = evaluate({ metrics: noPrevious, k3: { ...k3, firstYear: 'new_company' } })
      expect(first.size_classification).toBe('smaller')
      expect(first.issues).toEqual([])
      // Listed securities make a större företag from the first year.
      const listed = evaluate({
        metrics: noPrevious,
        k3: { ...k3, firstYear: 'new_company' },
        profile: { ...k3Profile(), securities_traded_on_regulated_market: true },
      })
      expect(codes(listed)).toEqual(['AR-K3-STORRE-UNSUPPORTED'])
    })

    it('is asked about in step 1 when an earlier year exists but is not in Accounted', () => {
      const result = evaluate({ metrics: noPrevious })
      expect(result.size_classification).toBe('unknown')
      expect(codes(result)).toEqual(['AR-K3-SIZE-UNKNOWN'])
      expect(result.issues[0].message).toMatch(/^Föregående räkenskapsår finns inte i Accounted/)
      expect(result.issues[0].remediation).toContain('första räkenskapsår')
      // With no earlier year in Accounted, step 1's first-year question answers it (flow/issues.ts).
      const step = issuesByFlowStep(result.issues, { k3_previous_year: { held: false, recorded_framework: null } }).company
      expect(requiredQuestions(step).map((issue) => issue.code)).toEqual(['AR-K3-SIZE-UNKNOWN'])
    })

    it('is unknown until the history is known', () => {
      expect(codes(evaluate({ metrics: noPrevious, k3: { ...k3, firstYear: 'unknown' } }))).toEqual([
        'AR-K3-SIZE-UNKNOWN',
        'AR-K3-FIRST-YEAR-UNKNOWN',
      ])
      expect(codes(evaluate({ metrics: noPrevious, k3: undefined }))).toEqual(
        expect.arrayContaining(['AR-K3-SIZE-UNKNOWN', 'AR-K3-FIRST-YEAR-UNKNOWN']),
      )
      expect(codes(evaluate({ metrics: noPrevious, k3: { ...k3, firstYear: 'after_k2' } }))).toEqual([
        'AR-K3-SIZE-UNKNOWN',
        'AR-K3-TRANSITION-MISSING',
      ])
    })

    // A year that Accounted holds but whose books give no figures of its own
    // (build-data.ts): its 0 kr are not the year's figures.
    it('is asked about when the previous year holds no bookkeeping, and the first-year answer does not clear it', () => {
      const empty = evaluate({ metrics: sizeMetrics('empty', null) })
      expect(empty.size_classification).toBe('unknown')
      expect(codes(empty)).toEqual(['AR-K3-SIZE-UNKNOWN'])
      expect(empty.issues[0].message).toMatch(/^Räkenskapsåret 2025 saknar bokföring i Accounted, så/)
      expect(empty.issues[0].remediation).not.toContain('första räkenskapsår')
      // No answer reaches it: step 1 shows it as a deviation, with what to do (flow/issues.ts).
      const step = issuesByFlowStep(empty.issues, { k3_previous_year: { held: true, recorded_framework: null } }).company
      expect(requiredQuestions(step)).toEqual([])
      expect(step.deviations.map((issue) => issue.code)).toEqual(['AR-K3-SIZE-UNKNOWN'])
      // "No earlier årsredovisning" against a year Accounted holds is not a first year (k3FirstYearStatus).
      expect(
        codes(evaluate({ metrics: sizeMetrics('empty', null), k3: { ...k3, firstYear: 'unknown' } })),
      ).toEqual(['AR-K3-SIZE-UNKNOWN', 'AR-K3-FIRST-YEAR-UNKNOWN'])
    })

    it('is asked about when the previous year holds only its ingående balans from an SIE balance file', () => {
      const result = evaluate({ metrics: sizeMetrics('opening_balances', LARGE) })
      expect(result.size_classification).toBe('unknown')
      expect(codes(result)).toEqual(['AR-K3-SIZE-UNKNOWN'])
      expect(result.issues[0].message).toMatch(/^Räkenskapsåret 2025 har bara ingående balanser i Accounted, så/)
      expect(result.issues[0].remediation).not.toContain('första räkenskapsår')
    })

    it('says that figures which could not be read are read again, not answered', () => {
      const unreadable = evaluate({ metrics: sizeMetrics('unreadable', null), k3: { ...k3, firstYear: 'unknown' } })
      expect(unreadable.size_classification).toBe('unknown')
      const size = unreadable.issues.find((issue) => issue.code === 'AR-K3-SIZE-UNKNOWN')
      expect(size?.message).toMatch(/^Siffrorna för räkenskapsåret 2025 kunde inte läsas, så/)
      // No action brings them but a page load, which reads them again.
      expect(size?.remediation).toBe('Ladda om sidan så läses siffrorna igen. Kontakta supporten om felet kvarstår.')
    })

    it('is not asked about once the year before that one settles it', () => {
      const settled = evaluate({ metrics: sizeMetrics('empty', [2, 900_000, 1_800_000]) })
      expect(settled.size_classification).toBe('smaller')
      expect(settled.issues).toEqual([])
    })
  })

  it('runs no K3 check on a K2 report', () => {
    const result = evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile: completeProfile(),
      metrics,
    })
    expect(codes(result).filter((code) => code.startsWith('AR-K3-'))).toEqual([])
  })
})

// K2's answers pinned whole (code, text, order): K2 reads the moderföretag
// answers through the same reader as K3, and a year with no previous year
// as a first year.
describe("K2's moderföretag and size checks", () => {
  const k2 = (profile: AnnualReportProfile, metricsOverride: Parameters<typeof evaluateAnnualReportEligibility>[0]['metrics'] = metrics) =>
    evaluateAnnualReportEligibility({
      entityType: 'aktiebolag',
      framework: 'k2',
      periodStart: '2026-01-01',
      periodEnd: '2026-12-31',
      profile,
      metrics: metricsOverride,
    })
  const scope = (code: string, message: string, remediation?: string) => ({
    code,
    severity: 'error',
    section: 'scope',
    message,
    remediation,
  })

  it('raises the same issues for every moderföretag answer', () => {
    const parent = { ...completeProfile(), is_parent_company: true }
    expect(k2({ ...completeProfile(), is_parent_company: null }).issues).toEqual([
      scope('AR-K2-PARENT-UNKNOWN', 'Om bolaget är moderföretag är inte besvarad.', 'Besvara frågan i avsnittet Omfattning och regelverk.'),
    ])
    expect(k2({ ...parent, parent_group_size: null, prepares_consolidated_accounts: null }).issues).toEqual([
      scope('AR-K2-GROUP-SIZE-UNKNOWN', 'Koncernens storlek är inte angiven.'),
      scope('AR-K2-CONSOLIDATION-UNKNOWN', 'Det är inte angivet om koncernredovisning upprättas.'),
    ])
    expect(k2({ ...parent, parent_group_size: 'large', prepares_consolidated_accounts: true }).issues).toEqual([
      scope('AR-K2-LARGE-GROUP', 'Moderföretag i en större koncern får inte tillämpa K2.', 'Välj K3.'),
      scope(
        'AR-K2-CONSOLIDATED',
        'Ett moderföretag som upprättar koncernredovisning får inte upprätta årsredovisningen enligt K2.',
        'Välj K3.',
      ),
    ])
    expect(k2({ ...parent, parent_group_size: 'small', prepares_consolidated_accounts: false }).issues).toEqual([])
    expect(k2({ ...parent, parent_group_size: 'small', prepares_consolidated_accounts: false }).k2_eligible).toBe(true)
    // K2 reads a group size of 'none' as given.
    expect(k2({ ...parent, parent_group_size: 'none', prepares_consolidated_accounts: false }).issues).toEqual([])
  })

  it('keeps the order of the K2 issues', () => {
    const result = k2(
      {
        ...completeProfile(),
        is_public_limited_company: true,
        securities_traded_on_regulated_market: true,
        is_parent_company: true,
        parent_group_size: 'large',
        prepares_consolidated_accounts: null,
        has_crypto_assets: true,
      },
      sizeMetrics(LARGE, LARGE),
    )
    expect(result.issues.map((issue) => issue.code)).toEqual([
      'AR-K2-PUBLIC',
      'AR-K2-LISTED',
      'AR-K2-LARGE',
      'AR-K2-CONSOLIDATION-UNKNOWN',
      'AR-K2-LARGE-GROUP',
      'AR-K2-CRYPTO',
    ])
  })

  it('reads a year with no previous year as a mindre företag within the relief rule', () => {
    const result = k2(completeProfile(), sizeMetrics(null, null))
    expect(result.size_classification).toBe('smaller')
    expect(result.k2_relief_rule).toBe('eligible')
    expect(result.issues).toEqual([])
    expect(result.k2_eligible).toBe(true)
  })

  // BFNAR 2006:11 punkt 6 and exempel 1 and 2, and K2 punkt 1.1C with its
  // comment: more than one limit exceeded, the same ones, in both of the two
  // räkenskapsår before the report's. In each case 2025 stands before 2024.
  describe('the two years before the report', () => {
    const M = 1_000_000
    it.each([
      ['exempel 1: the same two limits in both years', [57, 20 * M, 90 * M], [55, 19 * M, 85 * M], 'larger'],
      ['exempel 2: two limits each year, only one of them the same', [45, 42 * M, 92 * M], [60, 37 * M, 90 * M], 'smaller'],
      ['a limit is exceeded by more than it, not by reaching it', [50, 41 * M, 80 * M], [51, 40 * M, 81 * M], 'smaller'],
      ['two limits last year alone', [60, 45 * M, 90 * M], [5, 5 * M, 10 * M], 'smaller'],
      ['two limits the year before alone', [5, 5 * M, 10 * M], [60, 45 * M, 90 * M], 'smaller'],
    ] as const)('the size class: %s', (_when, last, before, expected) => {
      expect(k2(completeProfile(), sizeMetrics(last, before)).size_classification).toBe(expected)
    })

    it.each([
      ['the same two limits in both years', [4, 2 * M, 1 * M], [5, 1.6 * M, 9 * M], 'not_eligible'],
      ['two limits each year, only one of them the same', [4, 2 * M, 1 * M], [1, 2 * M, 4 * M], 'eligible'],
      ['a limit is exceeded by more than it, not by reaching it', [3, 2 * M, 3 * M], [4, 1.5 * M, 4 * M], 'eligible'],
      ['sales just over the limit, and the medelantal', [4, 1 * M, 3 * M + 1], [4, 1 * M, 3 * M + 1], 'not_eligible'],
    ] as const)('the relief rule: %s', (_when, last, before, expected) => {
      expect(k2(completeProfile(), sizeMetrics(last, before)).k2_relief_rule).toBe(expected)
    })

    // Punkt 1.1C counts "redovisade nettoomsättning" and says nothing of a year of another length.
    it('the relief rule takes the sales of a long or short year as reported', () => {
      const relief = (reported: number, forTwelveMonths: number) => {
        const metrics = sizeMetrics([4, 1 * M, 4 * M], [4, 1 * M, 4 * M])
        Object.assign(metrics.previous!, { net_revenue: reported, net_revenue_12_months: forTwelveMonths })
        return k2(completeProfile(), metrics).k2_relief_rule
      }
      expect(relief(4.2 * M, 2.8 * M)).toBe('not_eligible')
      expect(relief(2.8 * M, 5.6 * M)).toBe('eligible')
    })
  })

  // A figure that is not known may be over its limit: it leaves the answer
  // open where it decides it, and nowhere else.
  describe('a figure that is not known', () => {
    const M = 1_000_000
    /** Both frameworks' size issue, whole; null when none is raised. */
    const open = (framework: 'k2' | 'k3', ...years: Parameters<typeof sizeMetrics>) => {
      const result = evaluateAnnualReportEligibility({
        entityType: 'aktiebolag',
        framework,
        periodStart: '2026-01-01',
        periodEnd: '2026-12-31',
        profile: { ...completeProfile(), has_other_temporary_differences: false },
        metrics: sizeMetrics(...years),
        k3: { firstYear: 'not_first', temporaryDifferenceHints: [], deferredTax: NO_DEFERRED_TAX },
      })
      const found = result.issues.find((issue) => issue.code === `AR-${framework.toUpperCase()}-SIZE-UNKNOWN`)
      expect(found !== undefined).toBe(result.size_classification === 'unknown')
      return found ? `${found.message} ${found.remediation}` : null
    }

    it.each([
      ['a medelantal of 2025 with the other two limits under or over in both', [null, 9 * M, 85 * M], [10, 45 * M, 90 * M]],
      ['a medelantal of 2024 when one other limit is exceeded in 2025', [10, 45 * M, 10 * M], [null, 45 * M, 90 * M]],
      ['a whole 2024 when 2025 is under two limits', [2, 45 * M, 1 * M], null],
      ['a whole 2025 when 2024 is under two limits', 'empty', [2, 45 * M, 1 * M]],
    ] as const)('is not asked for when it does not decide: %s', (_what, last, before) => {
      expect(k2(completeProfile(), sizeMetrics(last, before)).size_classification).toBe('smaller')
      expect(open('k2', last, before)).toBeNull()
      expect(open('k3', last, before)).toBeNull()
    })

    it('does not decide for a company over the other two limits in both years', () => {
      expect(k2(completeProfile(), sizeMetrics([null, 45 * M, 90 * M], [null, 45 * M, 90 * M])).size_classification).toBe('larger')
    })

    // The latest year's figure first, then the year before's.
    it.each([
      ['the medelantal of 2025', [null, 45 * M, 10 * M], [60, 45 * M, 10 * M], 'Medelantalet anställda för räkenskapsåret 2025 är inte känt', 'i årsredovisningen för 2025'],
      ['the medelantal of 2024', [60, 45 * M, 10 * M], [null, 45 * M, 10 * M], 'Medelantalet anställda för räkenskapsåret 2024 är inte känt', 'i årsredovisningen för 2024'],
      ['the medelantal of both years', [null, 45 * M, 10 * M], [null, 45 * M, 10 * M], 'Medelantalet anställda för räkenskapsåret 2025 är inte känt', 'i årsredovisningen för 2025'],
      ['a 2024 that is not in Accounted', [60, 45 * M, 10 * M], null, 'Räkenskapsåret före 2025 finns inte i Accounted', 'Bokför eller SIE-importera räkenskapsåret före 2025'],
      ['a 2024 without bookkeeping', [60, 45 * M, 10 * M], 'empty', 'Räkenskapsåret 2024 saknar bokföring i Accounted', 'Bokför eller SIE-importera räkenskapsåret 2024'],
      ['a 2024 that could not be read', [60, 45 * M, 10 * M], 'unreadable', 'Siffrorna för räkenskapsåret 2024 kunde inte läsas', 'Ladda om sidan'],
    ] as const)('names the year it is missing from: %s', (_what, last, before, reason, wayOut) => {
      for (const framework of ['k2', 'k3'] as const) {
        const text = open(framework, last, before)
        expect(text?.startsWith(`${reason}, så det går inte att avgöra om bolaget är ett större företag`)).toBe(true)
        expect(text).toContain(wayOut)
        // Comparison figures are stated for the year before the report's, never for the one before it.
        expect(text).not.toContain('jämförelsetal')
      }
    })

    it.each(['empty', 'opening_balances'] as const)('may be stated as a comparison figure in K2, where the year before has none: %s', (gap) => {
      expect(open('k2', gap, LARGE)).toMatch(/, eller ange dess jämförelsetal; ett klarmarkerat år öppnas igen under Inställningar > .*Räkenskapsår\./)
      expect(open('k3', gap, LARGE)).not.toContain('jämförelsetal')
      expect(open('k2', 'unreadable', LARGE)).not.toContain('jämförelsetal')
      // A year that is still open takes no comparison figures, and is not one to open again.
      const metrics = sizeMetrics(gap, LARGE)
      metrics.previous!.is_closed = false
      const { remediation } = k2(completeProfile(), metrics).issues[0]
      expect(remediation).toMatch(/okför (eller SIE-importera )?räkenskapsåret 2025 (eller importera det med verifikationer )?i Accounted\./)
      expect(remediation).not.toMatch(/jämförelsetal|klarmarkerat/)
    })

    // Nothing happened in it, or its bookkeeping is somewhere else: the number of employees tells which.
    it.each([
      ['the size class', {}, LARGE, 41 * M],
      ['the relief rule', { has_material_deferred_tax: true }, [4, 2 * M, 4 * M], 1.6 * M],
    ] as const)('is the medelantal of a year with only its ingående balans, and then its books, when it decides %s', (_rule, answers, before, over) => {
      const remediation = (employees: number | null, total: number | null) => {
        const metrics = sizeMetrics('opening_balances', before)
        Object.assign(metrics.previous!, { balance_sheet_total: total, employees })
        return k2({ ...completeProfile(), ...answers }, metrics).issues.map((issue) => issue.remediation)
      }
      const books = 'räkenskapsåret 2025 eller importera det med verifikationer i Accounted'
      for (const total of [null, over]) {
        expect(remediation(null, total)).toEqual([
          expect.stringContaining(`Ange antalet under Medelantal anställda i årsredovisningen för 2025, också om det är 0. Finns årets bokföring någon annanstans: bokför ${books}`),
        ])
      }
      for (const [employees, total] of [[0, over], [5, null]] as const) {
        expect(remediation(employees, total)).toEqual([expect.stringMatching(new RegExp(`^Bokför ${books}`))])
      }
    })

    it('is not looked for in 2025 when 2024 has settled the limit it belongs to', () => {
      const metrics = sizeMetrics([null, 45 * M, 90 * M], 'opening_balances')
      Object.assign(metrics.earlier!, { employees: 10, balance_sheet_total: 45 * M })
      expect(k2(completeProfile(), metrics).issues[0].message).toMatch(/^Räkenskapsåret 2024 har bara ingående balanser i Accounted, så/)
    })

    it('is told of the relief rule only to a company that needs it', () => {
      const outside = sizeMetrics([4, 2 * M, 1 * M], null)
      expect(k2(completeProfile(), outside).k2_relief_rule).toBe('unknown')
      // Punkt 1.1B answered no: the company may use K2 whatever the relief rule says.
      expect(k2(completeProfile(), outside).issues).toEqual([])
      for (const yes of [{ building_revenue_share_pct: 80 }, { has_material_deferred_tax: true }]) {
        const { issues } = k2({ ...completeProfile(), ...yes }, outside)
        expect(issues.map((issue) => issue.code)).toEqual(['AR-K2-SIZE-UNKNOWN'])
        expect(issues[0].message).toMatch(/^Räkenskapsåret före 2025 finns inte i Accounted, så det går inte att avgöra om lättnadsregeln i K2 punkt 1\.1C gäller/)
        expect(k2({ ...completeProfile(), ...yes }, sizeMetrics([4, 2 * M, 1 * M], [4, 2 * M, 1 * M])).issues.map((issue) => issue.remediation)).toEqual(['Välj K3.'])
        // The figure asked for is one the limits of the relief rule wait for.
        const noEmployees2025 = k2({ ...completeProfile(), ...yes }, sizeMetrics([null, 2 * M, 1 * M], [4, 2 * M, 1 * M]))
        expect(noEmployees2025.issues[0].message).toMatch(/^Medelantalet anställda för räkenskapsåret 2025 är inte känt/)
      }
    })
  })
})
