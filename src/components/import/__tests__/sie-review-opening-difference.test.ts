/**
 * The review step of an SIE import into a year that opens on last year's
 * closing balance: what it says is booked, when it asks about the difference
 * from the file's #IB, and what an answer sends. The verifikat is booked from
 * that answer alone, so nothing starts without one and nothing but the rows
 * on screen is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { control, drawn, textOf, type Page } from '@/tests/drawn'
import { renderHook } from '@/tests/render-hook'

vi.mock('next-intl', () => {
  // The key and its values stand for the text.
  const t = (key: string, values?: object) => (values ? `${key} ${JSON.stringify(values)}` : key)
  return { useTranslations: () => t, useLocale: () => 'sv' }
})
vi.mock('@/contexts/CompanyContext', () => ({ useCompany: () => ({ company: { id: 'company-1' } }) }))
vi.mock('@/lib/hooks/use-can-write', () => ({ useCanWrite: () => ({ canWrite: true }) }))
vi.mock('@/lib/hooks/use-unsaved-changes', () => ({ useUnsavedChanges: () => {} }))
vi.mock('@/lib/reference-data/hooks', () => ({ useCompanySettings: () => ({ settings: null }) }))
vi.mock('@/lib/supabase/client', () => {
  const none = Promise.resolve({ data: [], error: null })
  const query: object = new Proxy({}, { get: (_, key) => (key === 'then' ? none.then.bind(none) : () => query) })
  return { createClient: () => ({ from: () => query }) }
})

import type { ImportPreview, OpeningBalanceContinuity } from '@/lib/import/types'
import ImportReviewStep from '../ImportReviewStep'
import { OpeningBalanceDifferencesTable } from '../OpeningBalanceDifferencesTable'
import { OpeningDifferenceQuestion } from '../OpeningDifferenceQuestion'
import { OpeningDifferenceReason } from '../OpeningDifferenceReason'

/** More rows than a table shows before it counts the rest. */
const differences = Array.from({ length: 14 }, (_, i) => ({
  account: String(2310 + i), file: i % 2 ? -100.1 : 0, books: i % 2 ? 0 : -100.1, difference: i % 2 ? 100.1 : -100.1,
}))
const carried = (overrides: Partial<OpeningBalanceContinuity> = {}): OpeningBalanceContinuity =>
  ({ carriedForward: true, booking: 'offered', differences, sourceEdits: [], missingYears: [], noVouchers: false, ...overrides })
const preview = (continuity?: OpeningBalanceContinuity): ImportPreview => ({
  companyName: 'Exempel AB', orgNumber: null, fiscalYearStart: '2026-01-01', fiscalYearEnd: '2026-12-31',
  accountCount: 40, voucherCount: 12, transactionLineCount: 40, openingBalanceTotal: 700.7,
  trialBalance: { totalDebit: 700.7, totalCredit: 700.7, isBalanced: true },
  mappingStatus: { total: 40, mapped: 40, unmapped: 0, lowConfidence: 0 },
  excludedSystemAccounts: [], issues: [], openingBalanceContinuity: continuity,
})

const execute = vi.fn()
let pages: Page[] = []
async function review(continuity: OpeningBalanceContinuity | undefined, props: Partial<ComponentProps<typeof ImportReviewStep>> = {}) {
  const base = { preview: preview(continuity), mappings: [], onExecute: execute, onBack: () => {}, isLoading: false, ...props }
  const page = await renderHook(ImportReviewStep, base)
  pages.push(page)
  const question = () => drawn(page.current).find((el) => el.type === OpeningDifferenceQuestion)?.props
  const start = () => control(page, 'start_import').props
  const shown = (type: unknown) => drawn(page.current).find((el) => el.type === type)?.props
  return {
    page,
    question,
    /** Why it is not asked, and the accounts it is about. */
    notAsked: () => ({ reason: shown(OpeningDifferenceReason), rows: shown(OpeningBalanceDifferencesTable)?.rows }),
    startHeld: () => start().disabled as boolean,
    answer: (choice: 'keep' | 'book') => page.act(() => question()!.onChoose(choice)),
    switchOpeningBalances: (on: boolean) => page.act(() => control(page, 'import-opening-balances', 0, 'onCheckedChange').props.onCheckedChange(on)),
    begin: async () => {
      await page.act(() => start().onClick())
      return execute.mock.lastCall![0] as Record<string, unknown>
    },
    again: (changed: Partial<ComponentProps<typeof ImportReviewStep>>) => page.render({ ...base, ...changed }),
    /** Every line that says what happens to the opening balance: beside the switch and in the summary. */
    said: () => drawn(page.current).filter((el) => el.type === 'p').map((el) => textOf(el.props.children))
      .map((text) => text.replace(/^3\./, '')).filter((text) => /opening_balances|^ib_(review|difference)/.test(text)),
    picksSeries: () => drawn(page.current).some((el) => el.props.id === 'opening-balance-series'),
  }
}

beforeEach(() => execute.mockClear())
afterEach(async () => {
  for (const page of pages) await page.unmount()
  pages = []
  vi.unstubAllGlobals()
})

