/**
 * A credit of an invoice whose öresavrundning was booked when it was paid, not
 * when it was issued: kontantmetoden, where 999,75 kr is invoiced as 1 000 kr
 * and the verifikat of the 1 000 kr puts the 0,25 on 3740. The full credit
 * takes them back, so the refund is the 1 000 kr the customer paid and the
 * kreditfaktura prints, and 3740 keeps nothing. Credited in parts, the last
 * part takes back what the invoice still holds (invoiceHeldOre).
 */
import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { roundOre } from '@/lib/money'
import { creditNoteBookedOre, refundLedgerAmount } from '@/lib/invoices/credit-note-refund-plan'
import { buildCreditNoteLines, buildInvoiceCashLines } from '../invoice-lines'
import { creditNoteIssueOre, invoiceHeldOre } from '../ledger-carried-sek'
import { overpaymentLine } from '../overpayment'
import { buildRotRutPayoutLines } from '../rot-rut-entries'
import type { Invoice } from '@/types'

type Line = { account_number: string; debit_amount: number; credit_amount: number; line_description?: string; sort_order?: number }

const INVOICE = {
  id: 'inv-1',
  invoice_number: '101',
  currency: 'SEK',
  exchange_rate: null,
  vat_treatment: 'standard_25',
  subtotal: 799.8,
  vat_amount: 199.95,
  total: 999.75,
  items: [{ id: 'item-1', description: 'Konsult', quantity: 1, unit_price: 799.8, line_total: 799.8, vat_rate: 25, vat_amount: 199.95 }],
} as unknown as Invoice
const CREDIT = {
  ...INVOICE,
  id: 'cr-1',
  credited_invoice_id: 'inv-1',
  subtotal: -799.8,
  vat_amount: -199.95,
  total: -999.75,
  items: [{ ...INVOICE.items![0], quantity: -1, line_total: -799.8, vat_amount: -199.95 }],
} as unknown as Invoice

const paid = (received: number) => buildInvoiceCashLines(INVOICE, 'enskild_firma', 'Kund', '1930', received).lines as Line[]
const net = (lines: readonly Line[], account: string) =>
  roundOre(lines.filter((l) => l.account_number === account).reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0))

interface Books {
  /** The original as the invoices table holds it. */
  original?: Record<string, unknown>
  /** The lines of the verifikat each payment row names; null: not live. */
  payments?: Array<Line[] | null>
  /** Another invoice is settled by the first of them. */
  shared?: boolean
  /** The first of them is a credit note's own: its credit was set off. */
  setOff?: boolean
  /** Null: the customer wrote the invoice, under a number of its own. */
  number?: string | null
  /** What the issue verifikat put on 151x; absent under kontantmetoden. */
  issuedAt?: number
  /** False: 3740 is switched off in the kontoplan. */
  oreAccount?: boolean
}

function books({
  original,
  payments = [paid(1000)],
  shared = false,
  setOff = false,
  number = '101',
  issuedAt,
  oreAccount = true,
}: Books = {}) {
  const facts = { currency: 'SEK', total: 999.75, deduction_total: 0, ...original }
  return createTableMockSupabase({
    'rpc:invoice_issue_receivable_sek': { data: issuedAt === undefined ? [] : [{ invoice_id: 'inv-1', sek: issuedAt, ...facts }] },
    // The documents booked on the payments' verifikat: a credit note's own, or no credit note at all.
    invoices:
      payments.length > 0
        ? [{ data: [{ journal_entry_id: 'je-0', credited_invoice_id: setOff ? 'inv-2' : null, total: setOff ? -300.4 : 999.75 }] }, { data: facts }]
        : { data: facts },
    chart_of_accounts: { data: { is_active: oreAccount } },
    invoice_payments: [
      { data: payments.map((_, i) => ({ journal_entry_id: `je-${i}`, invoice: { invoice_number: number } })) },
      { data: shared ? [{ journal_entry_id: 'je-0' }] : [] },
    ],
    'rpc:live_journal_entry': payments.map((lines, i) => ({ data: [{ entry_id: lines ? `je-${i}` : null }] })),
    journal_entries: payments.filter((lines) => lines !== null).map((lines) => ({ data: { status: 'posted', lines } })),
  })
}

