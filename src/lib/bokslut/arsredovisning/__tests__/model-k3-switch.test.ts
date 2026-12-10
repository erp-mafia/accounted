/**
 * The canonical model asks the company's own K3 switch (k3-release.ts) the
 * two things it decides for a K3 year: whether the report is released
 * (k3_release) and whether its K3 iXBRL input is built. Over the in-memory
 * ledger, with the aktiebolag's books on K3 and both K3 release flags off.
 * Then the gate matrix, flags off and on: a company the switch names gets K3
 * as if both flags were on for it alone, except direct filing, and every
 * other company and every K2 report is built as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { generateIxbrlDocument } from '@/lib/bokslut/ixbrl/document/generate'
import { K3_AB_RISBS_2021_10_31 } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
import { getAnnualReportCapabilities } from '../capabilities'
import type { AnnualReportEligibilityResult } from '../compliance-types'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

function k3Books(form: BooksForm) {
  const tables = reportBooks(form)
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: 'k3' }))
  return createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
}

function build(form: BooksForm = 'aktiebolag') {
  return buildCanonicalAnnualReport(k3Books(form).supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', '')
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', '')
  vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('the canonical model of a K3 year and the company K3 switch', () => {
  it('releases the report and builds the K3 iXBRL input for the company the switch names', async () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', BOOKS_COMPANY_ID)
    const model = await build()
    expect(model.report.accounting_framework).toBe('k3')
    expect(model.report.k3_release).toBe('final')
    expect(model.ixbrl?.entryPointId).toBe(K3_AB_RISBS_2021_10_31.id)
    expect(model.validation.issues.map((issue) => issue.code)).not.toContain('AR-K3-DRAFT-ONLY')
  })

  it('does the same for a company switched on in company_features', async () => {
    setCompanyFeatureRows([{ company_id: BOOKS_COMPANY_ID, feature_key: 'k3_arsredovisning' }])
    const model = await build()
    expect(model.report.k3_release).toBe('final')
    expect(model.ixbrl?.entryPointId).toBe(K3_AB_RISBS_2021_10_31.id)
  })

  // The K3 document is built for the aktiebolag alone: a förening the switch
  // names keeps its granskningsutkast, and no iXBRL input is built for it on
  // the aktiebolag's K3 entry point.
  it('keeps a switched-on ekonomisk förening a granskningsutkast without iXBRL', async () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', BOOKS_COMPANY_ID)
    const model = await build('ekonomisk_forening')
    expect(model.report.accounting_framework).toBe('k3')
    expect(model.report.k3_release).toBe('review_draft')
    expect(model.ixbrl).toBeNull()
  })

  it('keeps the report a granskningsutkast without iXBRL while the switch names another company', async () => {
    vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', 'another-company')
    const model = await build()
    expect(model.report.accounting_framework).toBe('k3')
    expect(model.report.k3_release).toBe('review_draft')
    expect(model.ixbrl).toBeNull()
    expect(model.validation.issues.map((issue) => issue.code)).toContain('AR-K3-DRAFT-ONLY')
  })
})

const OTHER = '44444444-4444-4444-8444-444444444444'

/**
 * Yes to digital filing, so the capabilities show the K3 gates alone. The
 * model's own eligibility is checked beside it: with the K3 flags off it says
 * no for K3 (AR-DIGITAL-FRAMEWORK), switch or not.
 */
const ELIGIBLE: AnnualReportEligibilityResult = {
  k2_eligible: true,
  digital_filing_eligible: true,
  size_classification: 'smaller',
  k2_relief_rule: 'eligible',
  issues: [],
  digital_issues: [],
}

function buildAktiebolag(framework: 'k2' | 'k3') {
  const tables = reportBooks('aktiebolag')
  tables.companies = tables.companies.map((row) => ({ ...row, accounting_framework: framework }))
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', OPTIONS)
}

function k3Flags(value: '' | 'true') {
  vi.stubEnv('NEXT_PUBLIC_K3_ARSREDOVISNING_ENABLED', value)
  vi.stubEnv('NEXT_PUBLIC_K3_IXBRL_ENABLED', value)
}

describe('the gate matrix: the K3 flags, the company switch and the framework', () => {
  describe.each([
    ['off', ''],
    ['on', 'true'],
  ] as const)('K3 flags %s', (flags, value) => {
    describe.each([
      ['names', true],
      ['does not name', false],
    ] as const)('the switch %s the company', (_label, named) => {
      it.each(['k2', 'k3'] as const)('%s: paper, lock, the iXBRL document and direct filing', async (framework) => {
        vi.stubEnv('NEXT_PUBLIC_BOLAGSVERKET_FILING_ENABLED', 'true')
        k3Flags(value)
        vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', named ? BOOKS_COMPANY_ID : OTHER)
        const model = await buildAktiebolag(framework)
        const capabilities = getAnnualReportCapabilities(model.entity_type, framework, ELIGIBLE, model.company_id)

        // K3 as if both flags were on, for the company the switch names.
        const released = framework === 'k2' || flags === 'on' || named
        expect(capabilities.paper.enabled).toBe(released)
        // Lock: the release's own blocker, and the report the watermark reads.
        expect(model.validation.issues.map((issue) => issue.code).includes('AR-K3-DRAFT-ONLY')).toBe(!released)
        expect(model.report.k3_release).toBe(framework === 'k3' ? (released ? 'final' : 'review_draft') : undefined)
        // The iXBRL document: built with the model, and offered.
        expect(capabilities.ixbrl_preview.enabled).toBe(released)
        expect(model.ixbrl !== null).toBe(released)

        // Direct filing reads the flags alone, never the switch.
        const files = framework === 'k2' || flags === 'on'
        expect(capabilities.connected_filing.enabled).toBe(files)
        expect(model.eligibility.digital_issues.map((issue) => issue.code).includes('AR-DIGITAL-FRAMEWORK')).toBe(!files)
      })
    })
  })

  it('builds the K3 year of a company the switch does not name exactly as with no company named, flags off and on', async () => {
    for (const value of ['', 'true'] as const) {
      k3Flags(value)
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', '')
      const nobodyNamed = await buildAktiebolag('k3')
      vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', OTHER)
      setCompanyFeatureRows([{ company_id: OTHER, feature_key: 'k3_arsredovisning' }])
      expect(await buildAktiebolag('k3')).toEqual(nobodyNamed)
      resetCompanyFeatureSnapshot()
    }
  })

  it('builds the same K2 report and the same iXBRL bytes whoever the switch names, flags off and on', async () => {
    const baseline = await buildAktiebolag('k2')
    const xhtml = generateIxbrlDocument(baseline.ixbrl!).xhtml
    for (const value of ['', 'true'] as const) {
      for (const list of ['', BOOKS_COMPANY_ID]) {
        k3Flags(value)
        vi.stubEnv('K3_ARSREDOVISNING_COMPANY_IDS', list)
        const model = await buildAktiebolag('k2')
        expect(model).toEqual(baseline)
        expect(generateIxbrlDocument(model.ixbrl!).xhtml).toBe(xhtml)
      }
    }
  })
})
