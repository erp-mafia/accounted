/**
 * The review step of an SIE import into a year that opens on last year's
 * closing balance: what it says is booked, when it asks about the difference
 * from the file's #IB, and what an answer sends. The verifikat is booked from
 * that answer alone, so nothing starts without one and nothing but the rows
 * on screen is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ComponentProps } from 'react'
import { control, drawn, press, textOf, type Page } from '@/tests/drawn'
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
/** The posted opening-balance verifikat of the file's year, or how far the read of them came. */
const books = vi.hoisted(() => ({ openingBalances: [] as object[] | 'unread' | 'failed' }))
vi.mock('@/lib/supabase/client', () => {
  // A row has the columns that were asked for, as in the database.
  const answering = (data: object[] | 'unread' | 'failed', columns: string[] = []): object => {
    const rows = Array.isArray(data) ? data.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => columns.includes(column)))) : []
    const answer = data === 'unread' ? new Promise(() => {})
      : Promise.resolve(data === 'failed' ? { data: null, error: { message: 'no answer' } } : { data: rows, error: null })
    const query: object = new Proxy({}, { get: (_, key) => (key === 'then' ? answer.then.bind(answer)
      : key === 'select' ? (asked: string) => answering(data, asked.split(', ')) : () => query) })
    return query
  }
  return { createClient: () => ({ from: (table: string) => answering(table === 'journal_entries' ? books.openingBalances : []) }) }
})

import type { ImportPreview, OpeningBalanceContinuity } from '@/lib/import/types'
import ImportReviewStep from '../ImportReviewStep'
import SIEPreviewStep from '../SIEPreviewStep'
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

type Seen = Pick<ComponentProps<typeof ImportReviewStep>, 'differencesSeen' | 'onDifferencesSeen'>
const execute = vi.fn()
let pages: Page[] = []
async function review(continuity: OpeningBalanceContinuity | undefined, props: Partial<ComponentProps<typeof ImportReviewStep>> = {}) {
  const base = { preview: preview(continuity), mappings: [], onExecute: execute, onBack: () => {}, isLoading: false, ...props }
  /** The wizard keeps what is acknowledged, for the preview and this step alike. */
  const Wizard = ({ differencesSeen = false, ...step }: Partial<Seen> & Omit<ComponentProps<typeof ImportReviewStep>, keyof Seen>) => {
    const [seen, setSeen] = useState(differencesSeen)
    return ImportReviewStep({ ...step, differencesSeen: seen, onDifferencesSeen: setSeen })
  }
  const page = await renderHook(Wizard, base)
  pages.push(page)
  const question = () => drawn(page.current).find((el) => el.type === OpeningDifferenceQuestion)?.props
  const start = () => control(page, 'start_import').props
  const shown = (type: unknown) => drawn(page.current).find((el) => el.type === type)?.props
  return {
    page,
    question,
    /** Why it is not asked, and the accounts it is about. */
    notAsked: () => ({ reason: shown(OpeningDifferenceReason), rows: shown(OpeningBalanceDifferencesTable)?.rows }),
    /** What is read under those accounts. */
    reasonsRead: async () => {
      const reason = await renderHook(OpeningDifferenceReason, shown(OpeningDifferenceReason) as ComponentProps<typeof OpeningDifferenceReason>)
      pages.push(reason)
      return drawn(reason.current).filter((el) => el.type === 'p').map(textOf)
    },
    startHeld: () => start().disabled as boolean,
    /** The box to tick about the accounts that differ, when there is one. */
    toTick: () => drawn(page.current).find((el) => el.type === 'label' && textOf(el).includes('ib_continuity_ack')),
    tick: (on: boolean) => page.act(() => drawn(drawn(page.current).find((el) => el.type === 'label' && textOf(el).includes('ib_continuity_ack')))
      .find((el) => el.props.onCheckedChange)!.props.onCheckedChange(on)),
    ticked: () => drawn(drawn(page.current).find((el) => el.type === 'label' && textOf(el).includes('ib_continuity_ack')))
      .find((el) => el.props.onCheckedChange)!.props.checked as boolean,
    switchOf: (id: string) => control(page, id, 0, 'onCheckedChange').props as { checked: boolean; disabled: boolean },
    flip: (id: string, on: boolean) => page.act(() => control(page, id, 0, 'onCheckedChange').props.onCheckedChange(on)),
    openingBalancesSwitch: () => control(page, 'import-opening-balances', 0, 'onCheckedChange').props as { checked: boolean; disabled: boolean },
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
    picksSeries: (id = 'opening-balance-series') => drawn(page.current).some((el) => el.props.id === id),
  }
}

