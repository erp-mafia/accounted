import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { steps, clock } = vi.hoisted(() => ({ steps: { transfer: vi.fn() }, clock: { today: '' } }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => clock.today,
}))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
vi.mock('@/lib/posting/port', () => ({ postingPort: { recordEvent: vi.fn() } }))
vi.mock('@/lib/tax/deadline-generator', () => ({ alignYearlyVatDeadlinesWithBooks: vi.fn() }))
vi.mock('../sie-post-import-sweep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-post-import-sweep')>()), sweepBankRowsAfterSIEImport: vi.fn(),
}))
vi.mock('../sie-import-learning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-import-learning')>()),
  diagnoseUntransferredResults: vi.fn(async () => ({ results: [], warnings: [], notices: [] })), learnFromCompletedSIEImport: vi.fn(),
}))
// The omföring of last year's result has its own tests; here it is only told what is left for it.
vi.mock('../sie-result-transfer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-result-transfer')>()), bookFileResultTransfer: steps.transfer,
}))

import { carriedBooks, COMPANY, sieFile } from './carried-books'
import { readSIEFileOpeningBalance } from '../opening-balance/sie-file'
import { continuityWarnings, findOutdatedOpeningDifferences } from '../sie-continuity'
import { diagnoseUntransferredResults } from '../sie-import-learning'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

/**
 * The difference from a file's #IB, followed through the books: what the import
 * offers to book, what the job books, and what the accounts then hold. A year
 * is imported by the real worker against rows in memory (carried-books.ts).
 */

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  steps.transfer.mockResolvedValue(null)
  // 2024 has ended, and is still being worked on (core/bookkeeping/year-still-worked-on.ts).
  clock.today = '2025-02-15'
})
afterEach(() => vi.unstubAllEnvs())

// 2023 ends with a loan of 1000 on 2350. The source system opens 2024 with it
// split over the instalments: 600 there, 300 on 2390 and 100 on 2391.
const LAST_YEAR = { 1930: 1700, 2081: -500, 2099: -200, 2350: -1000 }
const SPLIT = { 1930: 1700, 2081: -500, 2099: -200, 2350: -600, 2390: -300, 2391: -100 }

function booksWith2023() {
  const books = carriedBooks()
  books.year(2023)
  books.post('2023-06-30', LAST_YEAR)
  return books
}

