/**
 * What the customer paid on an invoice (lib/invoices/paid-by-customer.ts):
 * the amount the payments took off the invoice, and the öre their verifikat
 * hold. Every verifikat below is one the app, an import or a person books.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { LiveVoucherLine } from '@/lib/bookkeeping/live-voucher-lines'
import { fetchPaymentOre, paidByCustomer, oreBesideAmount, withPaymentOre } from '@/lib/invoices/paid-by-customer'
import { createQueuedMockSupabase } from '@/tests/helpers'

/** The account, and the amount in debit (above zero) or credit (below). */
type Row = [string, number]

const linesOf = (rows: Row[]): LiveVoucherLine[] =>
  rows.map(([account_number, amount]) => ({
    account_number,
    debit_amount: amount > 0 ? amount : 0,
    credit_amount: amount < 0 ? -amount : 0,
  }))

describe('oreBesideAmount: the only payment on its verifikat', () => {
  it.each<[string, number, Row[], number]>([
    ['688 kr clears the 688 kr the issue verifikat put on 1510', 687.5, [['1930', 688], ['1510', -688]], 0.5],
    ['688 kr where 1510 held the exact total', 687.5, [['1930', 688], ['1510', -687.5], ['3740', -0.5]], 0.5],
    ['kontantmetoden: the sale and the rounding on one verifikat', 687.5, [['1930', 688], ['3001', -550], ['2611', -137.5], ['3740', -0.5]], 0.5],
    ['kontantmetoden, the sale booked at what came in', 1000.4, [['1930', 1000], ['3001', -800], ['2611', -200]], -0.4],
    ['the exact 687,50 kr where 1510 held 688 kr', 687.5, [['1930', 687.5], ['3740', 0.5], ['1510', -688]], 0],
    ['the exact 687,50 kr where 1510 held 687,50 kr', 687.5, [['1930', 687.5], ['1510', -687.5]], 0],
    ['687 kr for 687,50 kr', 687.5, [['1930', 687], ['3740', 0.5], ['1510', -687.5]], -0.5],
    ['rounded down: 1 000 kr for 1 000,40 kr', 1000.4, [['1930', 1000], ['3740', 0.4], ['1510', -1000.4]], -0.4],
    ["the customer's 700 kr of a ROT share of 700,25 kr", 700.25, [['1930', 700], ['1513', 300], ['3740', 0.25], ['3001', -800.2], ['2611', -200.05]], -0.25],
    ['a part payment of 300 kr', 300, [['1930', 300], ['1510', -300]], 0],
    ['the last part of an invoice, with its öre', 387.5, [['1930', 388], ['1510', -388]], 0.5],
    ['the 3 kr a customer paid too much, put on 3740', 1497, [['1930', 1500], ['1510', -1497], ['3740', -3]], 3],
    ['card money waiting on 1580', 687.5, [['1580', 688], ['3001', -550], ['2611', -137.5], ['3740', -0.5]], 0.5],
    ['the sale and its payment on one verifikat', 687.5, [['1510', 688], ['3001', -550], ['2611', -137.5], ['3740', -0.5], ['1930', 688], ['1510', -688]], 0.5],
    ['kontantmetoden, a claim from last year and its vilande moms', 687.5, [['1930', 688], ['1510', -688], ['2618', 137.5], ['2611', -137.5]], 0.5],
    ['690 kr for the 688 kr on 1510, 2 kr put on 3740', 687.5, [['1930', 690], ['1510', -688], ['3740', -2]], 2.5],
    ['0,06 kr too little, written off on 3740', 3999, [['1930', 3998.94], ['3740', 0.06], ['1510', -3999]], -0.06],
  ])('%s', (_name, amount, rows, ore) => {
    expect(oreBesideAmount(amount, [amount], linesOf(rows))).toBe(ore)
  })

  it.each<[string, number, Row[], number]>([
    ['the öre of an imported invoice whose total is in whole kronor', 688, [['1930', 688], ['3001', -550], ['2611', -137.5], ['3740', -0.5]], 0],
    ['a row of the invoice on 3740', 1000, [['1930', 1000], ['3740', 0.5], ['3001', -800.4], ['2611', -200.1]], 0],
    ['a row of 10 kr on 3740', 1260, [['1930', 1260], ['3001', -1000], ['2611', -250], ['3740', -10]], 0],
    ['a residue under a krona written off there', 0.5, [['1930', 0.5], ['3740', -0.5]], 0],
    ['a row of 10 kr there, and 1 000 kr for 1 000,40 kr', 1000.4, [['1930', 1000], ['3001', -792.32], ['2611', -198.08], ['3740', -9.6]], -0.4],
    ['with an outlay on a balance account, the öre are the payment\'s', 787.5, [['1930', 788], ['3001', -550], ['2611', -137.5], ['1681', -100], ['3740', -0.5]], 0.5],
  ])("3740 alone does not say what came in: %s", (_name, amount, rows, ore) => {
    expect(oreBesideAmount(amount, [amount], linesOf(rows))).toBe(ore)
  })

  it.each<[string, number, Row[], number]>([
    ['a fee the bank kept, which took the öre', 687.5, [['1930', 680], ['6570', 7.5], ['3740', 0.5], ['1510', -688]], 0],
    ['a fee of 8 kr booked by hand: the customer paid 688 kr', 687.5, [['1930', 680], ['6570', 8], ['1510', -688]], 0.5],
    ['an overpayment kept as an advance', 687.5, [['1930', 700], ['1510', -687.5], ['2420', -12.5]], 0],
    ['an advance beside the 688 kr the issue verifikat put on 1510', 687.5, [['1930', 700], ['1510', -688], ['2420', -12]], 0.5],
    ['an advance, and moms of another EU country', 687.5, [['1930', 700], ['3106', -550], ['2670', -137.5], ['3740', -0.5], ['2420', -12]], 0.5],
    ['an advance, kontantmetoden', 687.5, [['1930', 700], ['3001', -550], ['2611', -137.5], ['3740', -0.5], ['2420', -12]], 0.5],
    ['another claim cleared', 687.5, [['1930', 988], ['1510', -988]], 0],
    ["another payment's öre", 500, [['1930', 1188], ['1510', -1187.5], ['3740', -0.5]], 0],
    ['a fee and its moms: the customer paid 1 000 kr', 1000, [['1930', 996.25], ['6570', 3], ['2641', 0.75], ['1510', -1000]], 0],
    ['a fee and its moms: the customer paid 688 kr', 687.5, [['1930', 683], ['6570', 4], ['2641', 1], ['1510', -688]], 0.5],
    ['a fee with omvänd moms', 1000, [['1930', 997], ['6570', 3], ['2645', 0.75], ['2614', -0.75], ['1510', -1000]], 0],
    ['a fee of 0,90 kr drawn from the same account', 1000, [['1930', 1000], ['6570', 0.9], ['1930', -0.9], ['1510', -1000]], 0],
    ['one of 0,50 kr beside the exact 687,50 kr', 687.5, [['1930', 687.5], ['6570', 0.5], ['1930', -0.5], ['1510', -687.5]], 0],
    ['1 000,33 kr in euro for 1 000 kr', 1000, [['1940', 1000.33], ['1510', -1000.33]], 0],
    ['a claim of 1 000,40 kr moved to 1689, 1 000 kr collected', 1000, [['1689', 1000.4], ['1510', -1000.4]], 0],
    ['a row of -0,40 kr on 6991, kontantmetoden', 687.1, [['1930', 687.1], ['6991', 0.4], ['3001', -550], ['2611', -137.5]], 0],
    ['a day of cash sales', 300.2, [['1930', 988], ['3001', -790.16], ['2611', -197.54], ['3740', -0.3]], 0],
  ])('beside the amount: %s', (_name, amount, rows, ore) => {
    expect(oreBesideAmount(amount, [amount], linesOf(rows))).toBe(ore)
  })
})