beforeEach(() => execute.mockClear())
afterEach(async () => {
  for (const page of pages) await page.unmount()
  pages = []
  books.openingBalances = []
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
      const step = await review(continuity, { differencesSeen: true })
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

  it.each(['difference', 'opening_balance'] as const)(
    'starts such a replacement only once its accounts are acknowledged here (the replaced import booked: %s)', async (bookedByReplacedImport) => {
      const booked = carried({ booking: 'finished_year', bookedByReplacedImport })
      const replacing = { preview: preview(booked), comparisonHolds: true, appending: false, replacingImportId: 'import-1' }
      const step = await review(booked, { comparisonHolds: false, appending: true })
      expect(step.toTick()).toBeUndefined()
      expect(step.startHeld()).toBe(false)

      await step.again(replacing)
      expect(step.startHeld()).toBe(true)
      await step.tick(true)
      expect(step.startHeld()).toBe(false)
      await step.tick(false)
      expect(step.startHeld()).toBe(true)
      // What the replaced import had booked goes with it, also when none of the file's opening balance is wanted.
      await step.switchOpeningBalances(false)
      expect(step.notAsked()).toMatchObject({ rows: { length: differences.length } })
      expect(step.startHeld()).toBe(true)
      await step.tick(true)
      expect(step.startHeld()).toBe(false)
    })

  it('says why it shows the accounts also when the opening balance is left out: the verifikat the replaced import had booked goes with it', async () => {
    const step = await review(carried({ bookedByReplacedImport: 'difference' }), { replacingImportId: 'import-1' })
    expect(step.question()).toBeDefined()
    await step.switchOpeningBalances(false)
    expect(step.startHeld()).toBe(true)
    expect(await step.reasonsRead()).toEqual(['ib_difference_goes_with_replaced'])
  })

  it('is acknowledged in the preview with a box of the same kind', async () => {
    const onDifferencesSeen = vi.fn()
    const page = await renderHook(SIEPreviewStep, {
      preview: preview(carried({ booking: 'finished_year' })), issues: [], missingAccounts: [], onCreateAccounts: async () => {},
      isCreatingAccounts: false, onContinue: () => {}, onBack: () => {}, differencesSeen: false, onDifferencesSeen,
    })
    pages.push(page)
    const box = () => drawn(drawn(page.current).find((el) => el.type === 'label' && textOf(el).includes('ib_continuity_ack')))
      .find((el) => el.props.onCheckedChange)!
    for (const on of [true, false]) await page.act(() => box().props.onCheckedChange(on))
    expect(onDifferencesSeen.mock.calls).toEqual([[true], [false]])
  })

  it('opens the guide from the preview of a year with nothing before it', async () => {
    const opened = vi.fn()
    const page = await renderHook(SIEPreviewStep, {
      preview: preview(carried({ opensOnZero: true, booking: 'no_earlier_books' })), issues: [], missingAccounts: [], onCreateAccounts: async () => {},
      isCreatingAccounts: false, onContinue: () => {}, onBack: () => {}, differencesSeen: false, onDifferencesSeen: () => {},
      onOpenManualOpeningBalances: opened,
    })
    pages.push(page)
    await press(page, 'manual_opening_balances')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('holds for accounts that are not acknowledged, and for none that are since the preview', async () => {
    const unseen = await review(carried({ booking: 'finished_year' }))
    expect([unseen.ticked(), unseen.startHeld()]).toEqual([false, true])
    const seen = await review(carried({ booking: 'finished_year' }), { differencesSeen: true })
    expect([seen.ticked(), seen.startHeld()]).toEqual([true, false])
    expect(seen.notAsked()).toMatchObject({ rows: { length: differences.length } })
  })

  it('tells no accounts when none of the file\'s opening balance is wanted in a year with no import to replace', async () => {
    const step = await review(carried({ booking: 'finished_year' }))
    await step.switchOpeningBalances(false)
    expect(step.notAsked()).toEqual({})
    expect(step.startHeld()).toBe(false)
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

  it('says that 2099 evens out an opening balance that does not balance only where the import books it', async () => {
    const nothingElse = carried({ carriedForward: false, booking: undefined, differences: [] })
    const unbalanced = (continuity: OpeningBalanceContinuity) =>
      ({ preview: { ...preview(continuity), trialBalance: { totalDebit: 700.7, totalCredit: 600, isBalanced: false } } })
    const noted = (step: { page: Page }) => textOf(step.page.current).includes('imbalance_note')
    const first = await review(undefined, unbalanced(nothingElse))
    expect(noted(first)).toBe(true)
    await first.switchOpeningBalances(false)
    expect(noted(first)).toBe(false)
    expect(noted(await review(undefined, unbalanced(carried({ booking: 'unbalanced' }))))).toBe(false)
    expect(noted(await review(undefined, { ...unbalanced(nothingElse), comparisonHolds: false, appending: true }))).toBe(false)
  })

  it.each([
    ['its opening balance is not booked', { booking: 'no_earlier_books' }, 14],
    ['it is, as an ordinary verifikat', { booking: 'already_moved', movedBy: { voucher: 'A7', date: '2026-01-01' } }, 14],
    ['the file opens on zero too', { booking: undefined, differences: [] }, 0],
  ] as const)('says that a year with nothing before it opens on zero: %s', async (_what, found, count) => {
    const step = await review(carried({ opensOnZero: true, ...found, differences: 'differences' in found ? [] : differences }))
    expect(step.said()).toEqual(everywhere(`ib_review_opens_on_zero {"count":${count}}`))
    expect(step.picksSeries()).toBe(false)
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

  it.each([['other verifikat in the year', carried({ booking: 'finished_year', bookedByReplacedImport: 'opening_balance' })],
    ['nothing else in the year', carried({ carriedForward: false, booking: undefined, differences: [] })]])(
    'books none of a file that is added, and names the verifikat the year opens on: %s', async (_what, continuity) => {
      books.openingBalances = [{ import_batch_id: 'import-1', voucher_series: 'M', voucher_number: 1 }]
      const step = await review(continuity, { comparisonHolds: false, appending: true })
      expect(step.said()).toEqual(everywhere('ib_review_booked {"voucher":"M1","count":0}'))
      expect(textOf(step.page.current)).not.toContain('ib_exists_hint')
      expect(step.openingBalancesSwitch()).toMatchObject({ checked: false, disabled: true })
      expect(step.picksSeries()).toBe(false)
      expect((await step.begin()).importOpeningBalances).toBe(false)
    })

  // The comparison is made as if the file replaced the year's import, so it does not say what the year opens on with that one in it.
  it.each([
    ['last year\'s closing balance', carried({ booking: undefined, differences: [] })],
    ['what an earlier year has, which the comparison did not look for', carried({ carriedForward: false, booking: undefined, differences: [] })],
    ['zero', carried({ opensOnZero: true, booking: 'no_earlier_books' })],
    ['a balance that could not be compared', undefined],
  ])('books none of a file that is added to a year without a verifikat of its own, whatever that opens on: %s', async (_what, continuity) => {
    const step = await review(continuity, { comparisonHolds: false, appending: true })
    expect(step.said()).toEqual(everywhere('ib_review_added'))
    expect(step.openingBalancesSwitch()).toMatchObject({ checked: false, disabled: true })
    expect(step.picksSeries()).toBe(false)
  })

  it('names every verifikat when the year a file is added to has several', async () => {
    books.openingBalances = [{ import_batch_id: 'import-1', voucher_series: 'M', voucher_number: 1 }, { import_batch_id: null, voucher_series: 'A', voucher_number: 7 }]
    const step = await review(carried(), { comparisonHolds: false, appending: true })
    expect(step.said()).toEqual(everywhere('ib_review_booked {"voucher":"M1, A7","count":0}'))
  })

  it.each(['unread', 'failed'] as const)('says nothing of what that year opens on while it is not known: %s', async (read) => {
    books.openingBalances = read
    const failure = vi.spyOn(console, 'error').mockImplementation(() => {})
    const step = await review(carried(), { comparisonHolds: false, appending: true })
    expect(step.said()).toEqual([])
    // Nor an empty point in the list of what the import does.
    expect(drawn(step.page.current).filter((el) => el.type === 'p').map(textOf).filter((text) => /^\d\./.test(text)).map((text) => text.slice(0, 2)))
      .toEqual(['1.', '2.', '4.', '5.'])
    expect(step.openingBalancesSwitch()).toMatchObject({ checked: false, disabled: true })
    expect(failure).toHaveBeenCalledTimes(read === 'failed' ? 1 : 0)
    failure.mockRestore()
  })

  it('counts the year\'s own verifikat when the import is replaced, but for the one that goes with it', async () => {
    books.openingBalances = [{ import_batch_id: 'import-1', voucher_series: 'M', voucher_number: 1 }]
    const step = await review(carried(), { replacingImportId: 'import-1' })
    expect(step.openingBalancesSwitch()).toMatchObject({ checked: true, disabled: false })
    await step.again({ replacingImportId: 'import-2' })
    expect(step.openingBalancesSwitch()).toMatchObject({ checked: false, disabled: false })
    expect(textOf(step.page.current)).toContain('ib_exists_hint')
  })

  it('counts no accounts of a comparison that is not this import\'s', async () => {
    const step = await review(carried(), { comparisonHolds: false })
    expect(step.said()).toEqual(everywhere('ib_review_carried {"count":0}'))
  })
})

describe('the settings of a file that is added to an imported year', () => {
  const SWITCHES = ['create-fiscal-period', 'import-opening-balances', 'import-transactions', 'update-account-names']
  const shown = (step: Awaited<ReturnType<typeof review>>) => SWITCHES.map((id) => [step.switchOf(id).checked, step.switchOf(id).disabled])

  it('are what such an import does, and nothing that can be chosen or that was chosen for a replacement', async () => {
    const step = await review(carried({ booking: 'finished_year' }), { differencesSeen: true })
    expect(shown(step)).toEqual([[true, false], [true, false], [true, false], [true, false]])
    for (const id of SWITCHES) await step.flip(id, false)
    expect(shown(step)).toEqual([[false, false], [false, false], [false, false], [false, false]])

    await step.again({ appending: true, comparisonHolds: false })
    expect(shown(step)).toEqual([[false, true], [false, true], [true, true], [false, true]])
    // The plan above the step says which series its verifikat go in.
    expect(step.picksSeries('voucher-series')).toBe(false)
    expect(step.switchOf('mark-no-doc-required').disabled).toBe(false)
    expect(await step.begin()).toMatchObject({ createFiscalPeriod: false, importOpeningBalances: false, importTransactions: true, updateAccountNames: false })

    await step.again({})
    expect(shown(step)).toEqual([[false, false], [false, false], [false, false], [false, false]])
  })
})