describe('a year with verifikat of its own already, and nothing booked before it', () => {
  const YEAR = { start: '2024-01-01', end: '2024-12-31' }
  function firstYear() {
    const books = carriedBooks()
    books.year(2024)
    books.post('2024-01-05', { 1930: 5, 3001: -5 })
    return books
  }

  it('opens on zero: said before the import and after it, with what to do, and never as last year\'s closing balance', async () => {
    const books = firstYear()
    const shown = await books.shown(sieFile(2024, SPLIT))
    expect(shown).toMatchObject({ carriedForward: true, opensOnZero: true, booking: 'no_earlier_books', differences: { length: 6 } })
    const { state, result } = await books.import(sieFile(2024, SPLIT))
    expect(state).toBe('completed')
    expect(books.opens(2024)).toEqual({})
    expect(result!.notices).toEqual([{ code: 'sie_ib_opens_on_zero', severity: 'action', params: { count: 6 } }])
    expect(result!.details).toMatchObject({ openingBalanceSkipped: 'nothing_before', openingBalanceDifferences: { length: 6 } })
    for (const told of [continuityWarnings(shown!, YEAR), result!.warnings]) {
      expect(told).toHaveLength(1)
      expect(told[0]).toMatch(
        /bokför.{0,4}s inte.*inga saldon från tidigare år, så året öppnar på noll.*Bokför årets ingående balans.*om den inte redan är bokförd\.$/)
      expect(told[0]).not.toContain('föregående års')
    }
  })

  // The advice would have it booked twice.
  it.each<[string, (books: ReturnType<typeof carriedBooks>) => unknown]>([
    ['typed as an ordinary verifikat', (books) => books.post('2024-01-01', SPLIT)],
    ['typed so, with the equity and the loan in one row each', (books) => books.post('2024-01-01', { 1930: 1700, 2081: -700, 2350: -1000 })],
    ['in two verifikat marked as opening balances, so the year points at neither', (books) => {
      books.post('2024-01-01', { 1930: 1000, 2350: -1000 }, { source_type: 'opening_balance' })
      books.post('2024-01-01', { 1930: 700, 2081: -500, 2099: -200 }, { source_type: 'opening_balance' })
    }],
    ['in one so marked, with a result account on it', (books) => books.post('2024-01-01', { 1930: 1000, 3001: -1000 }, { source_type: 'opening_balance' })],
  ])('names the verifikat its opening balance is booked with already, and does not ask for another: %s', async (_what, book) => {
    const books = firstYear()
    book(books)
    const file = sieFile(2024, SPLIT)
    const shown = await books.shown(file)
    expect(shown).toMatchObject({ opensOnZero: true, booking: 'already_moved', movedBy: { voucher: 'A2', date: '2024-01-01' }, differences: { length: 6 } })
    const [told, ...more] = continuityWarnings(shown!, YEAR)
    expect(more).toEqual([])
    expect(told).toMatch(/så året öppnar på noll.*verifikation A2 den 2024-01-01 har redan flyttat saldo på minst ett av kontona\. Jämför den med filen/)
    expect(told).not.toContain('Bokför årets ingående balans')
    expect((await books.dryRun(file)).opening_balance_difference).toMatchObject({ can_book: false, reason: expect.stringContaining('verifikation A2 den 2024-01-01') })

    // After the import too, where the advice is the one that is followed.
    const { result } = await books.import(file)
    expect(result!.notices).toEqual([{ code: 'sie_ib_already_typed', severity: 'action', params: { count: 6, voucher: 'A2', date: '2024-01-01' } }])
    expect(result!.warnings).toEqual([expect.stringMatching(/så året öppnar på noll.*verifikation A2 den 2024-01-01 har redan flyttat saldo/)])
    expect(result!.warnings[0]).not.toContain('Bokför årets ingående balans')
    expect(result!.details!.openingBalanceSkipped).toBe('nothing_before')
  })

  it('takes no payment for the opening balance, nor what was reversed or another import booked', async () => {
    const books = firstYear()
    books.post('2024-01-01', { 2350: 400, 1930: -400 })
    books.post('2024-01-01', { 1930: 1700, 3001: -1700 })
    books.reverse(books.post('2024-01-01', SPLIT))
    books.post('2024-01-01', SPLIT, { source_type: 'import', import_batch_id: 'mailed-1' })
    books.post('2024-01-02', SPLIT)
    expect(await books.shown(sieFile(2024, SPLIT))).toMatchObject({ opensOnZero: true, booking: 'no_earlier_books' })
  })

  it('says that the first day is locked, where nobody can book an opening balance either', async () => {
    const books = firstYear()
    books.settings.bookkeeping_locked_through = '2024-01-01'
    const shown = await books.shown(sieFile(2024, SPLIT))
    expect(shown).toMatchObject({ opensOnZero: true, booking: 'locked' })
    expect(continuityWarnings(shown!, YEAR)).toEqual([expect.stringMatching(/så året öppnar på noll.*bokföringen är låst den 2024-01-01\. Lås upp/)])
  })

  it('says so too while an account has no target, which decides nothing about the years before', async () => {
    const unmapped = sieFile(2024, SPLIT, { mapped: { 2391: '' } })
    expect(await firstYear().shown(unmapped)).toMatchObject({ opensOnZero: true, booking: 'no_earlier_books', differences: { length: 5 } })
    // With no row at all to show yet.
    const none = await firstYear().shown(sieFile(2024, SPLIT, { mapped: Object.fromEntries(Object.keys(SPLIT).map((account) => [account, ''])) }))
    expect(none).toMatchObject({ opensOnZero: true, differences: [] })
    expect(none).not.toHaveProperty('booking')
    // With last year in the books the rows decide, so nothing is said before each of them is there.
    expect(await booksWith2023().shown(unmapped)).not.toHaveProperty('booking')
  })

  it('is not told that the file is off when the old program closed the year before on zero', async () => {
    const file = sieFile(2024, SPLIT, { lastYear: Object.fromEntries(Object.keys(SPLIT).map((account) => [account, 0])) })
    const books = firstYear()
    expect(await books.shown(file)).not.toHaveProperty('fileOpeningOff')
    expect((await books.import(file)).result!.notices!.map((notice) => notice.code)).toEqual(['sie_ib_opens_on_zero'])
  })

  it('has nothing to say of a file that opens on zero too, and does not call the year carried forward', async () => {
    const zeros = sieFile(2024, { 1930: 0, 2081: 0 })
    const shown = await firstYear().shown(zeros)
    expect(shown).toMatchObject({ opensOnZero: true, differences: [] })
    expect(continuityWarnings(shown!, YEAR)).toEqual([])
    const { result } = await firstYear().import(zeros)
    expect(result!.notices).toEqual([])
    expect(result!.details!.openingBalanceSkipped).toBe('nothing_before')
  })

  it('is not asked about for a file without opening balances', async () => {
    expect(await booksWith2023().shown(sieFile(2024, {}))).not.toHaveProperty('opensOnZero')
    const { result } = await booksWith2023().import(sieFile(2024, {}))
    expect(result!.notices).toEqual([])
    expect(result!.details!.openingBalanceSkipped).toBe('prior_activity')
  })

  it('is not what a year after another opens on, whatever the file leaves of it', async () => {
    const shown = await booksWith2023().shown(sieFile(2024, SPLIT))
    expect(shown).not.toHaveProperty('opensOnZero')
    expect((await booksWith2023().import(sieFile(2024, SPLIT))).result!.details!.openingBalanceSkipped).toBe('prior_activity')
  })

  it('is not what a year with nothing in it opens on: there the import books the file\'s own', async () => {
    const books = carriedBooks()
    const shown = await books.shown(sieFile(2024, SPLIT))
    expect(shown).toMatchObject({ carriedForward: false, differences: [] })
    expect(shown).not.toHaveProperty('opensOnZero')
    const { result } = await books.import(sieFile(2024, SPLIT))
    expect(books.opens(2024)).toEqual(SPLIT)
    expect(result!.details!.openingBalanceSkipped).toBeUndefined()
  })

  // The review leaves the switch off for a year that has its own.
  it.each([true, false])('agrees with the file once its opening balance is booked, with the switch for the file\'s own on: %s', async (importOpeningBalances) => {
    const books = firstYear()
    const own = books.post('2024-01-01', SPLIT, { source_type: 'opening_balance' })
    books.year(2024).opening_balance_entry_id = own.id
    const shown = await books.shown(sieFile(2024, SPLIT))
    expect(shown).toMatchObject({ differences: [], bookedOpeningBalance: { voucher: 'A2' } })
    expect(shown).not.toHaveProperty('opensOnZero')
    const { result } = await books.import(sieFile(2024, SPLIT), { importOpeningBalances })
    expect(result!.notices).toEqual([])
    expect(result!.details!.openingBalanceSkipped).toBe('own_opening_balance')
  })

  it('is not told that an opening balance was skipped when none was asked for', async () => {
    for (const books of [firstYear(), booksWith2023()]) {
      const { result } = await books.import(sieFile(2024, SPLIT), { importOpeningBalances: false })
      expect(result!.details!.openingBalanceSkipped).toBeUndefined()
    }
  })
})

