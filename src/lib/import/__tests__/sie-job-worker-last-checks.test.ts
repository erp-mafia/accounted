import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { steps, clock } = vi.hoisted(() => ({ steps: { post: vi.fn(), planned: vi.fn() }, clock: { today: '' } }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => clock.today,
}))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
vi.mock('@/lib/posting/port', () => ({ postingPort: { recordEvent: vi.fn(), postJournalEntry: steps.post } }))
vi.mock('@/lib/core/bookkeeping/result-appropriation-service', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/core/bookkeeping/result-appropriation-service')>()
  return { ...real, planResultAppropriation: async (...asked: Parameters<typeof real.planResultAppropriation>) => {
    const plan = await real.planResultAppropriation(...asked)
    await steps.planned()
    return plan
  } }
})
vi.mock('@/lib/tax/deadline-generator', () => ({ alignYearlyVatDeadlinesWithBooks: vi.fn() }))
vi.mock('../sie-post-import-sweep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-post-import-sweep')>()), sweepBankRowsAfterSIEImport: vi.fn(),
}))
vi.mock('../sie-import-learning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-import-learning')>()),
  diagnoseUntransferredResults: vi.fn(async () => ({ results: [], warnings: [], notices: [] })), learnFromCompletedSIEImport: vi.fn(),
}))

import { carriedBooks, sieFile, type Amounts } from './carried-books'
import { describeSIEJobFailure } from '../import-failure'
import { diagnoseUntransferredResults } from '../sie-import-learning'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

/**
 * What an import does once the file's vouchers are in: it compares the opening
 * balance with the file's, books the omföring of last year's result that the
 * preview promised, and looks for later years the change has left behind. A
 * step that fails is no answer: the job tries again, and an import that
 * completes without one says what was not done. The worker and the omföring's
 * own reads are the real ones, on rows in memory (carried-books.ts).
 */

type Books = ReturnType<typeof carriedBooks>
type Run = Awaited<ReturnType<Books['import']>>

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  clock.today = '2025-02-15'
})
afterEach(() => vi.unstubAllEnvs())

// 2023's result of 200 is on 2099 in the books. The source system opens 2024 with it on 2091.
const LAST_YEAR = { 1930: 1700, 2081: -500, 2099: -200, 2350: -1000 }
const MOVED = { 1930: 1700, 2081: -500, 2091: -200, 2350: -1000 }
/** Reads the balance carried into a year: every comparison needs it. */
const COMPARISON = 'rpc:compute_prior_opening_balances'

/** What the posting port books, on the rows the import reads. */
const posts = (books: Books) => async ({ input }: { input: { entry_date: string; source_type: string; description: string; lines: Array<{
  account_number: string; debit_amount: number; credit_amount: number }> } }) =>
  books.post(input.entry_date, Object.fromEntries(input.lines.map((line) => [line.account_number, line.debit_amount - line.credit_amount])),
    { source_type: input.source_type, description: input.description })

function booksWith2023(): Books {
  const books = carriedBooks()
  books.year(2023)
  books.post('2023-06-30', LAST_YEAR)
  steps.post.mockImplementation(posts(books))
  return books
}

const codes = (run: Run) => run.result!.notices!.map((notice) => notice.code)
const omforingar = (books: Books) => books.tables.journal_entries.filter((entry) => entry.source_type === 'result_appropriation')

/** The runs the cron gives the job until it is no longer waiting for another try. */
async function untilSettled(run: Run): Promise<Run[]> {
  const runs = [run]
  while (runs.at(-1)!.state === 'reconciling') runs.push(await runs.at(-1)!.retried())
  return runs
}

function expectTold(run: Run, code: string, sentence: RegExp) {
  expect(run.result!.notices).toContainEqual(expect.objectContaining({ code, severity: 'action' }))
  expect(run.result!.warnings).toContainEqual(expect.stringMatching(sentence))
  for (const messages of [sv, en]) expect(messages.import_notices).toHaveProperty(code)
}