const ore = (state?: Books, credit: Invoice = CREDIT) => creditNoteIssueOre(books(state).supabase as never, 'co-1', credit)

/** The rows of a payment that put `ore` on 3740: credited is a gain, debited gives öre back. */
const booking = (ore: number): Line[] =>
  ore === 0
    ? []
    : [{ account_number: '3740', debit_amount: Math.max(0, -ore), credit_amount: Math.max(0, ore), line_description: 'Öresavrundning' }]
/** An invoice's rows in a verifikat of several (match_batch_allocate). */
const cleared = (number: string, receivable: number, ore: number): Line[] => [
  { account_number: '1510', debit_amount: 0, credit_amount: receivable, line_description: `Faktura ${number}` },
  ...booking(ore),
]
/** A verifikat of several, its rows as the database may answer them: in any order. */
const batch = (...documents: Line[][]): Line[] =>
  documents
    .flat()
    .map((line, sort_order) => ({ ...line, sort_order }))
    .reverse()
/** A payment rounded up by a krona or more, kept on 3740. */
const kept = (excess: number) => overpaymentLine(excess, '3740') as Line
/** 900 kr from Skatteverket for a begäran of 900,40, in the same deposit. */
const payout = buildRotRutPayoutLines({
  bankAccount: '1930',
  legs: [{ requestId: 'begaran-1', requestName: 'Rot 1', deductionType: 'rot', amount: 900, oreRounding: 0.4 }],
}).lines.slice(1) as Line[]