describe('a balance the source system split over other accounts', () => {
  it('is offered, and the approved list is booked first in the year: the accounts then hold the file\'s #IB', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const shown = await books.shown(file)
    expect(shown).toMatchObject({ booking: 'offered', carriedForward: true })
    expect(shown!.differences.map((row) => [row.account, row.difference])).toEqual([['2350', -400], ['2390', 300], ['2391', 100]])

    const { id, state, result, booked } = await books.import(file, { bookOpeningBalanceDifference: shown!.differences })

    expect(state).toBe('completed')
    expect(books.opens(2024)).toEqual(SPLIT)
    const [voucher, difference] = booked
    expect(voucher.entry_date).toBe('2024-03-15')
    expect(difference).toMatchObject({ entry_date: '2024-01-01', source_type: 'import', voucher_series: 'M', import_batch_id: id,
      description: 'Ny uppdelning av saldon vid årsskiftet, enligt ingående balans i SIE-filen 2024.se' })
    expect(books.linesOf(difference)).toEqual({ 2350: 400, 2390: -300, 2391: -100 })
    expect(result!.details!.openingBalanceBooked).toEqual({ entryId: difference.id, voucher: 'M3', date: '2024-01-01', accounts: 3, amount: 400 })
    expect(result!.details!.openingBalanceDifferences).toBeUndefined()
    // Told once, as a verifikat, and not also as a difference to reconcile.
    expect(result!.notices!.map((notice) => notice.code)).toEqual(['sie_opening_difference_booked'])
    expect(result!.warnings.join(' ')).toContain('är bokförd med verifikation M3 den 2024-01-01')
  })

  it('is offered on a file that closes last year as the books do, whatever it says of the result', async () => {
    const { 2099: _result, ...withoutResult } = LAST_YEAR
    for (const lastYear of [LAST_YEAR, withoutResult]) {
      const books = booksWith2023()
      const file = sieFile(2024, SPLIT, { lastYear })
      const shown = await books.shown(file)
      expect(shown!.booking).toBe('offered')
      expect((await books.import(file, { bookOpeningBalanceDifference: shown!.differences })).state).toBe('completed')
      expect(books.opens(2024)).toEqual(SPLIT)
    }
  })

  it('is the third entry of the processing history, under a source number of its own', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    await books.import(file, { bookOpeningBalanceDifference: (await books.shown(file))!.differences, openingBalanceSeries: ' t ' })

    const saved = books.tables.sie_import_chunks.find((chunk) => chunk.phase === 'finalize')!
    const manifest = books.tables.sie_imports[0].manifest as { finalOrdinals: { openingBalance: number }; openingBalanceDifference: unknown[] }
    expect(saved.payload).toEqual([expect.objectContaining({
      sourceId: 'IB_DIFFERENCE', sourceOrdinal: manifest.finalOrdinals.openingBalance, series: 'T', date: '2024-01-01',
    })])
    expect(manifest.openingBalanceDifference).toHaveLength(3)
    expect(books.tables.sie_imports[0].migration_documentation).toMatchObject({ openingBalanceBooked: { voucher: 'T3', accounts: 3 } })
  })

  it('is only told about when nobody approved it: the year opens on last year\'s closing balance', async () => {
    const books = booksWith2023()
    const { id, state, result, booked } = await books.import(sieFile(2024, SPLIT))

    expect(state).toBe('completed')
    expect(booked).toHaveLength(1)
    expect(books.opens(2024)).toEqual(LAST_YEAR)
    expect(result!.details!.openingBalanceBooked).toBeUndefined()
    expect(result!.details!.openingBalanceDifferences).toHaveLength(3)
    expect(result!.notices!.map((notice) => notice.code)).toEqual(['sie_ib_differs_from_file'])
    expect((await books.shown(sieFile(2024, SPLIT), id))!.bookedByReplacedImport).toBeUndefined()
  })

  it('is told of when the books cannot be read again at the end, and so is that nothing more was compared', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    vi.mocked(diagnoseUntransferredResults).mockImplementationOnce(async () => {
      books.failing('rpc:compute_prior_opening_balances')
      return { results: [], warnings: [], notices: [] }
    })
    const first = await books.import(file, { bookOpeningBalanceDifference: approved })
    const { state, result, booked } = await (await first.retried()).retried()
    expect(state).toBe('completed')
    expect(booked).toHaveLength(2)
    expect(result!.notices!.map((notice) => notice.code)).toEqual(['sie_ib_not_compared', 'sie_opening_difference_booked'])
    expect(result!.details!.openingBalanceDifferences).toBeUndefined()
  })

  it('counts as part of the opening balance when the next file of the year is compared, until its import is replaced', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const first = await books.import(file, { bookOpeningBalanceDifference: (await books.shown(file))!.differences })

    expect(await books.shown(file)).toMatchObject({ differences: [] })
    // Added to the year the file finds it booked, which only the comparison itself can tell the preview.
    const shown = await books.shown(file, first.id)
    expect(shown).toMatchObject({ booking: 'offered', bookedByReplacedImport: 'difference' })
    expect(shown!.differences).toHaveLength(3)
    const second = await books.import(file, { bookOpeningBalanceDifference: shown!.differences, replaces: first.id })
    expect(second.state).toBe('completed')
    expect(books.opens(2024)).toEqual(SPLIT)
  })

  it('is offered when a year that was imported first, with its own #IB, is imported again after the year before it', async () => {
    const books = carriedBooks()
    const file = sieFile(2024, SPLIT)
    const first = await books.import(file)
    const own = first.booked.find((entry) => entry.source_type === 'opening_balance')!
    books.year(2024).opening_balance_entry_id = own.id
    await books.import(sieFile(2023, {}, { vouchers: [{ date: '2023-06-30', amounts: LAST_YEAR }] }))

    // The #IB the first import booked goes with it: the year then opens on 2023's closing balance.
    const shown = await books.shown(file, first.id)
    expect(shown).toMatchObject({ booking: 'offered' })
    expect(shown!.differences.map((row) => [row.account, row.difference])).toEqual([['2350', -400], ['2390', 300], ['2391', 100]])
    const again = await books.import(file, { bookOpeningBalanceDifference: shown!.differences, replaces: first.id })
    expect(again.state).toBe('completed')
    expect(books.opens(2024)).toEqual(SPLIT)
  })

  it.each([['linked to the year', true], ['not linked to it', false]])(
    'is the replacement\'s alone when the year opens on its import\'s own #IB, %s: what is added to the year finds that verifikat', async (_what, linked) => {
      const books = carriedBooks()
      const file = sieFile(2024, SPLIT)
      const first = await books.import(file)
      const own = first.booked.find((entry) => entry.source_type === 'opening_balance')!
      if (linked) books.year(2024).opening_balance_entry_id = own.id
      // Anything else booked in the year: verifikat added from a later file, a bank row.
      books.post('2024-05-02', { 1930: -40, 6570: 40 })

      // Replaced, the year has other verifikat and no year before it, so the file's #IB would not be booked.
      const shown = await books.shown(file, first.id)
      expect(shown).toMatchObject({ carriedForward: true, bookedByReplacedImport: 'opening_balance' })
      expect(shown!.differences.map((row) => row.books)).toEqual(shown!.differences.map(() => 0))
      expect(await books.shown(file)).toMatchObject({ differences: [] })
      // Nothing is said of a difference that import never booked.
      await expect(books.replace(first.id, file, { bookOpeningBalanceDifference: [{ account: '2350', difference: 1 }] }))
        .rejects.toThrow(/Importen som skulle ersättas står kvar\.$/)

      // Reversed by hand, it is no longer what the year opens on.
      books.reverse(own)
      expect((await books.shown(file, first.id))!.bookedByReplacedImport).toBeUndefined()
    })

  it('stops the import before anything is booked when it is no longer what was approved', async () => {
    for (const change of [
      // 50 more on the loan, booked in 2023 after the list was shown.
      (books: ReturnType<typeof booksWith2023>) => void books.post('2023-12-31', { 1930: 50, 2350: -50 }),
      // The split has been made in 2023 meanwhile: nothing differs.
      (books: ReturnType<typeof booksWith2023>) => void books.post('2023-12-31', { 2350: 400, 2390: -300, 2391: -100 }),
    ]) {
      const books = booksWith2023()
      const file = sieFile(2024, SPLIT)
      const approved = (await books.shown(file))!.differences
      change(books)
      const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
      expect(state).toBe('failed')
      expect(booked).toEqual([])
      expect(error).toMatch(/Ingenting från filen är bokfört\.$/)
    }
  })

  it.each([
    ['the split is typed by hand', '2024-02-01', { 2350: 400, 2390: -300, 2391: -100 }, 'verifikation A3 den 2024-02-01 har flyttat saldo på minst ett av kontona'],
    ['last year is changed on its accounts', '2023-12-31', { 2350: -50, 2390: 50 }, 'den har ändrats'],
  ])('is measured again before it is booked: the import stops when %s while the file\'s vouchers go in', async (_what, date, amounts, cause) => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    books.whenVouchersAreIn(() => void books.post(date, amounts))
    const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
    expect(state).toBe('paused')
    expect(booked.map((entry) => entry.source_type)).toEqual(['import', 'manual'])
    expect(error).toBe(`Skillnaden mot filens ingående balans är inte bokförd: ${cause} sedan importen startade. ` +
      'Ångra importen och läs in filen igen. Det som bokfördes tas bort med Ångra import.')
  })

  it('is booked all the same when last year was changed on other accounts meanwhile, which the result tells of', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT, { lastYear: LAST_YEAR })
    const approved = (await books.shown(file))!.differences
    books.whenVouchersAreIn(() => void books.post('2023-12-31', { 8910: 50, 2512: -50 }))
    const { state, result, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
    expect(state).toBe('completed')
    expect(books.linesOf(booked.at(-1)!)).toEqual({ 2350: 400, 2390: -300, 2391: -100 })
    expect(result!.details!.openingBalanceDifferences!.map((row) => [row.account, row.difference])).toEqual([['2099', 50], ['2512', -50]])
  })

  it('is measured both times on the file\'s year, which may end before the year here does', async () => {
    const books = booksWith2023()
    books.year(2024)
    // An instalment moved in the autumn, after the export: not the split.
    books.post('2024-10-15', { 2350: 50, 2390: -50 })
    const file = sieFile(2024, SPLIT, { end: '2024-06-30' })
    const shown = await books.shown(file)
    expect(shown!.booking).toBe('offered')
    expect((await books.import(file, { bookOpeningBalanceDifference: shown!.differences })).state).toBe('completed')
    expect(books.opens(2024)).toEqual(SPLIT)
  })

  it('stops an import whose year has come to open on the file\'s own #IB: there is nothing to add to it', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    // 2023 is taken away again: the import would now book the file's #IB itself.
    books.reverse(books.tables.journal_entries[0])
    const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
    expect({ state, booked }).toEqual({ state: 'failed', booked: [] })
    expect(error).toMatch(/har ändrats sedan den visades/)
  })

  it('books last year\'s result once: approved as a difference it is left to the omföring', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, { 1930: 1700, 2081: -500, 2091: -200, 2350: -1000 })
    const shown = await books.shown(file)
    expect(shown!.booking).toBe('result_transfer')
    const { state, booked } = await books.import(file, { bookOpeningBalanceDifference: shown!.differences })
    expect(state).toBe('completed')
    expect(booked).toHaveLength(1)
    expect(steps.transfer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ differences: shown!.differences }))
  })
})