describe('oreBesideAmount: a refund of a credit note', () => {
  it.each<[string, number, Row[], number]>([
    ['1 000 kr for a credit of 999,75 kr', -999.75, [['1510', 1000], ['1930', -1000]], -0.25],
    ['700,07 kr for 699,82 kr, the last part of an invoice asked for as 1 000 kr', -699.82, [['1510', 700.07], ['1930', -700.07]], -0.25],
    ['the exact 999,75 kr', -999.75, [['1510', 999.75], ['1930', -999.75]], 0],
    ['1 000 kr for 1 000,40 kr', -1000.4, [['1510', 1000], ['1930', -1000]], 0.4],
    ['a part of 400 kr', -400, [['1510', 400], ['1930', -400]], 0],
    ['the rest after it, with the öre', -599.75, [['1510', 600], ['1930', -600]], -0.25],
    ['700 kr where 1510 held 700,07 kr', -699.82, [['1510', 700.07], ['1930', -700], ['3740', -0.07]], -0.18],
    ['a fee drawn with it', -999.75, [['1510', 1000], ['6570', 5], ['1930', -1005]], -0.25],
    ['998 kr for 1 000 kr, the 2 kr kept on 3740', -1000, [['1510', 1000], ['1930', -998], ['3740', -2]], 2],
    ['998 kr where 1510 held 1 000 kr for 999,75 kr', -999.75, [['1510', 1000], ['1930', -998], ['3740', -2]], 1.75],
    ['more paid back on the verifikat than the credit note', -999.75, [['1510', 1500], ['1930', -1500]], 0],
  ])('says what left the bank: %s', (_name, amount, rows, ore) => {
    expect(oreBesideAmount(amount, [amount], linesOf(rows))).toBe(ore)
  })
})