describe('creditNoteIssueOre: the öre booked when the invoice was paid', () => {
  it('sold, paid, credited and refunded under kontantmetoden: every account ends at zero', async () => {
    const mirror = await ore()
    expect(mirror).toBe(0.25)
    const credit = buildCreditNoteLines(CREDIT, 'enskild_firma', 'C-1', { oreRounding: { mirror } }) as Line[]
    expect(net(credit, '1510')).toBe(-1000)
    const refund = refundLedgerAmount({ owed: 999.75, settlesCredit: true }, creditNoteBookedOre(CREDIT.total, credit))
    expect(refund).toBe(1000)
    const all = [
      ...paid(1000),
      ...credit,
      { account_number: '1510', debit_amount: refund, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: refund },
    ]
    for (const account of new Set(all.map((l) => l.account_number))) expect([account, net(all, account)]).toEqual([account, 0])
  })

  it('sold, paid, credited in two parts and refunded twice: every account ends at zero', async () => {
    // Three of ten hours, 239,94 + 59,99, then the other seven, 559,86 + 139,96.
    const part = (net: number, vat: number, taken: number | null) =>
      ({
        ...CREDIT,
        subtotal: -net,
        vat_amount: -vat,
        total: roundOre(-net - vat),
        credited_ore_rounding: taken,
        items: [{ ...CREDIT.items![0], line_total: -net, vat_amount: -vat }],
      }) as unknown as Invoice
    const [first, last] = [part(239.94, 59.99, null), part(559.86, 139.96, -0.25)]
    expect(await ore(undefined, first)).toBe(0)
    expect(await ore(undefined, last)).toBe(0.25)

    const all = [...paid(1000)]
    const refunds = []
    for (const [credit, mirror] of [[first, 0], [last, 0.25]] as const) {
      const lines = buildCreditNoteLines(credit, 'enskild_firma', 'C-1', { oreRounding: { mirror } }) as Line[]
      const refund = refundLedgerAmount({ owed: -credit.total, settlesCredit: true }, creditNoteBookedOre(credit.total, lines))
      refunds.push(refund)
      all.push(
        ...lines,
        { account_number: '1510', debit_amount: refund, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: refund },
      )
    }
    // 299,93 + 700,07 is the 1 000 that came in.
    expect(refunds).toEqual([299.93, 700.07])
    for (const account of new Set(all.map((l) => l.account_number))) expect([account, net(all, account)]).toEqual([account, 0])
  })

  it('a partial credit note books what it prints, also one that credits every row', async () => {
    // Paid with 999,75 to the öre: that payment took back the 0,25 the issue booked.
    const mock = books({ issuedAt: 1000, payments: [paid(999.75)] })
    const every = { ...CREDIT, ore_rounding: false, items: [{ ...CREDIT.items![0], credited_item_id: 'row-1' }] } as unknown as Invoice
    const booked = (taken: number | null) =>
      creditNoteIssueOre(mock.supabase as never, 'co-1', { ...every, credited_ore_rounding: taken })
    expect(await booked(null)).toBe(0)
    expect(await booked(-0.25)).toBe(0.25)
    expect(mock.calls).toEqual([])
  })

  it('rounded down: 1 000,40 paid with 1 000 is credited at 1 000', async () => {
    const loss: Line[] = [{ account_number: '3740', debit_amount: 0.4, credit_amount: 0 }]
    expect(await ore({ original: { total: 1000.4 }, payments: [loss] }, { ...CREDIT, total: -1000.4, vat_amount: -200.6 } as Invoice)).toBe(-0.4)
  })

  it('counts every payment of the invoice', async () => {
    expect(await ore({ payments: [[{ account_number: '1930', debit_amount: 400, credit_amount: 0 }], paid(1000)] })).toBe(0.25)
  })

  it('an invoice issued at its exact total and paid with the rounded one is the same case', async () => {
    expect(await ore({ issuedAt: 999.75 })).toBe(0.25)
  })

  it('the öre the issue booked come first, and the payment is not read', async () => {
    const mock = books({ issuedAt: 1000 })
    expect(await creditNoteIssueOre(mock.supabase as never, 'co-1', CREDIT)).toBe(0.25)
    expect(mock.calls.map((call) => call.table)).not.toContain('invoice_payments')
  })

  it('paid together with another invoice: the öre after its own rows are its own', async () => {
    const own = paid(1000).filter((line) => line.account_number !== '1930')
    const other = own.map((line) => ({ ...line, line_description: line.line_description?.replace('101', '102') }))
    expect(await ore({ shared: true, payments: [batch(own, other)] })).toBe(0.25)
    expect(await ore({ shared: true, payments: [batch(other, own.slice(0, -1))] })).toBe(0)
  })

  it('a self-billed invoice, which a deposit names by no number: its öre when it is alone, none beside others', async () => {
    const selfBilled = { issuedAt: 999.75, number: null }
    expect(await ore({ ...selfBilled, payments: [batch(cleared('', 999.75, 0.25))] })).toBe(0.25)
    expect(await ore({ ...selfBilled, shared: true, payments: [batch(cleared('', 999.75, 0), cleared('', 500.75, 0.25))] })).toBe(0)
  })

  it.each(['Öresavrundning faktura 101 (Kunden AB)', 'Kronutjämning', 'Avrundning'])(
    'booked by hand as "%s": the öre are the invoice\'s',
    async (line_description) => {
      expect(await ore({ issuedAt: 999.75, payments: [[{ ...booking(0.25)[0], line_description }]] })).toBe(0.25)
    },
  )

  it('1 000,40 paid to the öre beside a ROT/RUT payout with öre: none are its own', async () => {
    const exact = { original: { total: 1000.4 }, issuedAt: 1000.4, payments: [batch(cleared('101', 1000.4, 0), payout)] }
    expect(await ore(exact, { ...CREDIT, total: -1000.4, vat_amount: -200.6 } as Invoice)).toBe(0)
  })

  it.each<[string, Books]>([
    ['unpaid', { payments: [] }],
    ['paid at the exact total', { payments: [paid(999.75)] }],
    ['paid with something else than the rounded amount', { payments: [paid(999.5)] }],
    ['a payment verifikat that is not live', { payments: [null] }],
    ['a ROT/RUT invoice', { original: { deduction_total: 300 } }],
    ['a credit of part of the invoice', { original: { total: 1999.75 } }],
  ])('%s: no öre, the exact total is credited', async (_name, state) => {
    expect(await ore(state)).toBe(0)
  })

  it.each(['invoices', 'invoice_payments', 'rpc:live_journal_entry', 'journal_entries'])(
    'refuses to guess when %s cannot be read',
    async (key) => {
      const mock = books()
      mock.setTable(key, { data: null, error: { message: 'statement timeout', code: '57014' } })
      await expect(creditNoteIssueOre(mock.supabase as never, 'co-1', CREDIT)).rejects.toThrow()
    },
  )
})