describe('what is not a new split is not offered, and an approved list for it books nothing', () => {
  async function expectRefused(books: ReturnType<typeof carriedBooks>, file: ReturnType<typeof sieFile>, booking: string, sentence: RegExp, movedBy?: { voucher: string; date: string }) {
    const shown = await books.shown(file)
    expect(shown).toMatchObject({ booking, ...(movedBy ? { movedBy } : {}) })
    const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: shown!.differences })
    expect({ state, booked }).toEqual({ state: 'failed', booked: [] })
    expect(error).toMatch(sentence)
    expect(error).toMatch(/Ingenting från filen är bokfört\.$/)
  }

  it('the year before is missing: importing it would add its whole change to what was booked', async () => {
    const books = carriedBooks()
    books.year(2022)
    books.post('2022-06-30', LAST_YEAR)
    // Balanced on its own in every way but one: the balance carried in is 2022's.
    await expectRefused(books, sieFile(2024, SPLIT), 'missing_year', /räkenskapsåret närmast före saknas i bokföringen/)
    expect((await books.shown(sieFile(2024, SPLIT)))!.missingYears).toEqual([{ from: '2023-01-01', to: '2023-12-31' }])
  })

  it.each([
    ['its import was undone', async (books: ReturnType<typeof carriedBooks>) =>
      books.undo((await books.import(sieFile(2023, {}, { vouchers: [{ date: '2023-06-30', amounts: { 1930: 40, 3001: -40 } }] }))).id)],
    ['nothing but an opening balance was booked in it', async (books: ReturnType<typeof carriedBooks>) => {
      books.year(2023)
      books.post('2023-01-01', { 1930: 10, 2350: -10 }, { source_type: 'opening_balance' })
    }],
  ])('the year before is there and empty: %s', async (_what, empty) => {
    const books = carriedBooks()
    books.year(2022)
    books.post('2022-06-30', LAST_YEAR)
    await empty(books)
    const shown = await books.shown(sieFile(2024, SPLIT))
    expect(shown).toMatchObject({ booking: 'missing_year', missingYears: [] })
  })

  it('the file starts inside a longer year here: its first day is not a year\'s first day', async () => {
    const books = carriedBooks()
    books.year(2023, { period_start: '2023-07-01', period_end: '2024-12-31' })
    books.post('2023-09-30', LAST_YEAR)
    expect(await books.shown(sieFile(2024, SPLIT))).toMatchObject({ booking: 'missing_year' })
  })

  it('last year closes on the split in the file already: it is last year that differs', async () => {
    await expectRefused(booksWith2023(), sieFile(2024, SPLIT, { lastYear: SPLIT }), 'last_year_differs',
      /föregående år slutar på andra saldon i filen än i bokföringen\. .*importera det året igen först/)
  })

  it('the file has no #IB, so the one it is given is its own #UB -1', async () => {
    await expectRefused(booksWith2023(), sieFile(2024, {}, { lastYear: SPLIT }), 'last_year_differs', /föregående år slutar på andra saldon/)
  })

  it('an account goes to another one here than it did last year: nothing was split', async () => {
    await expectRefused(booksWith2023(), sieFile(2024, LAST_YEAR, { lastYear: LAST_YEAR, mapped: { 2350: '2359' } }), 'last_year_differs', /Stämmer bokföringen/)
  })

  it('is not judged before every account of the #IB has a target: the rows are not all there yet', async () => {
    const shown = await booksWith2023().shown(sieFile(2024, SPLIT, { mapped: { 2391: '' } }))
    expect(shown!.differences.map((row) => row.account)).toEqual(['2350', '2390'])
    expect(shown!.booking).toBeUndefined()
    // An account the file only names, with nothing on it, waits for nothing.
    expect(await booksWith2023().shown(sieFile(2024, { ...SPLIT, 2392: 0 }, { mapped: { 2392: '' } }))).toMatchObject({ booking: 'offered' })
  })

  it('the year opens on an IB verifikat of its own: when that is wrong, it is the one to correct', async () => {
    const books = booksWith2023()
    const own = books.post('2024-01-01', LAST_YEAR, { source_type: 'opening_balance' })
    books.year(2024, { opening_balance_entry_id: own.id })
    await expectRefused(books, sieFile(2024, SPLIT), 'own_opening_balance', /har redan en egen bokförd ingående balans/)
  })

  it('a hole further back, or after the year, is not the year before', async () => {
    const books = booksWith2023()
    books.year(2020)
    books.year(2026)
    expect(await books.shown(sieFile(2024, SPLIT))).toMatchObject({ booking: 'offered', missingYears: [{ from: '2025-01-01', to: '2025-12-31' }] })
  })

  it('the year\'s own bank row is all there is: its #IB is a first opening balance, not a new split of one', async () => {
    const books = carriedBooks()
    books.year(2024)
    books.post('2024-01-05', { 1930: 5, 3001: -5 })
    await expectRefused(books, sieFile(2024, SPLIT), 'no_earlier_books',
      /det finns ingen bokföring före räkenskapsåret att jämföra med\. Bokför årets ingående balans i stället, om den inte redan är bokförd\./)
  })

  it('one bank row is all the year before holds: the whole #IB differs', async () => {
    const books = carriedBooks()
    books.year(2023)
    books.post('2023-12-30', { 1930: 5, 3001: -5 })
    await expectRefused(books, sieFile(2024, LAST_YEAR), 'not_a_split', /Den ändrar summan av tillgångarna eller av någon del av det egna kapitalet/)
  })

  it('last year\'s tax was booked after the export: the result differs, and the debt', async () => {
    const books = carriedBooks()
    books.year(2023)
    books.post('2023-12-31', { 1930: 500, 2081: -50, 2099: -450 })
    await expectRefused(books, sieFile(2024, { 1930: 500, 2081: -50, 2099: -357, 2512: -93 }), 'not_a_split', /Har något bokförts i föregående år efter att det gamla programmet förde över saldona stämmer bokföringen/)
  })

  it('a customer paid last year and it was booked after the export: the books have the bank right', async () => {
    const books = carriedBooks()
    books.year(2023)
    books.post('2023-06-30', { 1510: 5000, 1930: 1700, 2081: -500, 2099: -6200 })
    books.post('2023-12-30', { 1930: 5000, 1510: -5000 })
    await expectRefused(books, sieFile(2024, { 1510: 5000, 1930: 1700, 2081: -500, 2099: -6200 }), 'not_a_split', /rör bank, kontokredit, skattekonto, kundfordringar eller leverantörsskulder/)
  })

  it('a file whose #IB is all zeros would empty every account', async () => {
    await expectRefused(booksWith2023(), sieFile(2024, { 1930: 0, 2350: 0 }), 'not_a_split', /mer än en ny uppdelning av saldon/)
  })

  it.each([
    ['the first day', '2024-01-01', { 2350: 400, 2390: -300, 2391: -100 }],
    ['the first day, onto an account the file does not use', '2024-01-01', { 2350: 400, 2399: -400 }],
    ['another day of the year', '2024-01-31', { 2350: 400, 2390: -300, 2391: -100 }],
    ['the last day, in part and with a line of its own', '2024-12-31', { 2350: 300, 2390: -300, 1930: -5, 6570: 5 }],
    ['the day it was found, the year after', '2025-02-10', { 2350: 400, 2390: -300, 2391: -100 }],
  ])('the split is already typed by hand on %s', async (_name, date, typed) => {
    const books = booksWith2023()
    books.year(2024)
    books.post(date, typed)
    await expectRefused(books, sieFile(2024, SPLIT), 'already_moved', new RegExp(`verifikation A2 den ${date} har redan flyttat saldo`), { voucher: 'A2', date })
  })

  it('the omföring an undone import left has already moved last year\'s result', async () => {
    const books = booksWith2023()
    books.year(2024)
    books.post('2024-01-01', { 2099: 200, 2091: -200 }, { source_type: 'result_appropriation' })
    const file = sieFile(2024, { 1930: 1700, 2081: -500, 2091: -200, 2350: -600, 2390: -400 })
    await expectRefused(books, file, 'already_moved', /verifikation A2 /, { voucher: 'A2', date: '2024-01-01' })
  })

  it('but a business event, a reversed split, next year\'s own instalments and other accounts have moved nothing', async () => {
    const books = booksWith2023()
    books.year(2024)
    // A payment of interest and instalment: not on balance accounts only.
    books.post('2024-01-01', { 2350: 10, 8410: 5, 1930: -15 })
    books.reverse(books.post('2024-01-01', { 2350: 400, 2390: -300, 2391: -100 }))
    books.post('2024-01-02', { 2350: 20, 1930: -20 })
    books.reverse(books.post('2024-01-31', { 2350: 400, 2390: -300, 2391: -100 }))
    books.post('2025-01-01', { 2350: 300, 2390: -300 })
    books.reverse(books.post('2025-02-10', { 2350: 400, 2390: -300, 2391: -100 }))
    books.post('2023-12-31', { 2350: 1, 2390: -1 })
    books.post('2024-01-01', { 1930: -30, 1940: 30 })
    books.post('2024-01-01', { 2350: 1, 1930: -1 }, { source_type: 'import', import_batch_id: 'mailed-1' })
    books.post('2024-06-30', { 2350: 100, 2390: -100 }, { source_type: 'import', import_batch_id: 'mailed-1' })
    expect(await books.shown(sieFile(2024, SPLIT))).toMatchObject({ booking: 'offered' })
  })

  it.each([
    ['the company lock date', (books: ReturnType<typeof carriedBooks>) => { books.settings.bookkeeping_locked_through = '2024-01-31' }],
    ['a locked year', (books: ReturnType<typeof carriedBooks>) => { books.year(2024, { locked_at: '2024-06-01T08:00:00Z' }) }],
    ['a closed year', (books: ReturnType<typeof carriedBooks>) => { books.year(2024, { is_closed: true }) }],
  ])('nothing can be booked on the first day behind %s, though every voucher of the file is after it', async (_name, lock) => {
    // Still going on: a year that has ended is a finished one once it is locked or closed.
    clock.today = '2024-06-30'
    const books = booksWith2023()
    lock(books)
    await expectRefused(books, sieFile(2024, SPLIT), 'locked', /bokföringen är låst den 2024-01-01/)
  })

  it('a lock that cannot be read offers nothing, and the job tries again instead of booking', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    books.failing('company_settings')
    expect(await books.shown(file)).toBeNull()
    const { state, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
    expect({ state, booked }).toEqual({ state: 'reconciling', booked: [] })
  })
})

