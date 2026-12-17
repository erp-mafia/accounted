import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useSourceTypeLabels } from '@/components/bookkeeping/JournalEntryStatusBadge'
import JournalRegisterView from '@/components/reports/lazy-views/JournalRegisterView'
import { JOURNAL_ENTRY_SOURCE_TYPES } from '@/lib/bookkeeping/journal-entry-source-types'
import { SOURCE_TYPE_LABELS_SV } from '@/lib/reports/systemdokumentation'
import { renderInLocale, visibleText } from '@/tests/i18n-render'

const register = vi.hoisted(() => ({ sourceTypes: [] as readonly string[] }))

// The register reads its pages in an effect, which a server render never runs.
vi.mock('@/lib/hooks/use-report-pages', () => ({
  useReportPages: () => ({
    pages: [{
      entries: register.sourceTypes.map((source_type, i) => ({
        voucher_series: 'A', voucher_number: i + 1, date: '2026-01-31', description: 'Testverifikat',
        source_type, status: 'posted', lines: [], total_debit: 100, total_credit: 100,
      })),
      next: null,
      totals: { total_entries: register.sourceTypes.length, total_debit: 100, total_credit: 100, period: { start: '2026-01-01', end: '2026-12-31' } },
    }],
    loading: false, error: null, hasMore: false, loadMore: () => {}, retry: () => {},
  }),
}))

/**
 * The verifikat page and the register (Grundbok) name how a verifikat came
 * about. Nineteen source types had no name and showed their code, such as
 * "expense_claim", and the register showed the code for every type.
 */
const Labels = () => JSON.stringify(useSourceTypeLabels())
const labelsIn = (locale: 'sv' | 'en') => JSON.parse(visibleText(renderInLocale(createElement(Labels), locale)).join('')) as Record<string, string>

describe.each(['sv', 'en'] as const)('the name of every source type (%s)', (locale) => {
  const labels = () => labelsIn(locale)

  it('exists, and is never the code', () => {
    const named = labels()
    const unnamed = JOURNAL_ENTRY_SOURCE_TYPES.filter((type) => !named[type] || named[type].includes('_'))
    expect(unnamed).toEqual([])
  })

  it('is what the register shows in its Typ column', () => {
    register.sourceTypes = JOURNAL_ENTRY_SOURCE_TYPES
    const shown = visibleText(renderInLocale(createElement(JournalRegisterView, { periodId: 'period-1' }), locale))
    expect(shown.filter((text) => (JOURNAL_ENTRY_SOURCE_TYPES as readonly string[]).includes(text))).toEqual([])
    expect(shown).toEqual(expect.arrayContaining(Object.values(labels())))
  })
})

describe('the name in systemdokumentationen and behandlingshistoriken', () => {
  // The app has shorter words for these.
  const WORDED_FOR_THE_DOCUMENTS = ['manual', 'invoice_created', 'invoice_paid', 'credit_note', 'customer_loss', 'rot_rut_reclassification']

  it('is the one the app shows', () => {
    const shown = labelsIn('sv')
    const other = JOURNAL_ENTRY_SOURCE_TYPES.filter((type) => shown[type] !== SOURCE_TYPE_LABELS_SV[type])
    expect([...other].sort()).toEqual([...WORDED_FOR_THE_DOCUMENTS].sort())
  })
})
