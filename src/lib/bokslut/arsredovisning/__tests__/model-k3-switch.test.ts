/**
 * The canonical model asks the company's own K3 switch (k3-release.ts) the
 * two things it decides for a K3 year: whether the report is released
 * (k3_release) and whether its K3 iXBRL input is built. Over the in-memory
 * ledger, with the aktiebolag's books on K3 and both K3 release flags off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks, type BooksForm } from '@/tests/fixtures/report-books'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { K3_AB_RISBS_2021_10_31 } from '@/lib/bokslut/ixbrl/taxonomy/entry-points'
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
