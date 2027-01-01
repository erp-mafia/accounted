import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/reference-data/hooks', () => ({ useAccounts: () => ({ accounts: [], refresh: async () => {} }) }))
vi.mock('@/components/import/CloseImportedYearsOffer', () => ({ CloseImportedYearsOffer: () => null }))

import { NextIntlClientProvider } from 'next-intl'
import { makeNotice } from '@/lib/import/notices'
import { initialState, type BooksEntry } from '@/lib/onboarding-books/reducer'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import type { BooksCtx } from '../context'
import { InsightPanel } from '../ui/InsightPanel'

const IntlProvider = NextIntlClientProvider as (props: Omit<ComponentProps<typeof NextIntlClientProvider>, 'children'>) => ReturnType<typeof NextIntlClientProvider>

/**
 * A year that opened on other balances than its file, imported in the books
 * act. The import said so in its result, the act dropped it, and the panel
 * said that every year balances and nothing more.
 */
const ctx = {
  state: {
    ...initialState({ hasBooks: false, provider: null } as unknown as BooksEntry),
    importRemarks: [
      { year: '2024', notice: makeNotice('sie_ib_differs_from_file', 'action', { count: 2, amount: '1 000 kr' }) },
      { year: '2025', notice: makeNotice('sie_vouchers_left_out', 'action', { count: 1 }) },
    ],
  },
  findings: {
    books: { entries: 10, periods: [], revenue: null, result: null, periodName: null, overdueInvoices: 0, uncategorizedTransactions: 0, revenueAccountsNeedingVatCode: [] },
  },
  loadingFindings: false,
  loadFindings: async () => null,
  leaveTo: () => {},
} as unknown as BooksCtx

const render = (locale: 'sv' | 'en', summary: boolean) =>
  renderToString(
    createElement(IntlProvider, { locale, messages: locale === 'sv' ? sv : en, timeZone: 'Europe/Stockholm' }, createElement(InsightPanel, { ctx, summary })),
  )

describe('what the imports of the books act found', () => {
  it('stands in the panel, year by year', () => {
    const html = render('sv', false)
    expect(html).toContain('2024: Ingående balans följer föregående års utgående balans och skiljer sig från filen på 2 konton')
    expect(html).toContain('2025: 1 verifikat i filen lästes inte in: det går inte ihop')
    expect(render('en', false)).toContain('2025: 1 voucher in the file was not imported: it does not balance')
  })

  it('is counted on the line under the theater', () => {
    expect(render('sv', true)).toContain('2 saker att titta på')
  })

  it('is kept by every step that waits for an import', () => {
    const step = (name: string) => readFileSync(join(__dirname, '..', 'steps', name), 'utf8')
    for (const name of ['SieStep.tsx', 'ResumeStep.tsx']) {
      expect(step(name)).toContain("dispatch({ type: 'IMPORT_REMARKS', remarks: importRemarks(result) })")
    }
    expect(step('ProviderStep.tsx')).toContain("dispatch({ type: 'IMPORT_REMARKS', remarks: result.remarks ?? [] })")
  })
})