describe('oreBesideAmount: several payments on one verifikat', () => {
  it.each<[string, number[], Row[], number[]]>([
    ['1510 held whole kronor', [687.5, 1000.4], [['1930', 1688], ['1510', -688], ['1510', -1000]], [0.5, -0.4]],
    ['each has its 3740 line', [687.5, 1000.4], [['1930', 1688], ['1510', -687.5], ['3740', -0.5], ['1510', -1000.4], ['3740', 0.4]], [0.5, -0.4]],
    ['a 3740 line written again last, by a rättelse', [687.5, 1000], [['1930', 1688], ['1510', -687.5], ['1510', -1000], ['3740', -0.5]], [0.5, 0]],
    ['two amounts within a krona of each other', [687.5, 687.6, 687], [['1930', 2063], ['1510', -688], ['1510', -688], ['1510', -687]], [0.5, 0.4, 0]],
    ['one 1510 line for both', [687.5, 687.5], [['1930', 1376], ['1510', -1376]], [0.5, 0.5]],
    ['kontantmetoden', [687.5, 312.5], [['1930', 1001], ['3001', -800], ['2611', -200], ['3740', -1]], [0.5, 0.5]],
    ['a fee the bank kept', [687.5, 1000.4], [['1930', 1668], ['6570', 20], ['1510', -688], ['1510', -1000]], [0.5, -0.4]],
    ['one rounds up, the other down', [687.5, 100.25], [['1930', 788], ['1510', -688], ['1510', -100]], [0.5, -0.25]],
    ['two of three had no öre', [687.5, 1000, 2000], [['1930', 3688], ['1510', -688], ['1510', -1000], ['1510', -2000]], [0.5, 0, 0]],
    ['with an outlay on a balance account', [787.5, 312.5], [['1930', 1101], ['3001', -800], ['2611', -200], ['1681', -100], ['3740', -1]], [0.5, 0.5]],
    ['an advance left with them', [687.5, 1000.4], [['1930', 1700], ['1510', -688], ['1510', -1000], ['2420', -12]], [0.5, -0.4]],
  ])('each was paid in whole kronor when the sum says so: %s', (_name, amounts, rows, ore) => {
    expect(amounts.map((amount) => oreBesideAmount(amount, amounts, linesOf(rows)))).toEqual(ore)
  })

  it.each<[string, number[], Row[]]>([
    ['one was paid to the öre, the other not', [687.5, 312.5], [['1930', 1000.5], ['3001', -800], ['2611', -200], ['3740', -0.5]]],
    ['687 kr and 313 kr, or 687,50 kr and 312,50 kr', [687.5, 312.5], [['1930', 1000], ['3001', -800], ['2611', -200]]],
    ['an older claim is cleared with them', [687.5, 1000.4], [['1930', 2688], ['1510', -688], ['1510', -1000], ['1510', -1000]]],
    ['two paid to the öre, whose öre make a krona', [10156.25, 20156.75], [['1930', 30313], ['1510', -10156.25], ['1510', -20156.75]]],
    ['the third paid 688 kr', [10156.25, 20156.75, 687.5], [['1930', 31001], ['1510', -10156.25], ['1510', -20156.75], ['1510', -687.5], ['3740', -0.5]]],
    ['three paid to the öre, whose öre make up for each other', [99.9, 199.8, 100.3, 687.5], [['1930', 1088], ['1510', -99.9], ['1510', -199.8], ['1510', -100.3], ['1510', -687.5], ['3740', -0.5]]],
    ['a fee of 0,10 kr drawn from the same account', [687.5, 1000.4], [['1930', 1687.9], ['6570', 0.1], ['1930', -0.1], ['1510', -687.5], ['1510', -1000.4]]],
  ])("none is given öre that may be another's: %s", (_name, amounts, rows) => {
    expect(amounts.map((amount) => oreBesideAmount(amount, amounts, linesOf(rows)))).toEqual(amounts.map(() => 0))
  })
})

