import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  bookSkattekontoRows,
  skattekontoBulkHoldReason,
  splitSkattekontoBulk,
  summariseSkattekontoBulk,
} from '../skattekonto-bulk-book'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'

const IB_DATE = '2026-01-01'

const row = (overrides: Partial<SkattekontoTransactionWithSuggestion> = {}): SkattekontoTransactionWithSuggestion => ({
  id: 'row-1',
  company_id: 'company-1',
  transaktionsidentitet: null,
  dedup_key: 'key',
  transaktionsdatum: '2026-10-12',
  forfallodatum: null,
  ranteberakningsdatum: null,
  transaktionstext: 'Intäktsränta',
  belopp_skatteverket: 10,
  belopp_kronofogden: null,
  status: 'booked',
  journal_entry_id: null,
  is_ignored: false,
  source: 'api',
  file_import_id: null,
  imported_at: '2026-10-13T00:00:00Z',
  updated_at: '2026-10-13T00:00:00Z',
  match_suggestion: null,
  booking_suggestion: { account: '8314', label: 'Intäktsränta skattekonto' },
  ...overrides,
})

const hint = { journal_entry_id: 'je-1' } as NonNullable<SkattekontoTransactionWithSuggestion['match_suggestion']>

describe('which ticked skattekonto rows a bulk booking takes', () => {
  it('takes a carried-out, unbooked row with a proposal and no duplicate hint', () => {
    expect(skattekontoBulkHoldReason(row(), IB_DATE)).toBeNull()
    expect(skattekontoBulkHoldReason(row({ match_suggestion: undefined }), null)).toBeNull()
  })

  it.each([
    ['booked', row({ journal_entry_id: 'je-1' })],
    ['upcoming', row({ status: 'upcoming', booking_suggestion: undefined })],
    ['opening_balance', row({ transaktionsdatum: '2025-12-31' })],
    ['possible_duplicate', row({ match_suggestion: hint })],
    ['no_proposal', row({ booking_suggestion: null })],
    ['no_proposal', row({ booking_suggestion: undefined })],
  ] as const)('leaves out a row that is %s', (reason, held) => {
    expect(skattekontoBulkHoldReason(held, IB_DATE)).toBe(reason)
  })

  it('splits the selection in order and counts what it leaves out, most first', () => {
    const split = splitSkattekontoBulk(
      [
        row({ id: 'a' }),
        row({ id: 'b', match_suggestion: hint }),
        row({ id: 'c', booking_suggestion: null }),
        row({ id: 'd' }),
        row({ id: 'e', booking_suggestion: null }),
      ],
      IB_DATE,
    )
    expect(split.bookable.map((r) => r.id)).toEqual(['a', 'd'])
    expect(split.held).toEqual([
      { reason: 'no_proposal', count: 2 },
      { reason: 'possible_duplicate', count: 1 },
    ])
  })

  it('does not offer a row the server has refused again', () => {
    const split = splitSkattekontoBulk([row({ id: 'a' }), row({ id: 'b' })], null, new Set(['a']))
    expect(split.bookable.map((r) => r.id)).toEqual(['b'])
    expect(split.held).toEqual([{ reason: 'refused', count: 1 }])
  })
})

describe('the confirm summary', () => {
  it('groups by account and label, and sums to the öre', () => {
    const { groups, total } = summariseSkattekontoBulk([
      row({ belopp_skatteverket: 0.1 }),
      row({ belopp_skatteverket: 0.2 }),
      row({ belopp_skatteverket: -500, booking_suggestion: { account: '2510', account_name: 'Skatteskulder' } }),
      row({ belopp_skatteverket: 7, transaktionstext: 'Övrigt', booking_suggestion: { account: '3999' } }),
    ])
    expect(groups).toEqual([
      { label: 'Intäktsränta skattekonto', account: '8314', count: 2, sum: 0.3 },
      { label: 'Skatteskulder', account: '2510', count: 1, sum: -500 },
      { label: 'Övrigt', account: '3999', count: 1, sum: 7 },
    ])
    expect(total).toBe(-492.7)
  })
})

describe('a rot/rut set-off booked as its begäran payout', () => {
  const setOff = (recognised: number, lines: string[]) =>
    row({
      belopp_skatteverket: 3750,
      booking_suggestion: {
        account: '1513',
        label: 'Rot/rut-utbetalning',
        rot_rut_payout: {
          request_id: 'req-1',
          request_name: 'ROT 2026-09',
          leg: {
            requestId: 'req-1',
            requestName: 'ROT 2026-09',
            deductionType: 'rot',
            amount: 3750,
            recognition: {
              amount: recognised,
              lines: lines.map((account_number) => ({ account_number, debit_amount: 0, credit_amount: 1 })),
            },
          },
        },
      },
    })

  it('names the accounts the verifikat credits, not the rule account', () => {
    const { groups } = summariseSkattekontoBulk([setOff(3750, ['3001', '2611', '3001'])])
    expect(groups).toEqual([{ label: 'Rot/rut-utbetalning', account: '3001, 2611', count: 1, sum: 3750 }])
  })

  it('keeps 1513 for the part already on it, and apart from a plain set-off', () => {
    const plain = row({ belopp_skatteverket: 100, booking_suggestion: { account: '1513', label: 'Rot/rut-utbetalning' } })
    const { groups, total } = summariseSkattekontoBulk([setOff(1000, ['3001', '2611']), plain])
    expect(groups.map((g) => g.account)).toEqual(['1513, 3001, 2611', '1513'])
    expect(total).toBe(3850)
  })

  it('is read through the one helper by the single-row dialog too', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../components/skattekonto/SkattekontoBookDialog.tsx'), 'utf8')
    expect(src).toContain("from '@/lib/skatteverket/rot-rut-payout-accounts'")
    expect(src).not.toContain('function payoutCreditAccounts')
  })
})