describe('a finished year is left as it is', () => {
  const REFUSED = 'Skillnaden mot filens ingående balans kan inte bokföras: ett räkenskapsår som är avslutat, eller tog slut för mer än 50 dagar sedan, ' +
    'lämnas som det är.'

  // Its last month may be booked for 50 days: until 19 February 2025.
  it.each([
    ['2024-07-01', true], ['2024-12-31', true], ['2025-02-19', true], ['2025-02-20', false], ['2026-12-29', false],
  ])('on %s the split of 2024 can be booked: %s, in the preview, the dry run and the job alike', async (today, can) => {
    clock.today = today
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const shown = await books.shown(file)
    expect(shown).toMatchObject({ booking: can ? 'offered' : 'finished_year', differences: { length: 3 } })
    const { opening_balance_difference: difference } = await books.dryRun(file)
    expect(difference).toMatchObject({ can_book: can, reason: can ? null : REFUSED, accounts: { length: 3 } })
    const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: difference!.accounts })
    if (can) expect({ state, error }).toEqual({ state: 'completed', error: null })
    else expect({ state, error, booked }).toEqual({ state: 'failed', error: `${REFUSED} Ingenting från filen är bokfört.`, booked: [] })
    expect(books.opens(2024)).toEqual(can ? SPLIT : LAST_YEAR)
  })

  it('without the list its file is imported as before, and the result names the accounts', async () => {
    clock.today = '2026-12-29'
    const books = booksWith2023()
    const { state, result, booked } = await books.import(sieFile(2024, SPLIT))
    expect({ state, booked: booked.map((entry) => entry.entry_date) }).toEqual({ state: 'completed', booked: ['2024-03-15'] })
    expect(result!.details!.openingBalanceDifferences!.map((row) => row.account)).toEqual(['2350', '2390', '2391'])
  })

  const made = (status: string) => (books: ReturnType<typeof carriedBooks>) =>
    void books.tables.annual_report_versions.push({ id: 'version-1', company_id: COMPANY, fiscal_period_id: books.year(2024).id, status })
  const finishes: Array<[string, (books: ReturnType<typeof carriedBooks>) => void]> = [
    ['is closed', (books) => { books.year(2024).is_closed = true }],
    ['is locked', (books) => { books.year(2024).locked_at = '2025-02-01T08:00:00Z' }],
    ['lies behind the company\'s lock date', (books) => { books.settings.bookkeeping_locked_through = '2024-12-31' }],
    ['has an annual report out for signature', made('ready_for_signature')],
    ['has a signed annual report', made('signed')],
    ['has an annual report registered at Bolagsverket', (books) => { books.tables.companies[0].reports = [{ periodEnd: '2024-12-31', isInterimReport: false }] }],
  ]
  it.each(finishes)('also in its first weeks when it %s, and a list approved before that is refused', async (_what, finish) => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    finish(books)
    expect(await books.shown(file)).toMatchObject({ booking: 'finished_year' })
    expect(await books.import(file, { bookOpeningBalanceDifference: approved }))
      .toMatchObject({ state: 'failed', error: `${REFUSED} Ingenting från filen är bokfört.`, booked: [] })
  })

  it.each([['the last of the days passes', () => { clock.today = '2025-02-20' }], ...finishes] as typeof finishes)(
    'is asked again before the verifikat is written: the import stops when the year %s while the file\'s vouchers go in', async (_what, finish) => {
      const books = booksWith2023()
      const file = sieFile(2024, SPLIT)
      const approved = (await books.shown(file))!.differences
      books.whenVouchersAreIn(() => finish(books))
      const { state, error, booked } = await books.import(file, { bookOpeningBalanceDifference: approved })
      expect(state).toBe('paused')
      expect(booked.map((entry) => entry.entry_date)).toEqual(['2024-03-15'])
      expect(error).toBe('Skillnaden mot filens ingående balans är inte bokförd: ett räkenskapsår som är avslutat, eller tog slut för mer än 50 dagar sedan, ' +
        'lämnas som det är. Ångra importen och läs in filen igen. Det som bokfördes tas bort med Ångra import.')
    })

  describe('and so when its import, which booked the difference in time, is replaced', () => {
    const STANDS = 'Importen som skulle ersättas står kvar. Den har bokfört en skillnad i ingående balans, ' +
      'och det verifikatet återförs om importen ersätts utan att skillnaden bokförs.'
    async function bookedInTime() {
      const books = booksWith2023()
      const file = sieFile(2024, SPLIT)
      const approved = (await books.shown(file))!.differences
      const { id } = await books.import(file, { bookOpeningBalanceDifference: approved })
      const row = books.tables.sie_imports.find((job) => job.id === id)!
      return { books, file, approved, id, row, state: () => row.job_state }
    }

    it.each([['the last of the days has passed', () => { clock.today = '2025-02-20' }], ...finishes] as typeof finishes)(
      'an old list is refused while that import still stands, when the year %s', async (_what, finish) => {
        const { books, file, approved, id, state } = await bookedInTime()
        finish(books)
        expect(await books.shown(file, id)).toMatchObject({ booking: 'finished_year', bookedByReplacedImport: 'difference' })
        await expect(books.replace(id, file, { bookOpeningBalanceDifference: approved })).rejects.toThrow(`${REFUSED} ${STANDS}`)
        expect(state()).toBe('completed')
        expect(books.opens(2024)).toEqual(SPLIT)
      })

    it('a list that no longer holds is refused there in a year still being worked on too, and one that does goes through', async () => {
      const { books, file, approved, id, state } = await bookedInTime()
      await expect(books.replace(id, file, { bookOpeningBalanceDifference: approved.slice(1) }))
        .rejects.toThrow(`har ändrats sedan den visades. Läs in filen igen och välj på nytt. ${STANDS}`)
      expect(state()).toBe('completed')
      await books.replace(id, file, { bookOpeningBalanceDifference: approved })
      expect(state()).toBe('undone')
    })

    it('says nothing of such a verifikat when the import that stands has none', async () => {
      const { books, file, approved } = await bookedInTime()
      const plain = await books.import(file, { replaces: String(books.tables.sie_imports[0].id) })
      clock.today = '2025-02-20'
      await expect(books.replace(plain.id, file, { bookOpeningBalanceDifference: approved }))
        .rejects.toThrow(/lämnas som det är\. Importen som skulle ersättas står kvar\.$/)
    })

    // An import being undone keeps status 'completed' until it is done.
    it.each([['undoing', 'completed'], ['undone', 'undone']])(
      'sent once more, a day too late, it gets its job back: the import it replaces is %s by now', async (job_state, status) => {
        const { books, file, approved, id, row } = await bookedInTime()
        Object.assign(row, { job_state, status })
        clock.today = '2025-02-20'
        expect(await books.replace(id, file, { bookOpeningBalanceDifference: approved })).toEqual({ id: 'the-replacement' })
      })

    it('is not undone on a comparison that failed', async () => {
      const { books, file, approved, id, state } = await bookedInTime()
      books.failing('rpc:compute_prior_opening_balances')
      await expect(books.replace(id, file, { bookOpeningBalanceDifference: approved })).rejects.toThrow('could not be compared')
      expect(state()).toBe('completed')
    })

    it('without the list the year is imported again and stands without its split, which the result tells of', async () => {
      const { books, file, id } = await bookedInTime()
      clock.today = '2025-02-20'
      const again = await books.import(file, { replaces: id })
      expect(again.state).toBe('completed')
      expect(books.opens(2024)).toEqual(LAST_YEAR)
      expect(again.result!.details!.openingBalanceBooked).toBeUndefined()
      expect(again.result!.details!.openingBalanceDifferences!.map((row) => row.account)).toEqual(['2350', '2390', '2391'])
    })
  })

  it('says that rather than what else is in the way', async () => {
    clock.today = '2025-06-30'
    // More than a split, and last year closes on something else in the file.
    expect(await booksWith2023().shown(sieFile(2024, { ...SPLIT, 1930: 1600, 2391: 0 }, { lastYear: SPLIT }))).toMatchObject({ booking: 'finished_year' })
  })

  it('stands without its split, and the file of the year after is told to have it typed there', async () => {
    clock.today = '2025-06-30'
    const books = booksWith2023()
    expect((await books.import(sieFile(2024, SPLIT, { lastYear: LAST_YEAR }))).state).toBe('completed')
    const next = { ...SPLIT, 1930: 1800, 2099: -300 }
    const { opening_balance_difference: difference } = await books.dryRun(sieFile(2025, next, { lastYear: next }))
    expect(difference).toMatchObject({ can_book: false, reason: expect.stringMatching(
      /föregående år slutar på andra saldon .*uppdelning som det gamla programmet gjorde i ett avslutat år, bokför den själv i det här året, om det inte redan är gjort\.$/) })
  })
})