describe('oreBesideAmount: what is left of an invoice after a credit note or a part payment', () => {
  // 2 005,51 kr asked for as 2 006 kr: the öre of the whole invoice stay with
  // whatever settles the rest, so the payment itself is not in whole kronor.
  it.each<[string, number, number, Row[], number]>([
    ['1 632,87 kr for 1 632,38 kr, 373,13 kr credited', 1632.38, 0.49, [['1930', 1632.87], ['1510', -1632.87]], 0.49],
    ['rounded down: 1 631,87 kr for 1 632,15 kr', 1632.15, -0.28, [['1930', 1631.87], ['1510', -1631.87]], -0.28],
    ['kronor left on the reskontra, öre on the bank row', 1632, 0.49, [['1930', 1632.49], ['1510', -1632.49]], 0.49],
    ['the exact 1 632,38 kr where 1510 held 1 632,87 kr', 1632.38, 0.49, [['1930', 1632.38], ['3740', 0.49], ['1510', -1632.87]], 0],
    ['the exact amount, and a fee of the same öre drawn from the account', 1632.38, 0.49, [['1930', 1632.38], ['6570', 0.49], ['1930', -0.49], ['1510', -1632.38]], 0],
    ['the customer rounded the rest, and a fee that makes it the invoice\'s öre', 1931.75, 0.5, [['1930', 1932], ['6570', 0.25], ['1930', -0.25], ['1510', -1932]], 0.25],
    ['the customer rounded the rest', 387.3, 0.5, [['1930', 387], ['3740', 0.3], ['1510', -387.3]], -0.3],
    ['other öre than the invoice has', 1632.38, 0.49, [['1930', 1632.7], ['1510', -1632.7]], 0],
  ])('%s', (_name, amount, invoiceOre, rows, ore) => {
    expect(oreBesideAmount(amount, [amount], linesOf(rows), invoiceOre)).toBe(ore)
  })
})

describe('paidByCustomer', () => {
  it('adds the öre to what the payments took off the invoice', () => {
    expect(paidByCustomer({ status: 'paid', paid_amount: 687.5, payment_ore: 0.5 }, 688)).toBe(688)
    expect(paidByCustomer({ status: 'paid', paid_amount: 1000.4, payment_ore: -0.4 }, 1000)).toBe(1000)
    // Read from the payment, not from what the invoice asked for.
    expect(paidByCustomer({ status: 'paid', paid_amount: 687.5, payment_ore: 0 }, 688)).toBe(687.5)
    expect(paidByCustomer({ status: 'partially_paid', paid_amount: 300 }, 688)).toBe(300)
  })

  it('states what the invoice asked for only for a paid row without a paid_amount', () => {
    expect(paidByCustomer({ status: 'paid', paid_amount: null }, 688)).toBe(688)
    expect(paidByCustomer({ status: 'sent', paid_amount: null }, 688)).toBe(0)
  })
})

