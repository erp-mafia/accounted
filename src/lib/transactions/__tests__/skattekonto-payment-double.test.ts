import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { VOUCHER_DUPLICATE_DATE_WINDOW_DAYS } from '../booking-duplicate-detection'
import {
  PAYMENT_DOUBLE_WINDOW_DAYS,
  detectSkattekontoPaymentDouble,
  pickPaymentsElsewhere,
  skatteverketPaymentOf,
} from '../skattekonto-payment-double'
import { skattekontoTaxDoubleAgentMessage, type BookingCounterLine, type MonthEntryLine } from '../skattekonto-tax-double'

/**
 * A payment to Skatteverket booked from the skattekonto lands on the primary
 * bank account (1935 here); its bank row lies on 1930. Booking the row books
 * the payment a second time, and the bank-line half looks on 1930 only.
 */

const COMPANY = 'company-1'
const DATE = '2026-06-11'

function entry(id: string, over: Partial<MonthEntryLine['journal_entry']> = {}): MonthEntryLine['journal_entry'] {
  return {
    id,
    entry_date: '2026-06-12',
    description: 'Skattekonto: Inbetalning bokförd 260611',
    voucher_series: 'A',
    voucher_number: 14,
    source_type: 'tax_account',
    reverses_id: null,
    ...over,
  }
}

/** [account, net], debit positive. */
type Net = [string, number]
const lines = (e: MonthEntryLine['journal_entry'], nets: Net[]): MonthEntryLine[] =>
  nets.map(([account_number, net]) => ({
    account_number,
    debit_amount: Math.max(net, 0),
    credit_amount: Math.max(-net, 0),
    journal_entry: e,
  }))
const kontering = (nets: Net[]): BookingCounterLine[] => nets.map(([account_number, net]) => ({ account_number, net }))

const PAYMENT: Net[] = [['1630', 3043], ['1930', -3043]]
const ELSEWHERE: Net[] = [['1630', 3043], ['1935', -3043]]

describe('skatteverketPaymentOf', () => {
  it('is a payment when Skatteverket\'s side goes against the bank\'s, either way', () => {
    expect(skatteverketPaymentOf(kontering(PAYMENT))).toEqual({ ore: -304300, bankAccounts: new Set(['1930']) })
    expect(skatteverketPaymentOf(kontering([['2510', 3043], ['1930', -3043]]))?.ore).toBe(-304300)
    expect(skatteverketPaymentOf(kontering([['1930', 900], ['1630', -900]]))?.ore).toBe(90000)
  })

  it.each<[string, Net[]]>([
    ['a rent payment', [['5010', 3043], ['1930', -3043]]],
    ['a salary payout that withholds tax', [['7010', 4000], ['2710', -957], ['1930', -3043]]],
    ['a charge on the skattekonto, no bank', [['2650', 3043], ['1630', -3043]]],
    ['a transfer between bank accounts', [['1930', -3043], ['1935', 3043]]],
    ['no lines', []],
  ])('%s is none', (_what, nets) => {
    expect(skatteverketPaymentOf(kontering(nets))).toBeNull()
  })
})

describe('pickPaymentsElsewhere', () => {
  const payment = skatteverketPaymentOf(kontering(PAYMENT))!
  const pick = (...found: MonthEntryLine[][]) => pickPaymentsElsewhere(DATE, payment, found.flat()).map((f) => [f.entry.id, f.paidFrom])

  it('finds the same payment on another bank account, against the skattekonto or a tax account', () => {
    expect(pick(lines(entry('a'), ELSEWHERE))).toEqual([['a', '1935']])
    expect(pick(lines(entry('b', { source_type: 'import' }), [['2012', 3043], ['1933', -3043]]))).toEqual([['b', '1933']])
    expect(pick(lines(entry('c', { source_type: 'correction' }), [['2510', 3043], ['1935', -3043]]))).toEqual([['c', '1935']])
  })

  it.each<[string, MonthEntryLine[][]]>([
    ['another amount', [lines(entry('x'), [['1630', 3044], ['1935', -3044]])]],
    ['the other direction', [lines(entry('x'), [['1635', 0], ['1935', 3043], ['1630', -3043]])]],
    ['the row\'s own account (the bank-line half answers)', [lines(entry('x'), PAYMENT)]],
    ['another payment of the amount', [lines(entry('x'), [['2440', 3043], ['1935', -3043]])]],
    ['a storno', [lines(entry('x', { source_type: 'storno', reverses_id: 'y' }), ELSEWHERE)]],
    ['an ingående balans', [lines(entry('x', { source_type: 'opening_balance' }), ELSEWHERE)]],
    ['a verifikat another one takes back', [lines(entry('x'), ELSEWHERE), lines(entry('y'), [['1935', 3043], ['1630', -3043]])]],
  ])('%s is none', (_what, found) => {
    expect(pick(...found)).toEqual([])
  })

  it('a refund from another account does not take the payment back', () => {
    expect(pick(lines(entry('a'), ELSEWHERE), lines(entry('y'), [['1940', 3043], ['1630', -3043]]))).toEqual([['a', '1935']])
  })

  it('lists the nearest day first, then the lowest id', () => {
    const far = lines(entry('a', { entry_date: '2026-06-17' }), ELSEWHERE)
    expect(pick(far, lines(entry('c'), ELSEWHERE), lines(entry('b'), ELSEWHERE)).map(([id]) => id)).toEqual(['b', 'c', 'a'])
  })

  it('leaves out the verifikat of the run itself', () => {
    expect(pickPaymentsElsewhere(DATE, payment, lines(entry('a'), ELSEWHERE), new Set(['a']))).toEqual([])
  })
})