describe('the dry run answers what the job would do with the same arguments', () => {
  it('every differing account, ready to be sent back as the approved list', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const { opening_balance_difference: difference } = await books.dryRun(file)
    expect(difference).toEqual({
      accounts: [
        { account: '2350', file: -600, books: -1000, difference: -400 },
        { account: '2390', file: -300, books: 0, difference: 300 },
        { account: '2391', file: -100, books: 0, difference: 100 },
      ],
      can_book: true,
      reason: null,
    })

    const booked = 'Skillnaden bokförs med en egen verifikation den 2024-01-01.'
    expect((await books.dryRun(file)).validation.warnings).not.toContain(booked)
    const approved = { bookOpeningBalanceDifference: difference!.accounts }
    expect((await books.dryRun(file, approved)).validation.warnings).toContain(booked)
    expect((await books.import(file, approved)).state).toBe('completed')
  })

  it('the difference as the last of the listed verifikat once it is approved, as the job then books it', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const listed = (options = {}) => books.dryRun(file, options, { includeLines: true })
    const { vouchers, voucher_counts, opening_balance_difference: difference } = await listed()
    expect(vouchers!.map((voucher) => voucher.source_voucher)).toEqual(['A1'])
    expect(voucher_counts!.generated).toBe(0)

    const approved = { bookOpeningBalanceDifference: difference!.accounts }
    const told = await listed(approved)
    expect(told.voucher_counts).toEqual({ to_add: 1, skipped: 0, generated: 1 })
    const [last] = told.vouchers!.slice(-1)
    const [booked] = (await books.import(file, approved)).booked.slice(-1)
    expect(last).toMatchObject({ source_voucher: null, source_type: booked.source_type, series: booked.voucher_series,
      date: booked.entry_date, description: booked.description, amount: 400 })
    expect(Object.fromEntries(last.lines!.map((line) => [line.account_number, line.debit_amount - line.credit_amount]))).toEqual(books.linesOf(booked))
  })

  it('all of them where the warning names five', async () => {
    const books = booksWith2023()
    const parts = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [String(2370 + index), -50]))
    const { opening_balance_difference: difference, validation } = await books.dryRun(sieFile(2024, { 1930: 1700, 2081: -500, 2099: -200, ...parts }))
    expect(difference).toMatchObject({ can_book: true, accounts: { length: 21 } })
    expect(validation.warnings.join(' ')).toContain('och 16 till')
  })

  it('why it cannot be booked and what to do instead, and refuses an approved list for it as the job does', async () => {
    const books = booksWith2023()
    books.settings.bookkeeping_locked_through = '2024-01-31'
    const file = sieFile(2024, SPLIT)
    const { opening_balance_difference: difference } = await books.dryRun(file)
    expect(difference).toMatchObject({ can_book: false, reason: expect.stringMatching(/låst den 2024-01-01\. Lås upp under/) })
    const approved = { bookOpeningBalanceDifference: difference!.accounts }
    const refusal = `${difference!.reason} Ingenting från filen är bokfört.`
    await expect(books.dryRun(file, approved)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: refusal })
    expect((await books.import(file, approved)).error).toBe(refusal)
  })

  it('last year\'s result is moved by the import itself: approved, it is neither refused nor said to be booked as a difference', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, { 1930: 1700, 2081: -500, 2091: -200, 2350: -1000 })
    const { opening_balance_difference: difference } = await books.dryRun(file)
    expect(difference).toMatchObject({ can_book: false, reason: expect.stringContaining('Importen bokför den av sig själv när den gäller hela resultatet') })
    const { validation } = await books.dryRun(file, { bookOpeningBalanceDifference: difference!.accounts })
    expect(validation.warnings.join(' ')).not.toContain('Skillnaden bokförs')
  })

  it('cannot be booked by a request that leaves the opening balance out, which refuses the list', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const { opening_balance_difference: difference } = await books.dryRun(file, { importOpeningBalances: false })
    expect(difference).toMatchObject({ can_book: false, reason: expect.stringContaining('bara bokföras när ingående balanser importeras') })
    await expect(books.dryRun(file, { importOpeningBalances: false, bookOpeningBalanceDifference: difference!.accounts })).rejects.toThrow(difference!.reason!)
  })

  it('refuses a list that is no longer what differs', async () => {
    const books = booksWith2023()
    const approved = { bookOpeningBalanceDifference: [{ account: '2350', difference: -400 }, { account: '2390', difference: 400 }] }
    await expect(books.dryRun(sieFile(2024, SPLIT), approved)).rejects.toThrow(/har ändrats sedan den visades/)
  })

  it('answers nothing to approve when the file\'s #IB is what the year opens on, or is booked as it stands', async () => {
    expect((await booksWith2023().dryRun(sieFile(2024, LAST_YEAR))).opening_balance_difference).toBeNull()
    expect((await carriedBooks().dryRun(sieFile(2024, SPLIT))).opening_balance_difference).toBeNull()
  })

  it('fails when a list is approved and the books cannot be compared: it never says yes to what it has not seen', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const approved = (await books.shown(file))!.differences
    books.failing('rpc:compute_prior_opening_balances')
    expect((await books.dryRun(file)).opening_balance_difference).toBeNull()
    await expect(books.dryRun(file, { bookOpeningBalanceDifference: approved })).rejects.toThrow('could not be compared')
  })
})