describe('the omföring of last year\'s result that the preview promised', () => {
  it('is booked, and the accounts then hold the file\'s #IB', async () => {
    const books = booksWith2023()
    const file = sieFile(2024, MOVED)
    expect((await books.shown(file))!.booking).toBe('result_transfer')
    const run = await books.import(file)

    expect(run.state).toBe('completed')
    expect(run.booked.map((entry) => entry.source_type)).toEqual(['import', 'result_appropriation'])
    expect(books.opens(2024)).toEqual(MOVED)
    expect(codes(run)).toEqual(['sie_result_transferred'])
  })

  it('is booked by the next try when the comparison with the file could not be read', async () => {
    const books = booksWith2023()
    books.whenVouchersAreIn(() => books.failing(COMPARISON, 1))
    const first = await books.import(sieFile(2024, MOVED))

    expect(first).toMatchObject({ state: 'reconciling', result: null })
    // What the import's page says meanwhile.
    expect(describeSIEJobFailure(first.job).message)
      .toBe('Årets ingående balans kunde inte jämföras med filens. Ett nytt försök görs automatiskt.')

    const second = await first.retried()
    expect(second.state).toBe('completed')
    expect(books.opens(2024)).toEqual(MOVED)
    expect(omforingar(books)).toHaveLength(1)
    expect(codes(second)).toEqual(['sie_result_transferred'])
  })

  it('may be missing when the comparison is never read: the import completes on the third run, unpaused, and says so', async () => {
    const books = booksWith2023()
    books.whenVouchersAreIn(() => books.failing(COMPARISON))
    const runs = await untilSettled(await books.import(sieFile(2024, MOVED)))

    expect(runs.map((run) => run.state)).toEqual(['reconciling', 'reconciling', 'completed'])
    const last = runs.at(-1)!
    expect(omforingar(books)).toEqual([])
    expect(codes(last)).toEqual(['sie_ib_not_compared'])
    expectTold(last, 'sie_ib_not_compared', /^Årets ingående balans kunde inte jämföras med filens, .* kan den omföringen saknas i bokföringen\. Jämför saldona/)
    expect(last.result!.details).toMatchObject({ openingBalanceDifferences: undefined, resultTransfer: undefined })
    // The file itself is in, once.
    expect(last.booked.map((entry) => entry.source_type)).toEqual(['import'])
  })

  it('is booked by the next try when the posting failed', async () => {
    const books = booksWith2023()
    steps.post.mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
    const first = await books.import(sieFile(2024, MOVED))
    expect(first).toMatchObject({ state: 'reconciling', result: null, error: 'Omföringen av föregående års resultat kunde inte bokföras. Ett nytt försök görs automatiskt.' })

    const second = await first.retried()
    expect(second.state).toBe('completed')
    expect(omforingar(books)).toHaveLength(1)
    expect(books.opens(2024)).toEqual(MOVED)
  })

  it('is found, not booked twice, when the posting went through though its answer was lost', async () => {
    const books = booksWith2023()
    steps.post.mockImplementationOnce(async (posting) => {
      await posts(books)(posting)
      throw new Error('fetch failed')
    })
    const second = await (await books.import(sieFile(2024, MOVED))).retried()

    expect(second.state).toBe('completed')
    expect(omforingar(books)).toHaveLength(1)
    expect(steps.post).toHaveBeenCalledTimes(1)
    expect(second.result!.details!.resultTransfer).toMatchObject({ from: '2099', to: '2091', amount: 200 })
    expect(codes(second)).toEqual(['sie_result_transferred'])
  })

  it('is booked once when another run has taken the job over between this run\'s look for one and its posting', async () => {
    const books = booksWith2023()
    steps.planned.mockImplementationOnce(books.overtaken)
    const run = await books.import(sieFile(2024, MOVED))

    expect(omforingar(books)).toHaveLength(1)
    expect(books.opens(2024)).toEqual(MOVED)
    expect(run.state).toBe('completed')
    expect(codes(run)).toEqual(['sie_result_transferred'])
  })

  it('is said not to be booked when no try gets through, with what it would have moved', async () => {
    const books = booksWith2023()
    steps.post.mockRejectedValue(new Error('Bokföringen är låst t.o.m. 2024-01-31'))
    const runs = await untilSettled(await books.import(sieFile(2024, MOVED)))

    expect(runs.map((run) => run.state)).toEqual(['reconciling', 'reconciling', 'completed'])
    const last = runs.at(-1)!
    expect(omforingar(books)).toEqual([])
    // The two accounts are still listed as what differs from the file.
    expect(codes(last)).toEqual(['sie_result_not_transferred', 'sie_ib_differs_from_file'])
    expect(last.result!.details!.openingBalanceDifferences!.map((row) => [row.account, row.difference])).toEqual([['2091', 200], ['2099', -200]])
    expectTold(last, 'sie_result_not_transferred', /föregående års resultat, 200,00\skr, från konto 2099 till 2091, men importen kunde inte bokföra/)
    expect(last.result!.notices![0].params).toEqual({ amount: expect.stringMatching(/^200,00\skr$/), from: '2099', to: '2091' })
  })

  it('is said not to be checked when the company\'s form can never be read, with the two accounts still listed', async () => {
    const books = booksWith2023()
    books.whenVouchersAreIn(() => books.failing('companies'))
    const runs = await untilSettled(await books.import(sieFile(2024, MOVED)))

    expect(runs.map((run) => run.state)).toEqual(['reconciling', 'reconciling', 'completed'])
    const last = runs.at(-1)!
    expect(omforingar(books)).toEqual([])
    expect(runs[0].error).toBe('Omföringen av föregående års resultat kunde inte kontrolleras. Ett nytt försök görs automatiskt.')
    expect(codes(last)).toEqual(['sie_result_not_checked', 'sie_ib_differs_from_file'])
    expectTold(last, 'sie_result_not_checked', /kan omföringen saknas i bokföringen: importen kunde inte kontrollera det\. Titta efter en omföring/)
    expect(last.result!.details!.openingBalanceDifferences).toHaveLength(2)
  })
})

