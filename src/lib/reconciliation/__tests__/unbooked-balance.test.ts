import { describe, expect, it } from 'vitest'
import { drawnUpcomingCharges, unbookedMovements, type OpenBankRowForBalance } from '../unbooked-balance'

let n = 0
const bankRow = (over: Partial<OpenBankRowForBalance>): OpenBankRowForBalance => ({
  id: `row-${++n}`,
  cash_account_id: 'ca-1',
  date: '2026-03-10',
  amount: -100,
  amount_sek: null,
  currency: 'SEK',
  merchant_name: null,
  original_description: 'Kortköp',
  description: 'Kortköp',
  counterparty_account: null,
  ...over,
})
const skvPayment = (amount: number, date = '2026-03-10') =>
  bankRow({ amount: -amount, date, original_description: 'OCR 1234567890', description: 'OCR 1234567890', counterparty_account: '5050-1055' })
const skvRow = (amount: number, date: string) => ({ id: `skv-${++n}`, transaktionsdatum: date, belopp_skatteverket: amount })

const base = {
  ledgerOf: new Map([['ca-1', '1930'], ['ca-2', '1940']]),
  currencies: new Map([['ca-1', 'SEK'], ['ca-2', 'SEK']]),
  skattekontoAccount: '1630',
  floors: new Map<string, string | null>(),
  bookedSkattekontoRows: [],
}

