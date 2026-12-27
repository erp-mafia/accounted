import { describe, expect, it, vi } from 'vitest'
import type { OperationContext } from '@/lib/operations/types'
import type { MomsPeriod } from '@/types'
import { createRowsMockSupabase, makeVatRegistration, vatRegistrationRow } from '@/tests/helpers'

const PER_EURO: Record<string, number> = { EUR: 1, SEK: 10, PLN: 4 }
vi.mock('@/lib/currency/ecb', () => ({
  fetchLastEcbEuroRates: async (currency: string, days: string[]) => ({ ok: true, rates: new Map(days.map((date) => [date, { currency, rate: PER_EURO[currency], date }])) }),
}))

import { vatRegistrationReport } from '../load'

/**
 * What the loader reads beside the period's own verifikat, on rows in memory.
 * The whole of it runs on real Postgres in
 * tests/pg/vat-registration-report.pg.test.ts.
 */
const COMPANY = 'company-1'
const { vat_registration_id } = makeVatRegistration()

interface Verifikat {
  id: string
  entry_date: string
  lines: Array<[account: string, debit: number]>
  source_type?: string
  source_id?: string
  reverses_id?: string
  correction_of_id?: string
  status?: 'posted' | 'reversed'
}

/** The report of a period of 2026: the third quarter unless another is asked for. `reads`: the first day of every read of the books. */
async function reportFor(
  verifikat: Verifikat[],
  supplier_invoices: Array<Record<string, unknown>> = [],
  [period_type, period]: [MomsPeriod, number] = ['quarterly', 3],
  reads: string[] = [],
  registration = makeVatRegistration(),
) {
  const entries = verifikat.map(({ lines, ...entry }) => ({
    company_id: COMPANY, voucher_series: 'A', voucher_number: 1, description: entry.id, status: 'posted', source_type: 'manual', source_id: null, reverses_id: null, correction_of_id: null, ...entry,
    lines: lines.map(([account_number, debit], i) => ({ id: `${entry.id}-${i}`, account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })),
  }))
  const { supabase, setTable } = createRowsMockSupabase({
    vat_registrations: [vatRegistrationRow(registration)], journal_entries: entries, journal_entry_lines: [], invoices: [], fiscal_periods: [],
    supplier_invoices: supplier_invoices.map((invoice) => ({ company_id: COMPANY, vat_registration_id, ...invoice })),
    ledger_account_days: entries.flatMap(({ entry_date, lines }) => lines.map((line) => ({ company_id: COMPANY, entry_date, account_number: line.account_number, debit: line.debit_amount, credit: line.credit_amount }))),
  })
  setTable('rpc:ledger_account_days_ready', { data: true })
  setTable('rpc:get_entries_with_account_lines', ([call]) => {
    const { p_start, p_end, p_accounts } = call!.args[0] as { p_start: string; p_end: string; p_accounts: string[] }
    reads.push(p_start)
    return { data: entries.filter((entry) => entry.entry_date >= p_start && entry.entry_date <= p_end && entry.lines.some((line) => p_accounts.includes(line.account_number))) }
  })
  const log = { error: (...said: unknown[]) => { throw new Error(said.map(String).join(' ')) } }
  const outcome = await vatRegistrationReport({ supabase, companyId: COMPANY, userId: 'user-1', log } as unknown as OperationContext, { vat_registration_id, period_type, year: 2026, period })
  if (!outcome.ok) throw new Error(outcome.code)
  return outcome.data
}

describe('an amount booked in kronor alone', () => {
  const sale: Verifikat = { id: 'sale', entry_date: '2026-08-10', lines: [['1930', 1_210], ['3110', -1_000], ['2680', -210]] }

  it.each([
    ['euro, at what the ECB says of the krona', 'EUR', { base: 100, vat: 21 }],
    // 10 kronor and 4 zloty per euro: 2.50 kronor per zloty.
    ['another currency, through what a euro was in each of the two', 'PLN', { base: 400, vat: 84 }],
  ])('is translated to %s', async (_how, currency, expected) => {
    expect(await reportFor([sale], [], undefined, undefined, makeVatRegistration({ currency }))).toMatchObject({
      sales: [{ ...expected, base_sek: 1_000, vat_sek: 210 }], exchange: { translated_vouchers: 1, source: 'ecb', missing_vouchers: 0 },
    })
  })
})