const SPLIT: Amounts = { 1930: 1700, 2081: -500, 2099: -200, 2350: -600, 2390: -300, 2391: -100 }

it('failures before the opening difference is booked take no try from the comparison after it', async () => {
  const books = booksWith2023()
  const file = sieFile(2024, SPLIT)
  const approved = (await books.shown(file))!.differences
  books.whenVouchersAreIn(() => books.failing('rpc:import_sie_chunk', 2))
  const second = await (await books.import(file, { bookOpeningBalanceDifference: approved })).retried()
  expect(second.state).toBe('reconciling')
  // The third run books it, and the comparison fails for the first time.
  vi.mocked(diagnoseUntransferredResults).mockImplementationOnce(async () => {
    books.failing(COMPARISON, 1)
    return { results: [], warnings: [], notices: [] }
  })
  const third = await second.retried()
  expect(third).toMatchObject({ state: 'reconciling', error: 'Årets ingående balans kunde inte jämföras med filens. Ett nytt försök görs automatiskt.' })
  expect(codes(await third.retried())).toEqual(['sie_opening_difference_booked'])
})

describe('a later year whose import booked a difference from its file', () => {

  /** 2024 stands with the split booked on it, and 2023 is about to be imported with the split already made. */
  async function booksWithSplitIn2024() {
    const books = booksWith2023()
    const file = sieFile(2024, SPLIT)
    expect((await books.import(file, { bookOpeningBalanceDifference: (await books.shown(file))!.differences })).state).toBe('completed')
    books.reverse(books.tables.journal_entries[0])
    return { books, lastYear: sieFile(2023, {}, { vouchers: [{ date: '2023-12-31', amounts: SPLIT }] }) }
  }

  it('is named by the next try when it could not be read', async () => {
    const { books, lastYear } = await booksWithSplitIn2024()
    books.whenVouchersAreIn(() => books.failing(COMPARISON, 1))
    const first = await books.import(lastYear)
    expect(first).toMatchObject({ state: 'reconciling', error: 'Senare räkenskapsår kunde inte kontrolleras. Ett nytt försök görs automatiskt.' })
    expect(codes(await first.retried())).toEqual(['sie_opening_difference_outdated'])
  })

  it('is said not to be checked when it never could', async () => {
    const { books, lastYear } = await booksWithSplitIn2024()
    books.whenVouchersAreIn(() => books.failing(COMPARISON))
    const last = (await untilSettled(await books.import(lastYear))).at(-1)!
    expect(last.state).toBe('completed')
    expect(codes(last)).toEqual(['sie_opening_difference_not_checked'])
    expectTold(last, 'sie_opening_difference_not_checked', /^Senare räkenskapsår kunde inte kontrolleras\. .* jämför det årets saldon med filen/)
  })
})
