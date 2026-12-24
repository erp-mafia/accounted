/**
 * K3's size class against the previous year as the books hold it, over the
 * in-memory ledger: build-data.ts finds a previous year that holds no
 * bookkeeping or whose figures cannot be read, and eligibility.ts asks
 * instead of reading its 0 kr as the year's figures (ÅRL 1 kap. 3 §: each of
 * the two latest räkenskapsår). K2 asks only when they decide the class
 * (size-class-unknown-figures.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLedgerFakeDb, type LedgerRow } from '@/tests/ledger-fake-db'
import { BOOKS_COMPANY_ID, reportBooks } from '@/tests/fixtures/report-books'
import { buildCanonicalAnnualReport } from '../model'

const OPTIONS = { generatedAt: '2026-02-01T10:00:00.000Z', todayIso: '2026-02-01' }

type Tables = Record<string, LedgerRow[]>

/** The 2025 report under K3, chosen for the year. */
function k3(tables: Tables): Tables {
  return {
    ...tables,
    fiscal_period_frameworks: [
      { company_id: BOOKS_COMPANY_ID, fiscal_period_id: 'fp-2025', framework: 'k3', source: 'election' },
    ],
  }
}

/** 2024 is in Accounted but holds no bookkeeping. */
function empty2024(tables: Tables): Tables {
  const ids = new Set(tables.journal_entries.filter((e) => e.fiscal_period_id === 'fp-2024').map((e) => e.id))
  return {
    ...tables,
    journal_entries: tables.journal_entries.filter((e) => !ids.has(e.id)),
    journal_entry_lines: tables.journal_entry_lines.filter((l) => !ids.has(l.journal_entry_id as string)),
  }
}

async function build(tables: Tables, options: { unreadable2024?: boolean } = {}) {
  const db = createLedgerFakeDb({ companyId: BOOKS_COMPANY_ID, tables })
  if (options.unreadable2024) {
    const rpc = db.supabase.rpc.getMockImplementation()!
    db.supabase.rpc.mockImplementation((name: string, args: Record<string, unknown> = {}) =>
      name === 'get_trial_balance_aggregates' && args.p_fiscal_period_id === 'fp-2024'
        ? Promise.resolve({ data: null, error: { message: 'canceling statement due to statement timeout' } })
        : rpc(name, args),
    )
  }
  return buildCanonicalAnnualReport(db.supabase as never, BOOKS_COMPANY_ID, 'fp-2025', { ...OPTIONS, stage: 'draft' })
}

const sizeIssue = (model: Awaited<ReturnType<typeof build>>) =>
  model.validation.issues.find((issue) => issue.code === 'AR-K3-SIZE-UNKNOWN')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-02-01T10:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
})

describe("K3's size class and the previous year in the books", () => {
  it('classifies from both years when 2024 is booked', async () => {
    const model = await build(k3(reportBooks('aktiebolag')))
    expect(model.report.accounting_framework).toBe('k3')
    expect(model.eligibility.size_classification).toBe('smaller')
    expect(sizeIssue(model)).toBeUndefined()
    expect(model.report.k3_previous_year?.figures_gap).toBeNull()
  })

  it('asks when 2024 is in Accounted but holds no bookkeeping', async () => {
    const model = await build(k3(empty2024(reportBooks('aktiebolag'))))
    // The comparison year is there, its column reads 0 kr.
    expect(model.report.previous_period?.name).toBe('2024')
    expect(model.eligibility.size_classification).toBe('unknown')
    expect(sizeIssue(model)?.message).toMatch(/^Föregående räkenskapsår saknar bokföring i Accounted/)
    // Steg 1 offers the SIE import for it (flow/company-questions.ts, sieImportSettlesSize).
    expect(model.report.k3_previous_year?.figures_gap).toBe('empty')
  })

  it('says to reload the page when the figures of 2024 cannot be read', async () => {
    const model = await build(k3(reportBooks('aktiebolag')), { unreadable2024: true })
    expect(model.report.previous_period).toBeNull()
    expect(model.eligibility.size_classification).toBe('unknown')
    expect(sizeIssue(model)?.message).toMatch(/^Föregående räkenskapsårs siffror kunde inte läsas/)
    expect(sizeIssue(model)?.remediation).toBe('Ladda om sidan så läses siffrorna igen. Kontakta supporten om felet kvarstår.')
    expect(model.report.k3_previous_year?.figures_gap).toBe('unreadable')
  })

  it('leaves a small K2 year with an empty 2024 a mindre företag', async () => {
    const model = await build(empty2024(reportBooks('aktiebolag')))
    expect(model.report.accounting_framework).toBe('k2')
    expect(model.eligibility.size_classification).toBe('smaller')
  })
})