describe('last year changes after its difference was booked in the next', () => {
  /** 2024 stands with the split booked on it. */
  async function booksWithBookedSplit() {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    const imported = await books.import(file, { bookOpeningBalanceDifference: (await books.shown(file))!.differences })
    expect(imported.state).toBe('completed')
    return { books, file, imported, voucher: `M${imported.booked[1].voucher_number}` }
  }
  const outdated = (books: ReturnType<typeof carriedBooks>, year = 2023) =>
    findOutdatedOpeningDifferences(books.supabase, COMPANY, `${year}-01-01`)

  it('a new export of last year that holds the split leaves it in the books twice, and the import names the verifikat', async () => {
    const { books, voucher } = await booksWithBookedSplit()
    // 2023 as the source system has it now: the split is made on its last day.
    books.reverse(books.tables.journal_entries[0])
    const file = sieFile(2023, {}, { vouchers: [{ date: '2023-12-31', amounts: SPLIT }] })
    const { state, result } = await books.import(file)

    expect(state).toBe('completed')
    expect(books.opens(2024)).toMatchObject({ 2350: -200, 2390: -600, 2391: -200 })
    expect(result!.notices!.filter((notice) => notice.code === 'sie_opening_difference_outdated')).toEqual([
      { code: 'sie_opening_difference_outdated', severity: 'action', params: { voucher, date: '2024-01-01' } },
    ])
    expect(result!.warnings).toContainEqual(expect.stringMatching(new RegExp(`^Verifikation ${voucher} den 2024-01-01 .*återför verifikationen`)))
    for (const messages of [sv, en]) expect(messages.import_notices).toHaveProperty('sie_opening_difference_outdated')
  })

  it('so does an import that only adds vouchers to last year', async () => {
    const { books, voucher } = await booksWithBookedSplit()
    const file = sieFile(2023, {}, { vouchers: [{ date: '2023-12-30', amounts: { 1930: -100, 2391: 100 } }] })
    const { state, booked, result } = await books.import(file, { onExistingPeriod: 'append', importOpeningBalances: false })
    expect({ state, booked: booked.length }).toEqual({ state: 'completed', booked: 1 })
    expect(result!.notices!.map((notice) => [notice.code, notice.params])).toEqual([
      ['sie_opening_difference_outdated', { voucher, date: '2024-01-01' }],
    ])
  })

  it('one that leaves out a voucher on an account without a target books no adjustment to the file\'s closing balances', async () => {
    const books = booksWith2023()
    const file = sieFile(2023, {}, { mapped: { '0099': '' }, vouchers: [
      { date: '2023-12-29', amounts: { '0099': 0 } }, { date: '2023-12-30', amounts: { 1930: -100, 2391: 100 } }] })
    const text = `${file.text}\n#UB 0 1930 9000\n#UB 0 2391 -9000`
    const { state, booked } = await books.import({ ...file, text }, { onExistingPeriod: 'append', importOpeningBalances: false })
    expect(state).toBe('completed')
    expect(booked.map((entry) => books.linesOf(entry))).toEqual([{ 1930: -100, 2391: 100 }])
  })

  it('says nothing when last year ends as it did, or changed on accounts the verifikat never moved', async () => {
    const { books } = await booksWithBookedSplit()
    expect(await outdated(books)).toEqual([])
    books.post('2023-12-31', { 2099: 40, 2512: -40 })
    expect(await outdated(books)).toEqual([])
    // Changed on one it did move.
    books.post('2023-12-31', { 2391: -40, 1930: 40 })
    expect(await outdated(books)).toHaveLength(1)
  })

  it('says nothing once the verifikat is reversed or its import undone, and nothing about an earlier year', async () => {
    const { books, imported } = await booksWithBookedSplit()
    books.post('2023-12-31', { 2391: -40, 1930: 40 })
    expect(await outdated(books, 2024)).toEqual([])
    books.reverse(imported.booked[1])
    expect(await outdated(books)).toEqual([])

    const again = await booksWithBookedSplit()
    again.books.post('2023-12-31', { 2391: -40, 1930: 40 })
    again.books.undo(again.imported.id)
    expect(await outdated(again.books)).toEqual([])
  })

  it('compares with the file that is in place, not with the one it replaced', async () => {
    const { books, imported } = await booksWithBookedSplit()
    const other = sieFile(2024, { ...SPLIT, 2350: -700, 2390: -200 })
    const shown = await books.shown(other, imported.id)
    const again = await books.import(other, { bookOpeningBalanceDifference: shown!.differences, replaces: imported.id })
    expect(again.state).toBe('completed')
    expect(await outdated(books)).toEqual([])
    books.post('2023-12-31', { 2391: -40, 1930: 40 })
    expect(await outdated(books)).toEqual([{ voucher: `M${again.booked.at(-1)!.voucher_number}`, date: '2024-01-01' }])
  })

  it('undone, last year leaves the review to offer the file\'s #IB without what the verifikat booked of it', async () => {
    const books = carriedBooks()
    const last = await books.import(sieFile(2023, {}, { vouchers: [{ date: '2023-06-30', amounts: LAST_YEAR }] }))
    const file = sieFile(2024, SPLIT)
    const imported = await books.import(file, { bookOpeningBalanceDifference: (await books.shown(file))!.differences })
    books.undo(last.id)

    const offered = await readSIEFileOpeningBalance(books.supabase, COMPANY, 'period-2024')
    const lines = Object.fromEntries(offered!.lines.map((line) => [line.account_number, line.debit_amount - line.credit_amount]))
    expect(lines).toEqual(LAST_YEAR)
    expect(offered).toMatchObject({
      totalDebit: 1700, totalCredit: 1700, bookedDifference: { voucher: `M${imported.booked[1].voucher_number}`, date: '2024-01-01' },
    })
    books.post('2024-01-01', lines, { source_type: 'opening_balance' })
    expect(books.opens(2024)).toEqual(SPLIT)

    // Reversed, it books nothing any more: the file's whole #IB is what is missing.
    books.reverse(imported.booked[1])
    const whole = await readSIEFileOpeningBalance(books.supabase, COMPANY, 'period-2024')
    expect(whole).not.toHaveProperty('bookedDifference')
    expect(Object.fromEntries(whole!.lines.map((line) => [line.account_number, line.debit_amount - line.credit_amount]))).toEqual(SPLIT)
  })

  it('is no "nothing found" when it cannot be read', async () => {
    const { books } = await booksWithBookedSplit()
    books.post('2023-12-31', { 2391: -40, 1930: 40 })
    expect(await outdated(books)).toHaveLength(1)
    books.failing('sie_imports')
    await expect(outdated(books)).rejects.toThrow('down')
  })
})