describe('bookSkattekontoRows', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  const ids = Array.from({ length: 60 }, (_, i) => `row-${i}`)
  const sentIds = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body).ids as string[]
  const booksAll = async (_url: string, init: { body: string }) => {
    const sent = JSON.parse(init.body).ids as string[]
    return new Response(
      JSON.stringify({ data: { results: sent.map((id) => ({ id, ok: true, journal_entry_id: `je-${id}` })) } }),
    )
  }

  it('sends 25 rows at a time to the batch route, each row once, and reports progress', async () => {
    fetchMock.mockImplementation(booksAll)
    const progress: number[] = []
    const results = await bookSkattekontoRows(ids, (done) => progress.push(done))

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(
      Array(3).fill('/api/extensions/ext/skatteverket/skattekonto/transaktioner/bokfor-batch'),
    )
    expect([0, 1, 2].flatMap(sentIds)).toEqual(ids)
    expect([0, 1, 2].map((c) => sentIds(c).length)).toEqual([25, 25, 10])
    // Only the ids: no duplicate override ever goes with a bulk booking.
    expect(Object.keys(JSON.parse(fetchMock.mock.calls[0][1].body))).toEqual(['ids'])
    expect(progress).toEqual([25, 50, 60])
    expect(results).toHaveLength(60)
    expect(results.every((r) => r.ok)).toBe(true)
  })

  it('answers UNKNOWN for the rows of a chunk that failed, and books the others', async () => {
    fetchMock
      .mockImplementationOnce(booksAll)
      .mockImplementationOnce(async () => new Response(JSON.stringify({ error: 'Skattekontot förs inte i bokföringen.' }), { status: 409 }))
      .mockImplementationOnce(async () => {
        throw new TypeError('Failed to fetch')
      })
    const results = await bookSkattekontoRows(ids, () => {})

    expect(results.map((r) => r.id)).toEqual(ids)
    expect(results.slice(0, 25).every((r) => r.ok)).toBe(true)
    expect(results.slice(25).every((r) => !r.ok && r.error_code === 'UNKNOWN')).toBe(true)
    expect(results[25].error_message).toBeTruthy()
    expect(results[50].error_message).toBeUndefined()
  })

  it('keeps the server answer per row', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            results: [
              { id: 'a', ok: true, journal_entry_id: 'je-a' },
              { id: 'b', ok: false, error_code: 'PERIOD_LOCKED', error_message: 'Perioden är låst.' },
            ],
          },
        }),
      ),
    )
    const results = await bookSkattekontoRows(['a', 'b'], () => {})
    expect(results[1]).toMatchObject({ id: 'b', error_code: 'PERIOD_LOCKED', error_message: 'Perioden är låst.' })
  })
})

/*
 * The two lists book many rows through this module, never through a rule, a
 * summary or a call of their own.
 */
describe('the lists that book many skattekonto rows', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '../../../', rel), 'utf8')

  it.each(['app/(dashboard)/transactions/page.tsx', 'app/(dashboard)/skattekonto/page.tsx'])('%s', (rel) => {
    const src = read(rel)
    expect(src).toContain('splitSkattekontoBulk(')
    expect(src).toContain('bookSkattekontoRows(')
    expect(src).toContain('<SkattekontoBulkBookDialog')
    expect(src).not.toContain('/bokfor-batch')
  })

  it('the skattekonto page has nothing to tick when the skattekonto is kept outside the books', () => {
    const src = read('app/(dashboard)/skattekonto/page.tsx')
    expect(src).toMatch(/const selectableIds = useMemo\(\s*\(\) =>\s*tx\?\.in_books === false\s*\? \[\]/)
  })

  it('never cuts off the account in the confirm', () => {
    expect(read('components/skattekonto/SkattekontoBulkBookDialog.tsx')).not.toContain('truncate')
  })

  it('has a sentence for every reason a row is left out, in both languages', () => {
    for (const locale of ['sv', 'en']) {
      const messages = JSON.parse(read(`messages/${locale}.json`)).skattekonto as Record<string, string>
      for (const reason of ['booked', 'upcoming', 'opening_balance', 'refused', 'possible_duplicate', 'no_proposal']) {
        expect(messages[`bulk_held_${reason}`], `${locale} ${reason}`).toBeTruthy()
      }
    }
  })
})