describe('unbookedMovements', () => {
  it('sums the open bank rows per cash account', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [bankRow({ amount: -100 }), bankRow({ amount: 250.5 }), bankRow({ cash_account_id: 'ca-2', amount: 40 })],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.get('ca-1')).toBe(150.5)
    expect(out.byCashAccount.get('ca-2')).toBe(40)
    expect(out.skattekonto).toBe(0)
  })

  it('moves an open payment to Skatteverket onto the skattekonto as well', () => {
    const out = unbookedMovements({ ...base, bankRows: [skvPayment(12_000)], skattekontoRows: [] })
    expect(out.byCashAccount.get('ca-1')).toBe(-12_000)
    expect(out.skattekonto).toBe(12_000)
  })

  it("knows a payment that names only the company's own skattekonto OCR", () => {
    const paid = bankRow({ amount: -500, original_description: 'Betalning 1655771133592', description: 'Betalning 1655771133592' })
    const input = { ...base, bankRows: [paid], skattekontoRows: [] }
    expect(unbookedMovements(input).skattekonto).toBe(0)
    expect(unbookedMovements({ ...input, ownOcr: '1655771133592' }).skattekonto).toBe(500)
  })

  it('counts the money once when Skatteverket has credited the payment and both rows are open', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [skvPayment(12_000, '2026-03-10')],
      skattekontoRows: [skvRow(12_000, '2026-03-12'), skvRow(-3_000, '2026-03-12')],
    })
    expect(out.skattekonto).toBe(9_000)
  })

  it('pairs a deposit only with a payment of the same amount close in time', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [skvPayment(12_000, '2026-03-10')],
      // Another amount, and the same amount a month later: neither is this payment.
      skattekontoRows: [skvRow(11_000, '2026-03-11'), skvRow(12_000, '2026-04-20')],
    })
    expect(out.skattekonto).toBe(12_000 + 11_000 + 12_000)
  })

  it('uses each deposit for one payment only', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [skvPayment(5_000, '2026-03-10'), skvPayment(5_000, '2026-03-11')],
      skattekontoRows: [skvRow(5_000, '2026-03-12')],
    })
    expect(out.skattekonto).toBe(10_000)
  })

  it('matches an unbooked payment against a booked skattekonto deposit to avoid double counting', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [skvPayment(12_000, '2026-03-10')],
      skattekontoRows: [],
      bookedSkattekontoRows: [skvRow(12_000, '2026-03-12')],
    })
    // The payment is matched and "absorbed" by the booked deposit, so it adds nothing to unbooked.
    expect(out.skattekonto).toBe(0)
  })

  it('leaves money in from Skatteverket on the bank account alone', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [bankRow({ amount: 800, description: 'SKATTEVERKET', original_description: 'SKATTEVERKET' })],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.get('ca-1')).toBe(800)
    expect(out.skattekonto).toBe(0)
  })

  it('counts nothing dated before the account\'s ingående balans', () => {
    const out = unbookedMovements({
      ...base,
      floors: new Map([['1930', '2026-01-01'], ['1630', '2026-01-01']]),
      bankRows: [bankRow({ date: '2025-12-30', amount: -100 }), skvPayment(7_000, '2025-12-28'), bankRow({ date: '2026-01-02', amount: -20 })],
      skattekontoRows: [skvRow(-500, '2025-12-12'), skvRow(-60, '2026-01-12')],
    })
    expect(out.byCashAccount.get('ca-1')).toBe(-20)
    expect(out.skattekonto).toBe(-60)
  })

  it('ignores rows on accounts outside the ledger currency and without a skattekonto', () => {
    const out = unbookedMovements({
      ...base,
      skattekontoAccount: null,
      bankRows: [bankRow({ cash_account_id: 'ca-eur', amount: -10 }), skvPayment(1_000)],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.has('ca-eur')).toBe(false)
    expect(out.byCashAccount.get('ca-1')).toBe(-1_000)
    expect(out.skattekonto).toBe(0)
  })

  it('counts an unassigned row on no account without a primary, and its Skatteverket payment still moves the skattekonto', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [bankRow({ cash_account_id: null, amount: -50 }), { ...skvPayment(2_000), cash_account_id: null }],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.size).toBe(0)
    expect(out.skattekonto).toBe(2_000)
  })

  it('counts unassigned rows on the primary account, as its reconciliation lists them', () => {
    const out = unbookedMovements({
      ...base,
      primaryCashAccountId: 'ca-1',
      bankRows: [
        bankRow({ cash_account_id: null, amount: -50 }),
        bankRow({ cash_account_id: 'ca-1', amount: 100 }),
        { ...skvPayment(2_000), cash_account_id: null },
      ],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.get('ca-1')).toBe(-1_950)
    expect(out.byCashAccount.has('ledger:1930')).toBe(false)
    // An unassigned payment to Skatteverket moves the skattekonto as well.
    expect(out.skattekonto).toBe(2_000)
  })

  it('never adds a booked deposit to the movement: it only takes a payment\'s place', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [],
      skattekontoRows: [],
      bookedSkattekontoRows: [skvRow(12_000, '2026-03-12')],
    })
    expect(out.skattekonto).toBe(0)
  })

  it('pairs a payment with a booked deposit dated before it in the bank\'s lag (across new year)', () => {
    const out = unbookedMovements({
      ...base,
      bankRows: [skvPayment(4_000, '2026-01-02')],
      skattekontoRows: [],
      bookedSkattekontoRows: [skvRow(4_000, '2025-12-31')],
    })
    expect(out.skattekonto).toBe(0)
  })

  it('uses SEK-converted amounts for non-ledger currencies when target is SEK', () => {
    const out = unbookedMovements({
      ...base,
      ledgerOf: new Map([['ca-eur', '1941']]),
      currencies: new Map([['ca-eur', 'SEK']]), // Target ledger account is SEK
      bankRows: [
        bankRow({
          cash_account_id: 'ca-eur',
          amount: -10,
          currency: 'EUR',
          amount_sek: -113.5,
        }),
      ],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.get('ca-eur')).toBe(-113.5)
  })

  it('uses the original amount when the target account currency matches the row currency', () => {
    const out = unbookedMovements({
      ...base,
      ledgerOf: new Map([['ca-eur', '1941']]),
      currencies: new Map([['ca-eur', 'EUR']]),
      bankRows: [
        bankRow({
          cash_account_id: 'ca-eur',
          amount: -10,
          currency: 'EUR',
          amount_sek: -113.5,
        }),
      ],
      skattekontoRows: [],
    })
    expect(out.byCashAccount.get('ca-eur')).toBe(-10)
  })
})

describe('drawnUpcomingCharges', () => {
  it('keeps the upcoming charges due by today, dated by their due day', () => {
    const rows = [
      { id: 'a', transaktionsdatum: '2026-03-01', forfallodatum: '2026-03-12', belopp_skatteverket: -900 },
      { id: 'b', transaktionsdatum: '2026-03-01', forfallodatum: '2026-03-10', belopp_skatteverket: -400 },
      { id: 'c', transaktionsdatum: '2026-03-09', forfallodatum: null, belopp_skatteverket: -50 },
    ]
    expect(drawnUpcomingCharges(rows, '2026-03-10')).toEqual([
      { id: 'b', transaktionsdatum: '2026-03-10', belopp_skatteverket: -400 },
      { id: 'c', transaktionsdatum: '2026-03-09', belopp_skatteverket: -50 },
    ])
  })

  it('makes a drawn charge and the payment that covers it net to zero on the skattekonto', () => {
    const drawn = drawnUpcomingCharges([{ id: 'a', transaktionsdatum: '2026-03-01', forfallodatum: '2026-03-12', belopp_skatteverket: -12_000 }], '2026-03-13')
    const out = unbookedMovements({ ...base, bankRows: [skvPayment(12_000, '2026-03-13')], skattekontoRows: drawn })
    expect(out.skattekonto).toBe(0)
  })
})