describe('asking about the difference', () => {
  it('waits for an answer, and "book" sends every row that was on screen', async () => {
    const step = await review(carried())
    expect(step.question()).toMatchObject({ differences, date: '2026-01-01', choice: null })
    expect(step.startHeld()).toBe(true)
    await step.answer('book')
    expect(step.question()!.choice).toBe('book')
    expect(step.startHeld()).toBe(false)
    expect((await step.begin()).bookOpeningBalanceDifference)
      .toEqual(differences.map(({ account, difference }) => ({ account, difference })))
  })

  it('"keep" sends no list', async () => {
    const step = await review(carried())
    await step.answer('keep')
    expect(step.startHeld()).toBe(false)
    const sent = await step.begin()
    expect(sent.importOpeningBalances).toBe(true)
    expect(sent).not.toHaveProperty('bookOpeningBalanceDifference')
  })

  it('each answer is the one it is labelled with', async () => {
    const chosen = vi.fn()
    const page = await renderHook(OpeningDifferenceQuestion, { differences, date: '2026-01-01', choice: null, onChoose: chosen })
    pages.push(page)
    const answers = drawn(page.current).filter((el) => el.type === 'label')
    for (const label of answers) {
      await page.act(() => drawn(label).find((el) => el.type === 'input')!.props.onChange())
      expect(textOf(label)).toMatch(new RegExp(`^ib_difference_${chosen.mock.lastCall![0]}`))
    }
    expect(chosen.mock.calls).toEqual([['keep'], ['book']])
  })

  it('asks again when the comparison has been read again', async () => {
    const step = await review(carried())
    await step.answer('book')
    const reread = carried({ differences: differences.slice(0, 2) })
    await step.again({ preview: preview(reread) })
    expect(step.question()).toMatchObject({ differences: reread.differences, choice: null })
    expect(step.startHeld()).toBe(true)
  })

  it('does not ask, or book, when the file\'s opening balance is left out', async () => {
    const step = await review(carried())
    await step.answer('book')
    await step.switchOpeningBalances(false)
    expect(step.question()).toBeUndefined()
    expect(step.notAsked()).toEqual({})
    expect(step.startHeld()).toBe(false)
    expect(await step.begin()).not.toHaveProperty('bookOpeningBalanceDifference')
  })

  it('does not ask about a comparison that is not this import\'s', async () => {
    const step = await review(carried(), { comparisonHolds: false })
    expect(step.question()).toBeUndefined()
    expect(step.notAsked()).toEqual({})
    expect(step.startHeld()).toBe(false)
    expect(await step.begin()).not.toHaveProperty('bookOpeningBalanceDifference')
  })

  it.each(['missing_year', 'finished_year', 'last_year_differs', 'not_a_split', 'declared_accounts', 'already_moved', 'locked', 'result_transfer'] as const)(
    'does not ask about one the import cannot book, and says which accounts and why: %s', async (booking) => {
      const continuity = carried({ booking })
      const step = await review(continuity)
      expect(step.question()).toBeUndefined()
      expect(step.startHeld()).toBe(false)
      expect(step.notAsked()).toMatchObject({ reason: { continuity, yearStart: '2026-01-01' }, rows: { length: differences.length } })
    })

  it('says it when the year is replaced instead of added to: the preview had no difference to show', async () => {
    const booked = carried({ booking: 'last_year_differs', bookedByReplacedImport: 'difference' })
    const step = await review(booked, { comparisonHolds: false })
    expect(step.notAsked()).toEqual({})
    await step.again({ preview: preview(booked), comparisonHolds: true })
    expect(step.notAsked()).toMatchObject({ reason: { continuity: booked }, rows: { length: differences.length } })
  })
})

describe('what the review says about the opening balance', () => {
  const everywhere = (text: string) => [text, text]

  it('books the file\'s own in a year with nothing before it', async () => {
    for (const continuity of [undefined, carried({ carriedForward: false, booking: undefined, differences: [] })]) {
      const step = await review(continuity)
      expect(step.said()).toEqual(['what_opening_balances', expect.stringMatching(/^opening_balances_hint /)])
      expect(step.picksSeries()).toBe(true)
    }
  })

  it('books none of it in a year that carries last year forward, until the difference is chosen', async () => {
    const step = await review(carried())
    expect(step.said()).toEqual(everywhere('ib_review_carried {"count":14}'))
    expect(step.picksSeries()).toBe(false)
    await step.answer('keep')
    expect(step.said()).toEqual(everywhere('ib_review_carried {"count":14}'))
    expect(step.picksSeries()).toBe(false)
    await step.answer('book')
    expect(step.said()).toEqual(everywhere('ib_difference_review {"date":"2026-01-01"}'))
    // The verifikat goes in the series picked for the opening balance.
    expect(step.picksSeries()).toBe(true)
  })

  it('names the year\'s own opening balance when it has one', async () => {
    const step = await review(carried({ booking: 'own_opening_balance', bookedOpeningBalance: { entryId: 'e1', voucher: 'M1' } }))
    expect(step.said()).toEqual(everywhere('ib_review_booked {"voucher":"M1","count":14}'))
  })

  it('says that a file without an opening balance has none, and asks nothing about it', async () => {
    const step = await review(undefined, { preview: { ...preview(carried()), openingBalanceTotal: 0 } })
    expect(step.said()).toEqual(everywhere('no_opening_balances'))
    expect(step.question()).toBeUndefined()
    expect(step.startHeld()).toBe(false)
  })

  it('counts no accounts of a comparison that is not this import\'s', async () => {
    const step = await review(carried(), { comparisonHolds: false })
    expect(step.said()).toEqual(everywhere('ib_review_carried {"count":0}'))
  })
})