describe('invoiceHeldOre: what the verifikat of an invoice still hold on 3740', () => {
  const doc = (overrides: Record<string, unknown> = {}) => ({ id: 'inv-1', currency: 'SEK', total: 999.75, ore_rounding: true, ...overrides })
  const held = (state: Books, invoice = doc(), options: { booksFirst?: boolean; company?: { ore_rounding: boolean } } = {}) =>
    invoiceHeldOre(books({ original: { total: invoice.total }, ...state }).supabase as never, 'co-1', invoice, {
      booksFirst: options.booksFirst ?? false,
      company: options.company ?? null,
    })

  it.each<[string, Books, number]>([
    ['unpaid', { payments: [] }, 0.25],
    ['paid with the 1 000 it asked for', { payments: [booking(0)] }, 0.25],
    // Credited by 299,93 first: 1510 carries 700,07.
    ['the rest paid with 700,07', { payments: [booking(0)] }, 0.25],
    ['the rest paid with 700', { payments: [booking(-0.07)] }, 0.18],
    ['the rest paid with 699,82', { payments: [booking(-0.25)] }, 0],
    ['paid in two parts, the last to the öre', { payments: [booking(0), booking(-0.25)] }, 0],
  ])('issued at 1 000 for 999,75, %s', async (_name, state, expected) => {
    expect(await held({ issuedAt: 1000, ...state })).toBe(expected)
  })

  it.each<[string, Books, number]>([
    ['unpaid', { payments: [] }, 0],
    ['paid with 1 000', { payments: [paid(1000)] }, 0.25],
    ['paid with 999,75', { payments: [paid(999.75)] }, 0],
    // An invoice issued at its exact total, credited by 299,93: 1510 carries 699,82.
    ['the rest paid with 700', { issuedAt: 999.75, payments: [booking(0.18)] }, 0.18],
  ])('nothing rounded at issue, %s', async (_name, state, expected) => {
    expect(await held(state)).toBe(expected)
  })

  it('rounded down: 1 000,40 issued at 1 000, and paid to the öre after all', async () => {
    const invoice = doc({ total: 1000.4 })
    expect(await held({ issuedAt: 1000, payments: [] }, invoice)).toBe(-0.4)
    expect(await held({ issuedAt: 1000, payments: [booking(0.4)] }, invoice)).toBe(0)
  })

  it('paid with the other whole krona: the öre of the issue and of the payment make one row', async () => {
    // 500,50 asked for as 501 and paid with 500; 1 000,40 asked for as 1 000 and paid with 1 001.
    expect(await held({ issuedAt: 501, payments: [booking(-1)] }, doc({ total: 500.5 }))).toBe(-0.5)
    expect(await held({ issuedAt: 1000, payments: [booking(1)] }, doc({ total: 1000.4 }))).toBe(0.6)
  })

  it('an invoice that asked for 999,75 and was paid with 1 000 holds the 0,25 its payment booked', async () => {
    const state = { issuedAt: 999.75, payments: [booking(0.25)] }
    expect(await held(state, doc({ ore_rounding: false }))).toBe(0.25)
    expect(await held(state, doc({ ore_rounding: null }), { company: { ore_rounding: false } })).toBe(0.25)
  })

  // Credited by 299,93 first: 1510 carries 700,07 and the invoice asks for 699,82.
  it.each<[string, Books, number]>([
    ['the rest to the öre, another invoice after it', { shared: true, payments: [batch(cleared('101', 700.07, -0.25), cleared('102', 500, 0))] }, 0],
    ['700, after an invoice with öre of its own', { shared: true, payments: [batch(cleared('1101', 300, 0.4), cleared('101', 700.07, -0.07))] }, 0.18],
    ['700,07, beside the öre of the others', { shared: true, payments: [batch(cleared('102', 300, -0.4), cleared('101', 700.07, 0), cleared('103', 50, 0.3))] }, 0.25],
    ['the rest to the öre, in the deposit of a ROT/RUT payout with öre', { payments: [batch(cleared('101', 700.07, -0.25), payout)] }, 0],
    ['the same with another invoice', { shared: true, payments: [batch(cleared('102', 500, 0.3), cleared('101', 700.07, -0.25), payout)] }, 0],
    [
      '699,82, the verifikat written by hand',
      {
        shared: true,
        payments: [
          batch(
            [
              { account_number: '1510', debit_amount: 0, credit_amount: 700.07, line_description: 'Kunden, faktura 101' },
              { account_number: '3740', debit_amount: 0.25, credit_amount: 0, line_description: 'Avrundning' },
            ],
            cleared('102', 500, 0.3),
          ),
        ],
      },
      0,
    ],
  ])('paid in one verifikat with others: %s', async (_name, state, expected) => {
    expect(await held({ issuedAt: 1000, ...state })).toBe(expected)
  })

  it.each<[string, Books, number]>([
    ['a payment verifikat that is not live', { payments: [null] }, 0.25],
    // The öre there are those of the invoice that credit note credits.
    ['settled by the credit note of another invoice', { payments: [booking(-0.4)], setOff: true }, 0.25],
    // 702 for 699,82: the 2,18 above it were kept as a payment rounded up.
    ['paid with a krona or more too much', { payments: [[...booking(-0.25), kept(2.18)]] }, 0],
    // 600, and 402 for the last 400: the 1 000 it asked for came in, and 2 kr more.
    ['paid in two parts with a krona or more too much', { payments: [booking(0), [kept(2)]] }, 0.25],
    ['the same booked by hand', { payments: [booking(0), [{ ...kept(2), line_description: 'Öres- och kronutjämning' }]] }, 0.25],
    ['öre that make a krona together', { payments: [booking(0.8)] }, 0],
  ])('%s', async (_name, state, expected) => {
    expect(await held({ issuedAt: 1000, ...state })).toBe(expected)
  })

  it('a deferred invoice its credit books first: what that issue will book, and nothing with 3740 switched off', async () => {
    const first = { booksFirst: true }
    expect(await held({ payments: [] }, doc(), first)).toBe(0.25)
    expect(await held({ payments: [], oreAccount: false }, doc(), first)).toBe(0)
    expect(await held({ payments: [] }, doc({ ore_rounding: null }), { ...first, company: { ore_rounding: false } })).toBe(0)
  })

  it('refuses to guess when the payments cannot be read', async () => {
    const mock = books({ issuedAt: 1000 })
    mock.setTable('invoice_payments', { data: null, error: { message: 'statement timeout', code: '57014' } })
    await expect(invoiceHeldOre(mock.supabase as never, 'co-1', doc(), { booksFirst: false, company: null })).rejects.toThrow()
  })
})