describe('what the filing period before left to settle', () => {
  // A supplier credited 1 000 of VAT and nothing else in May, booked as 1 000 and corrected to 500, with 5 000 of older VAT on the account.
  const spring: Verifikat[] = [
    { id: 'older', entry_date: '2026-02-10', lines: [['4010', 25_000], ['2682', 5_000], ['1930', -30_000]] },
    { id: 'credited', entry_date: '2026-05-20', source_type: 'supplier_credit_note', source_id: 'credit-note', status: 'reversed', lines: [['2440', 1_000], ['2682', -1_000]] },
    { id: 'storno', entry_date: '2026-05-20', source_type: 'storno', reverses_id: 'credited', lines: [['2682', 1_000], ['2440', -1_000]] },
    { id: 'corrected', entry_date: '2026-05-20', source_type: 'correction', correction_of_id: 'credited', lines: [['2440', 500], ['2682', -500]] },
  ]
  const creditNote = (registration_journal_entry_id: string) => ({
    id: 'credit-note', status: 'credited', is_credit_note: true, currency: 'SEK', exchange_rate: null, registration_purchase: 'local_vat', invoice_date: '2026-05-20', delivery_date: null,
    credited_invoice_id: null, registration_journal_entry_id, payment_journal_entry_id: null, items: [{ account_number: '4010', line_total: 0, vat_rate: 0.21, vat_amount: 1_000, reverse_charge_rate: null, reverse_charge_deduction_share: null }],
  })
  const paid: Verifikat = { id: 'paid', entry_date: '2026-08-10', lines: [['2682', 500], ['1930', -500]] }

  it.each([
    ['the invoice names the rättelse', 'corrected'],
    ['the invoice still names the first verifikat, in a locked period', 'credited'],
  ])('is a corrected credit note’s, and its payment is no VAT: %s', async (_how, link) => {
    expect(await reportFor([...spring, paid], [creditNote(link)])).toMatchObject({
      settlements: [{ input_vat_sek: 500 }], totals: { input_vat_sek: 0 }, warnings: [], nil_return: true,
    })
  })

  it('is nothing once the rättelse is reversed too: what is paid then is VAT', async () => {
    const reversed: Verifikat = { id: 'reversed', entry_date: '2026-06-02', source_type: 'storno', reverses_id: 'corrected', lines: [['2682', 500], ['2440', -500]] }
    expect(await reportFor([...spring, reversed, paid], [creditNote('corrected')])).toMatchObject({ settlements: [], totals: { input_vat_sek: 500 } })
  })
})

describe('VAT taken off against a supplier, as much as July left', () => {
  const summer: Verifikat[] = [
    { id: 'july', entry_date: '2026-07-06', lines: [['4010', 3_000], ['2682', 630], ['1930', -3_630]] },
    { id: 'august', entry_date: '2026-08-05', lines: [['4010', 1_000], ['2682', 210], ['1930', -1_210]] },
    { id: 'claimed', entry_date: '2026-08-20', lines: [['2440', 630], ['2682', -630]] },
  ]

  it('is the refund of July when the return is filed every month', async () => {
    expect(await reportFor(summer, [], ['monthly', 8])).toMatchObject({ settlements: [{ input_vat_sek: -630 }], unplaced: [], totals: { input_vat_sek: 210 }, warnings: [] })
  })

  it.each<[MomsPeriod, number]>([['quarterly', 3], ['yearly', 1]])('is not placed when July is no period of its own, and the report says what it assumed: %s', async (...period) => {
    expect(await reportFor(summer, [], period)).toMatchObject({
      settlements: [], unplaced: [{ input_vat_sek: -630 }], totals: { input_vat_sek: 840 },
      warnings: [{ code: 'vat_without_purchase', message_sv: expect.stringContaining('en deklaration per kvartal.'), message_en: expect.stringContaining('one return per quarter.') }],
    })
  })

  it('is the refund of a quarter in the figures of the whole year too', async () => {
    // July and August left 630 + 210 = 840, claimed in October.
    const claimed: Verifikat = { id: 'claimed', entry_date: '2026-10-12', lines: [['2440', 840], ['2682', -840]] }
    expect(await reportFor([...summer.slice(0, 2), claimed], [], ['yearly', 1])).toMatchObject({ settlements: [{ input_vat_sek: -840 }], unplaced: [], totals: { input_vat_sek: 840 }, warnings: [] })
  })
})