describe('fetchPaymentOre and withPaymentOre', () => {
  const { supabase, enqueue, enqueueMany, calls, reset } = createQueuedMockSupabase()
  const db = supabase as unknown as SupabaseClient
  const payment = (over: Record<string, unknown> = {}) => ({
    id: 'pay-1',
    invoice_id: 'inv-1',
    amount: 687.5,
    currency: 'SEK',
    journal_entry_id: 'je-1',
    ...over,
  })
  const entry = (rows: Row[]) => ({ status: 'posted', lines: linesOf(rows) })
  const paid = { id: 'inv-1', status: 'paid', total: 687.5, paid_amount: 687.5 }
  const timeout = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }

  beforeEach(() => reset())

  it("reads each payment's verifikat, within the company", async () => {
    enqueueMany([
      { data: [payment()] },
      { data: [payment()] },
      { data: [{ entry_id: 'je-1' }] },
      { data: entry([['1930', 688], ['1510', -688]]) },
    ])
    expect(await fetchPaymentOre(db, 'company-1', 'inv-1')).toEqual(new Map([['pay-1', 0.5]]))
    const filters = calls.filter((call) => call.table === 'invoice_payments' && call.method !== 'select')
    expect(filters.map((call) => call.args)).toEqual([
      ['company_id', 'company-1'],
      ['invoice_id', 'inv-1'],
      ['company_id', 'company-1'],
      ['journal_entry_id', ['je-1']],
      ['id'],
      [0, 999],
    ])
    expect(calls).toContainEqual({ table: 'journal_entries', method: 'eq', args: ['company_id', 'company-1'] })
  })

  it("knows the other invoices' payments on the verifikat, and answers for this invoice's", async () => {
    enqueueMany([
      { data: [payment()] },
      { data: [payment(), payment({ id: 'other', invoice_id: 'inv-2', amount: 312.5 })] },
      { data: [{ entry_id: 'je-1' }] },
      { data: entry([['1930', 1001], ['1510', -688], ['1510', -313]]) },
    ])
    expect(await fetchPaymentOre(db, 'company-1', 'inv-1')).toEqual(new Map([['pay-1', 0.5]]))
  })

  it('reads every payment on the verifikat, past the first 1000 too', async () => {
    const others = Array.from({ length: 999 }, (_, i) => payment({ id: `p${i}`, invoice_id: 'inv-2', amount: 100 }))
    enqueueMany([
      { data: [payment()] },
      { data: [payment(), ...others] },
      { data: [{ entry_id: 'je-1' }] },
      { data: entry([['1930', 100588], ['1510', -100588]]) },
      { data: [payment({ id: 'last', invoice_id: 'inv-3', amount: 0.5 })] },
    ])
    expect(await fetchPaymentOre(db, 'company-1', 'inv-1')).toEqual(new Map([['pay-1', 0]]))
  })

  it('has none for a payment in another currency, without a verifikat, or whose verifikat is not live', async () => {
    enqueue({ data: [payment({ journal_entry_id: null })] })
    expect(await fetchPaymentOre(db, 'company-1', 'inv-1')).toEqual(new Map())

    const rows = [payment({ id: 'eur', currency: 'EUR' }), payment({ id: 'reversed', journal_entry_id: 'je-2' })]
    enqueueMany([
      { data: rows },
      { data: rows },
      { data: [{ entry_id: 'je-1' }] },
      { data: [] },
      { data: entry([['1930', 7000.5], ['1510', -7000.5]]) },
    ])
    expect(await fetchPaymentOre(db, 'company-1', 'inv-1')).toEqual(new Map())
  })

  it("knows the invoice's own öre, for the payment of what a credit note left", async () => {
    const rest = payment({ amount: 1632.38, invoice: { total: 2005.51 } })
    enqueueMany([
      { data: [rest] },
      { data: [rest] },
      { data: [{ entry_id: 'je-1' }] },
      { data: entry([['1930', 1632.87], ['1510', -1632.87]]) },
    ])
    const invoice = { id: 'inv-1', status: 'paid', total: 2005.51, paid_amount: 1632.38 }
    const read = await withPaymentOre(db, 'company-1', invoice)
    expect(paidByCustomer(read, 2006)).toBe(1632.87)
    expect(calls).toContainEqual({ table: 'invoice_payments', method: 'select', args: [expect.stringContaining('invoice:invoices(total)')] })
  })

  it('throws when a read fails, so nobody states a figure that was not read', async () => {
    enqueue(timeout)
    await expect(fetchPaymentOre(db, 'company-1', 'inv-1')).rejects.toMatchObject({ code: '57014' })
    reset()
    enqueueMany([{ data: [payment()] }, { data: [payment()] }, timeout])
    await expect(withPaymentOre(db, 'company-1', paid)).rejects.toMatchObject({ code: '57014' })
    reset()
    enqueueMany([{ data: [payment()] }, timeout, { data: [{ entry_id: 'je-1' }] }])
    await expect(withPaymentOre(db, 'company-1', paid)).rejects.toMatchObject({ code: '57014' })
  })

  it('puts the sum on a paid or part paid faktura', async () => {
    const rows = [payment({ id: 'a', amount: 300 }), payment({ id: 'b', amount: 387.5, journal_entry_id: 'je-2' })]
    enqueueMany([
      { data: rows },
      { data: rows },
      { data: [{ entry_id: 'je-1' }] },
      { data: [{ entry_id: 'je-2' }] },
      { data: entry([['1930', 300], ['1510', -300]]) },
      { data: entry([['1930', 388], ['1510', -388]]) },
    ])
    expect(await withPaymentOre(db, 'company-1', paid)).toEqual({ ...paid, payment_ore: 0.5 })
  })

  it('reads nothing for a document that states no payment, or that has it', async () => {
    for (const invoice of [
      { ...paid, status: 'sent' },
      { ...paid, status: 'draft' },
      { ...paid, document_type: 'proforma' },
      { ...paid, credited_invoice_id: 'inv-0', total: -687.5 },
    ]) {
      expect(await withPaymentOre(db, 'company-1', invoice)).toEqual({ ...invoice, payment_ore: 0 })
    }
    expect(await withPaymentOre(db, 'company-1', { ...paid, payment_ore: 0.5 })).toEqual({ ...paid, payment_ore: 0.5 })
    expect(calls).toEqual([])
  })
})