describe('detectSkattekontoPaymentDouble', () => {
  const target = { id: 'tx-1', date: DATE, amount: -3043, currency: 'SEK', cash_account_id: 'ca-1', counter_lines: kontering(PAYMENT) } as never
  const asRows = (id: string, nets: Net[]) =>
    lines(entry(id), nets).map(({ journal_entry: _e, ...l }, i) => (void _e, { ...l, id: `${id}-${i}`, journal_entry_id: id }))

  it('looks the bank-line half\'s days around the row', () => {
    expect(PAYMENT_DOUBLE_WINDOW_DAYS).toBe(VOUCHER_DUPLICATE_DATE_WINDOW_DAYS)
  })

  it('returns the verifikat that books the payment elsewhere and has no bank row', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [entry('je-1')] })
    enqueue({ data: asRows('je-1', ELSEWHERE) })
    enqueue({ data: [] })
    enqueue({ data: [] })
    const found = await detectSkattekontoPaymentDouble(supabase as never, COMPANY, target)
    expect(found).toMatchObject({
      journal_entry_id: 'je-1',
      transaction_id: null,
      voucher_label: 'A14',
      entry_date: '2026-06-12',
      amount: 3043,
      amount_verified: true,
      skattekonto: { paid_from: '1935' },
    })
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['company_id', COMPANY])
    expect(findCalls('journal_entries', 'gte')).toEqual([['entry_date', '2026-06-04']])
    expect(findCalls('journal_entries', 'lte')).toEqual([['entry_date', '2026-06-18']])
    expect(skattekontoTaxDoubleAgentMessage(found!)).toMatch(/bokför redan 3\s043,00 kr på bankkonto 1935/)
  })

  it('names no number for a draft', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [entry('je-1', { voucher_number: 0 })] })
    enqueue({ data: asRows('je-1', ELSEWHERE) })
    enqueue({ data: [] })
    enqueue({ data: [] })
    expect(await detectSkattekontoPaymentDouble(supabase as never, COMPANY, target)).toMatchObject({ journal_entry_id: 'je-1', voucher_label: '' })
  })

  it('passes over one with a bank row of its own: that is another payment', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [entry('je-1'), entry('je-2', { entry_date: '2026-06-16', voucher_number: 20 })] })
    enqueue({ data: [...asRows('je-1', ELSEWHERE), ...asRows('je-2', ELSEWHERE)] })
    enqueue({ data: [] })
    enqueue({ data: [{ id: 'tx-9', journal_entry_id: 'je-1', amount: -3043, currency: 'SEK', cash_account_id: 'ca-2' }] })
    expect((await detectSkattekontoPaymentDouble(supabase as never, COMPANY, target))?.journal_entry_id).toBe('je-2')
  })

  it('reads nothing for any other kontering', async () => {
    const { supabase, calls } = createQueuedMockSupabase()
    const rent = { ...(target as object), counter_lines: kontering([['5010', 3043], ['1930', -3043]]) } as never
    expect(await detectSkattekontoPaymentDouble(supabase as never, COMPANY, rent)).toBeNull()
    expect(await detectSkattekontoPaymentDouble(supabase as never, COMPANY, { ...(target as object), counter_lines: undefined } as never)).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it.each(['entries', 'bank rows'])('never warns or throws when the %s cannot be read', async (which) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    if (which === 'entries') enqueue({ error: { message: 'boom' } })
    else {
      enqueue({ data: [entry('je-1')] })
      enqueue({ data: asRows('je-1', ELSEWHERE) })
      enqueue({ error: { message: 'boom' } })
    }
    await expect(detectSkattekontoPaymentDouble(supabase as never, COMPANY, target)).resolves.toBeNull()
  })
})