describe('a reversal whose original is older than what the report reads', () => {
  // A supplier took back more than was bought: the first quarter ended 500 below zero.
  const returned: Verifikat = { id: 'returned', entry_date: '2026-03-10', lines: [['2440', 3_000], ['4010', -2_500], ['2682', -500]] }
  const paid = (account: string, entry_date = '2026-04-20', id = 'paid'): Verifikat => ({ id, entry_date, lines: [['2682', 500], [account, -500]] })
  const reversal = (of: Verifikat, entry_date: string, id = 'reversal'): Verifikat =>
    ({ id, entry_date, source_type: 'storno', reverses_id: of.id, lines: of.lines.map(([account, debit]): [string, number] => [account, -debit]) })
  const bought = (entry_date: string, vat: number): Verifikat => ({ id: `bought-${entry_date}`, entry_date, lines: [['4010', 5 * vat], ['2682', vat], ['1930', -6 * vat]] })
  const settled = (input_vat_sek: number) => ({ settlements: [{ input_vat_sek }], unplaced: [], totals: { input_vat_sek: 0 }, warnings: [] })
  const counted = (input_vat_sek: number) => ({ settlements: [], unplaced: [], totals: { input_vat_sek }, warnings: [] })

  it.each([['the bank', '1930'], ['a supplier’s account', '2440']])('takes back what the payment was: no VAT when it paid a quarter below zero from %s, half a year before', async (_how, account) => {
    const payment = paid(account)
    const books = [returned, payment, reversal(payment, '2026-10-12')]
    expect(await reportFor(books, [], ['quarterly', 2])).toMatchObject(settled(500))
    expect(await reportFor(books, [], ['quarterly', 4])).toMatchObject(settled(-500))
    // The same bill when nothing was owed is VAT charged by Customs, deducted in April and taken back in October.
    const customs = books.slice(1)
    expect(await reportFor(customs, [], ['quarterly', 2])).toMatchObject(counted(500))
    expect(await reportFor(customs, [], ['quarterly', 4])).toMatchObject(counted(-500))
  })

  it('does so in the quarter after the payment too, when older VAT hides what it was for', async () => {
    const payment = paid('1930')
    const books = [bought('2026-01-15', 5_000), returned, payment, reversal(payment, '2026-08-10')]
    // The first quarter added 4 500 in all: the payment was for no quarter, and is VAT both ways.
    expect(await reportFor(books, [], ['quarterly', 2])).toMatchObject(counted(500))
    expect(await reportFor(books, [], ['quarterly', 3])).toMatchObject(counted(-500))
    // Bought the quarter before, the 5 000 leaves the first quarter 500 below zero by itself.
    const older = [bought('2025-11-15', 5_000), ...books.slice(1)]
    expect(await reportFor(older, [], ['quarterly', 2])).toMatchObject(settled(500))
    expect(await reportFor(older, [], ['quarterly', 3])).toMatchObject(settled(-500))
  })

  it('leaves it to be paid again, whatever was bought since', async () => {
    const payment = paid('1930')
    const books = [returned, payment, reversal(payment, '2026-08-10'), bought('2026-09-01', 300), paid('1930', '2026-10-12', 'again')]
    expect(await reportFor(books, [], ['quarterly', 4])).toMatchObject(settled(500))
  })

  it('claims again what it takes back of a refund booked on a supplier’s account', async () => {
    const claimed: Verifikat = { id: 'claimed', entry_date: '2026-04-20', lines: [['2440', 500], ['2682', -500]] }
    const books = [bought('2026-03-10', 500), claimed, reversal(claimed, '2026-10-12')]
    expect(await reportFor(books, [], ['quarterly', 2])).toMatchObject(settled(-500))
    expect(await reportFor(books, [], ['quarterly', 4])).toMatchObject(settled(500))
  })

  it('books the payment again when it reverses a reversal, and the VAT when that was VAT', async () => {
    const payment = paid('1930')
    const first = reversal(payment, '2026-05-04', 'first')
    const second = reversal(first, '2026-10-12', 'second')
    expect(await reportFor([returned, payment, first, second], [], ['quarterly', 4])).toMatchObject(settled(500))
    expect(await reportFor([payment, first, second], [], ['quarterly', 4])).toMatchObject(counted(500))
    // Whatever older VAT there is, nothing suggests a purchase typed as a settlement.
    expect(await reportFor([bought('2025-11-15', 5_000), returned, payment, first, second], [], ['quarterly', 4])).toMatchObject(settled(500))
    // In one quarter the first two cancel, and the third stands.
    const quarter = [payment, first, reversal(first, '2026-06-01', 'second')]
    expect(await reportFor(quarter, [], ['quarterly', 2])).toMatchObject({ ...counted(500), tie_out: { ok: true } })
  })

  it('reads a payment that was itself possible only after such a reversal', async () => {
    // Paid in April, reversed in August, paid again in October and reversed again the year after: each is read from the one before.
    const payment = paid('1930')
    const again = paid('1930', '2026-07-20', 'again')
    const books = [returned, payment, reversal(payment, '2026-07-06'), bought('2026-07-10', 300), again, reversal(again, '2026-12-10', 'last')]
    expect(await reportFor(books, [], ['monthly', 7])).toMatchObject({ settlements: [{ input_vat_sek: -500 }, { input_vat_sek: 500 }], totals: { input_vat_sek: 300 }, warnings: [] })
    expect(await reportFor(books, [], ['monthly', 12])).toMatchObject(settled(-500))
  })

  it('reads each earlier period once, however many ask for it', async () => {
    // Two bills from Customs every month, one reversed a month later and one two months later.
    const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`)
    const books = months.flatMap((month, i) => [1, 2].flatMap((later) => {
      const bill = paid('1930', `${month}-0${later}`, `${month}-${later}`)
      return months[i + later] ? [bill, reversal(bill, `${months[i + later]}-20`, `${bill.id}-reversed`)] : [bill]
    }))
    const reads: string[] = []
    expect(await reportFor(books, [], ['monthly', 12], reads)).toMatchObject({ settlements: [], unplaced: [], totals: { input_vat_sek: 0 }, warnings: [] })
    // Its own verifikat, and the ones of the month before it.
    expect(reads.length).toBeLessThanOrEqual(2 * months.length)
  })

  it('is named, and in no figure, when it is dated in a quarter before its original', async () => {
    const payment = paid('1930', '2026-07-05')
    expect(await reportFor([returned, payment, reversal(payment, '2026-06-30')], [], ['quarterly', 2])).toMatchObject({
      settlements: [], unplaced: [{ output_vat_sek: 0, input_vat_sek: -500 }], totals: { input_vat_sek: 0 }, warnings: [{ code: 'vat_without_purchase' }],
    })
    // A refund for more sales credited than made, and for what was bought.
    const refund: Verifikat = { id: 'refund', entry_date: '2026-07-05', lines: [['1930', 500], ['2680', -100], ['2682', -400]] }
    expect(await reportFor([refund, reversal(refund, '2026-06-30')], [], ['quarterly', 2])).toMatchObject({
      settlements: [], unplaced: [{ output_vat_sek: -100, input_vat_sek: 400 }], totals: { output_vat_sek: 0, input_vat_sek: 0 }, warnings: [{ code: 'vat_without_purchase' }],
    })
  })
})
