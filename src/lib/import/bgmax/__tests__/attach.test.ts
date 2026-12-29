import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeCustomer, makeInvoice, makeTransaction } from '@/tests/helpers'
import { buildGiroRegister } from '@/lib/transactions/giro-counterparty'
import type { Transaction } from '@/types'
import type { SupabaseClient } from '@supabase/supabase-js'
import { parseBgMax, type BgMaxDeposit } from '../parser'
import { attachBgMaxDeposits, matchDepositsToRows, type DepositRow } from '../attach'
import { OTHER_BG, OWN_BG, OWN_BG_DIGITS, septemberFile } from './bgmax-fixture'

const loadInvoiceMatchPool = vi.fn()
vi.mock('@/lib/invoices/invoice-matching', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-matching')>()),
  loadInvoiceMatchPool: (...args: unknown[]) => loadInvoiceMatchPool(...args),
}))

// The company's auto-book switch (crm#2226): off unless a test turns it on.
const { mockReadSwitch, mockAutoBookPayment, mockAutoBookSplit, mockSplitAllocations } = vi.hoisted(() => ({
  mockReadSwitch: vi.fn(),
  mockAutoBookPayment: vi.fn(),
  mockAutoBookSplit: vi.fn(),
  mockSplitAllocations: vi.fn(),
}))
vi.mock('@/lib/invoices/customer-payment-auto-book', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/invoices/customer-payment-auto-book')>()
  return {
    ...actual,
    readCustomerPaymentAutoBook: mockReadSwitch,
    autoBookCustomerPayment: mockAutoBookPayment,
    autoBookSplitDeposit: mockAutoBookSplit,
    exactReferenceSplitAllocations: (...args: Parameters<typeof actual.exactReferenceSplitAllocations>) => mockSplitAllocations(...args),
  }
})

// ── Fixtures ────────────────────────────────────────────────────────────

const kundAb = makeCustomer({ id: 'cust-kund', name: 'Kund AB', org_number: '5560160680' })
const bolaget = makeCustomer({ id: 'cust-bolaget', name: 'Bolaget i Norr AB', org_number: '5591234567' })
const fjarde = makeCustomer({ id: 'cust-fjarde', name: 'Fjärde Kunden AB', org_number: null })

// OCR = the invoice number's digits plus a Luhn check digit (lib/invoices/ocr-keys.ts):
// 1001 -> 10017, 1002 -> 10025, 1003 -> 10033, 1004 -> 10041.
const invoice = (n: string, amount: number, customer: typeof kundAb) => ({
  ...makeInvoice({ id: `inv-${n}`, invoice_number: n, status: 'sent', total: amount, remaining_amount: amount, customer_id: customer.id }),
  customer,
})
const POOL = {
  invoices: [invoice('1001', 500, kundAb), invoice('1002', 1000, bolaget), invoice('1003', 250, kundAb), invoice('1004', 750, fjarde)],
}

const row = (overrides: Partial<Transaction>): DepositRow =>
  makeTransaction({
    merchant_name: null,
    potential_match_method: null,
    potential_journal_entry_id: null,
    ...overrides,
    // The bank's own text is what the matcher reads.
    original_description: overrides.original_description ?? overrides.description ?? null,
  }) as DepositRow

/** The bank rows the deposits are, as three banks print them, and rows that are not. */
const ROWS: DepositRow[] = [
  // SEB / Open Payments: the giro and the deposit serial number.
  row({ id: 'tx-seb', date: '2026-09-14', amount: 1500, description: `BG ${OWN_BG} 00012` }),
  // Swedbank PSD2: no text but the phrase; the bankgiro arrives as the reference.
  row({ id: 'tx-swedbank', date: '2026-09-15', amount: 200, description: 'Bankgiro inbetalning', reference: OWN_BG_DIGITS }),
  // Booked a day after Bankgirot's payment date, in words only.
  row({ id: 'tx-worded', date: '2026-09-17', amount: 750, description: 'BANKGIRO INBET' }),
  // Same date and amount as deposit 1, but not a bankgiro deposit / another bankgiro.
  row({ id: 'tx-swish', date: '2026-09-14', amount: 1500, description: 'Swish från Anna', merchant_name: 'Anna' }),
  row({ id: 'tx-other-bg', date: '2026-09-14', amount: 1500, description: `BG ${OTHER_BG} 00012` }),
]

const REGISTER = buildGiroRegister({ own: [{ bankgiro: OWN_BG_DIGITS }], suppliers: [] })

function deposits(): BgMaxDeposit[] {
  return parseBgMax(septemberFile()).deposits
}

function setup(rows: DepositRow[] = ROWS) {
  const mock = createTableMockSupabase({
    transactions: (chain) => (chain.some((c) => c.method === 'select') ? { data: rows } : { data: null }),
    company_settings: { data: { bankgiro: OWN_BG, plusgiro: null } },
    cash_accounts: { data: [] },
    suppliers: { data: [] },
  })
  return mock
}

beforeEach(async () => {
  vi.clearAllMocks()
  loadInvoiceMatchPool.mockResolvedValue(POOL)
  mockReadSwitch.mockResolvedValue(false)
  const actual = await vi.importActual<typeof import('@/lib/invoices/customer-payment-auto-book')>('@/lib/invoices/customer-payment-auto-book')
  mockSplitAllocations.mockImplementation(actual.exactReferenceSplitAllocations)
})

// ── Which row is the deposit ────────────────────────────────────────────

describe('matchDepositsToRows', () => {
  it('finds each deposit\'s bank row by amount, bankgiro and date, and leaves a deposit with no row out', () => {
    const matches = matchDepositsToRows(deposits(), ROWS, REGISTER)
    expect(matches.map((m) => (m.status === 'matched' ? m.row.id : m.status))).toEqual([
      'tx-seb',
      'tx-swedbank',
      'tx-worded',
      'no_row',
    ])
  })

  it('never takes a row read as another bankgiro, or a row that does not say bankgiro', () => {
    const matches = matchDepositsToRows(deposits().slice(0, 1), ROWS.filter((r) => r.id !== 'tx-seb'), REGISTER)
    expect(matches).toEqual([{ status: 'no_row' }])
  })

  it('takes a row whose reference says bankgiro when its text is only the bank\'s own id', () => {
    // Swedbank and the savings banks through Open Payments.
    const idOnly = row({ id: 'tx-id', date: '2026-09-16', amount: 750, description: 'SWED2609160AB1CD', reference: 'Bankgiro inbetalning' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [idOnly], REGISTER)).toEqual([{ status: 'matched', row: idOnly, unconfirmed: true }])
    // A deposit of one payment carries the payer's message and name instead of the id.
    const named = row({ ...idOnly, id: 'tx-named', description: 'Tack', original_description: 'Tack', merchant_name: 'Fjärde Kunden AB' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [named], REGISTER)).toEqual([{ status: 'matched', row: named, unconfirmed: true }])
    const withOcr = row({ ...named, id: 'tx-ocr', description: '10041', original_description: '10041' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [withOcr], REGISTER)).toEqual([{ status: 'matched', row: withOcr }])

    // The bank's id alone, or a reference that is not the whole phrase, is no bankgiro deposit.
    for (const reference of [null, 'Insättning', 'BG projekt 20025', `BG ${OTHER_BG}`]) {
      expect(matchDepositsToRows(deposits().slice(2, 3), [{ ...idOnly, reference }], REGISTER)).toEqual([{ status: 'no_row' }])
    }
  })

  describe('a row whose reference, not its text, says bankgiro', () => {
    const phrase = (overrides: Partial<Transaction>) =>
      row({ date: '2026-09-16', amount: 750, description: 'SWED2609160AB1CD', reference: 'Bankgiro inbetalning', ...overrides })
    /** One payment of 750,00 on 16 September: Fjärde Kunden AB, OCR 10041. */
    const fjardes = deposits()[2]!
    const paidBy = (name: string, reference: string, serial: string | null): BgMaxDeposit => ({
      ...fjardes,
      serial,
      payments: [{ ...fjardes.payments[0]!, payer_name: name, reference }],
    })
    const alfas = paidBy('Alfa Bygg AB', '20017', '16')
    const betas = paidBy('Beta Måleri AB', '20025', '17')
    const betasRow = phrase({ id: 'tx-beta', description: '20025', merchant_name: 'Beta Måleri AB' })
    const ids = (matches: ReturnType<typeof matchDepositsToRows>) => matches.map((m) => (m.status === 'matched' ? m.row.id : m.status))

    it('is never the deposit when it names another payer', () => {
      expect(ids(matchDepositsToRows([alfas], [betasRow], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([alfas], [{ ...betasRow, date: '2026-09-15' }], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([alfas], [phrase({ id: 'tx-message', description: 'Hyra 20025' })], REGISTER))).toEqual(['no_row'])
      // The same payer's payment of another invoice.
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', '20033', '18')], [betasRow], REGISTER))).toEqual(['no_row'])
      // Another payer with the same reference, and a payer whose name is only part of the row's.
      expect(ids(matchDepositsToRows([paidBy('Alfa Bygg AB', '20025', '16')], [betasRow], REGISTER))).toEqual(['no_row'])
      const thanks = phrase({ id: 'tx-thanks', description: 'Tack', merchant_name: 'Alfa Bygg AB' })
      expect(ids(matchDepositsToRows([paidBy('Bygg AB', '20025', '16')], [thanks], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([paidBy('ALFA  BYGG AB', '20017', '16')], [thanks], REGISTER))).toEqual(['tx-thanks'])
    })

    it('is never the deposit when its text also names another invoice', () => {
      const text = (description: string) => phrase({ id: 'tx-text', description, merchant_name: 'Beta Måleri AB' })
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', '102', '16')], [text('Faktura 103 kundnummer 102')], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', '20025', '16')], [text('20033 kund 20025')], REGISTER))).toEqual(['no_row'])
    })

    it('is never a deposit of several payments when it names one payer', () => {
      const both: BgMaxDeposit = { ...fjardes, serial: '16', payments: [{ ...alfas.payments[0]!, amount: 400 }, { ...betas.payments[0]!, amount: 350 }] }
      const alone = { ...alfas, serial: '17' }
      const thanks = phrase({ id: 'tx-thanks', description: 'Tack', merchant_name: 'Alfa Bygg AB' })
      const idOnly = phrase({ id: 'tx-id' })
      expect(ids(matchDepositsToRows([both], [thanks], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([both, alone], [idOnly, thanks], REGISTER))).toEqual(['tx-id', 'tx-thanks'])
      expect(ids(matchDepositsToRows([alone, both], [idOnly, thanks], REGISTER))).toEqual(['tx-thanks', 'tx-id'])
    })

    it('takes a row of another day only by the OCR in its text', () => {
      const thanks = phrase({ id: 'tx-thanks', date: '2026-09-15', description: 'Tack', merchant_name: 'Alfa Bygg AB' })
      expect(ids(matchDepositsToRows([alfas], [thanks], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([alfas], [{ ...thanks, original_description: '20017' }], REGISTER))).toEqual(['tx-thanks'])
      // And before a row of the day itself that says nothing of its payer.
      const late = { ...betasRow, date: '2026-09-17' }
      expect(ids(matchDepositsToRows([betas], [phrase({ id: 'tx-id' }), late], REGISTER))).toEqual(['tx-beta'])
    })

    it('knows the payer where the bank and the file write the same thing differently', () => {
      const from = (name: string, description: string) => phrase({ id: 'tx-from', description, merchant_name: name })
      // A number in the payer's own name, the name as the text when there is no message.
      expect(ids(matchDepositsToRows([paidBy('Bygg 2000 AB', '20017', '16')], [from('Bygg 2000 AB', 'Bygg 2000 AB')], REGISTER))).toEqual(['tx-from'])
      // The file's extra name field, and zeros in front of the OCR: only with the OCR in the text.
      expect(ids(matchDepositsToRows([paidBy('Alfa Bygg AB Att Ekonomi', '20017', '16')], [from('Alfa Bygg AB', '0020017')], REGISTER))).toEqual(['tx-from'])
      expect(ids(matchDepositsToRows([paidBy('Alfa Bygg AB Att Ekonomi', '20017', '16')], [from('Alfa Bygg AB', 'Tack')], REGISTER))).toEqual(['no_row'])
    })

    it('leaves a row that may be an earlier deposit booked late', () => {
      const dayBefore = { ...betas, date: '2026-09-15' }
      const idOnly = phrase({ id: 'tx-id' })
      expect(ids(matchDepositsToRows([dayBefore, alfas], [idOnly], REGISTER))).toEqual(['no_row', 'no_row'])
      // The earlier one has its row, or the deposit without a row is a later one: nothing speaks against it.
      expect(ids(matchDepositsToRows([dayBefore, alfas], [phrase({ id: 'tx-day-before', date: '2026-09-15' }), idOnly], REGISTER))).toEqual(['tx-day-before', 'tx-id'])
      expect(ids(matchDepositsToRows([alfas, { ...betas, date: '2026-09-17' }], [idOnly], REGISTER))).toEqual(['tx-id', 'no_row'])
    })

    it('takes a row that names no payer by the OCR in its text', () => {
      const ocrOnly = phrase({ id: 'tx-ocr', description: '20025' })
      expect(ids(matchDepositsToRows([alfas, betas], [ocrOnly], REGISTER))).toEqual(['no_row', 'tx-ocr'])
    })

    it('goes to neither of two deposits it fits equally well, in either order', () => {
      const idOnly = phrase({ id: 'tx-id' })
      for (const serials of [['16', '17'], [null, null]] as const) {
        const [alfa, beta] = [{ ...alfas, serial: serials[0] }, { ...betas, serial: serials[1] }]
        expect(ids(matchDepositsToRows([alfa, beta], [idOnly], REGISTER))).toEqual(['no_row', 'no_row'])
        expect(ids(matchDepositsToRows([beta, alfa], [idOnly], REGISTER))).toEqual(['no_row', 'no_row'])
        // Both rows are there, and neither says whose it is.
        expect(ids(matchDepositsToRows([alfa, beta], [idOnly, phrase({ id: 'tx-id2', description: 'SWED2609160XY9ZZ' })], REGISTER))).toEqual(['ambiguous', 'ambiguous'])
      }
      // The same payer's two invoices, and a row that says only who paid.
      const thanks = phrase({ id: 'tx-thanks', description: 'Tack', merchant_name: 'Beta Måleri AB' })
      expect(ids(matchDepositsToRows([betas, paidBy('Beta Måleri AB', '20033', '18')], [thanks], REGISTER))).toEqual(['no_row', 'no_row'])
    })

    it('takes a row that names no payer on the payment date alone', () => {
      // Equal rents: yesterday's row is another tenant's while today's has not synced.
      for (const date of ['2026-09-15', '2026-09-17']) {
        expect(ids(matchDepositsToRows([alfas], [phrase({ id: 'tx-id', date })], REGISTER))).toEqual(['no_row'])
      }
      expect(ids(matchDepositsToRows([betas], [{ ...betasRow, date: '2026-09-17' }], REGISTER))).toEqual(['tx-beta'])
    })

    it('leaves a row that already carries another deposit\'s payments to that deposit', () => {
      const stored = (deposit: BgMaxDeposit, serial: string | null) =>
        deposit.payments.map((p) => ({ provider_part_id: serial, amount: p.amount, reference: p.reference, counterparty_name: p.payer_name }))
      const numbered = (deposit: BgMaxDeposit, bgc_serial: string) => ({ ...deposit, payments: [{ ...deposit.payments[0]!, bgc_serial }] })
      const alfa = numbered(alfas, '000000000201')
      const beta = numbered(betas, '000000000202')
      const alfasRow = { ...phrase({ id: 'tx-a' }), parts: stored(alfas, '000000000201') }
      const free = phrase({ id: 'tx-b', description: 'SWED2609160XY9ZZ' })
      expect(ids(matchDepositsToRows([beta], [alfasRow], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([alfa], [alfasRow], REGISTER))).toEqual(['tx-a'])
      expect(ids(matchDepositsToRows([alfa, beta], [alfasRow, free], REGISTER))).toEqual(['tx-a', 'tx-b'])
      // The same file again finds its row, also beside one that looks the same.
      expect(ids(matchDepositsToRows([alfa], [alfasRow, free], REGISTER))).toEqual(['tx-a'])
      // Two halves of one invoice, told apart by Bankgirot's serial numbers.
      expect(ids(matchDepositsToRows([numbered(alfas, '000000000203')], [alfasRow], REGISTER))).toEqual(['no_row'])
      // A source without serials (camt.054 before BG Max): the amount and the reference say it.
      expect(ids(matchDepositsToRows([alfa], [{ ...alfasRow, parts: stored(alfas, 'CAMT-1') }], REGISTER))).toEqual(['tx-a'])
      // But not the amount and a word, nor another payer's payment of the same reference.
      const rent = paidBy('Alfa Bygg AB', 'Hyra', '16')
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', 'Hyra', '17')], [{ ...alfasRow, parts: stored(rent, 'CAMT-1') }], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', '20017', '17')], [{ ...alfasRow, parts: stored(alfas, 'CAMT-1') }], REGISTER))).toEqual(['no_row'])
      // Alfa's payments went to Beta's row while Alfa's own had not synced. Now it has.
      const alfasOwn = phrase({ id: 'tx-own', description: '20017', merchant_name: 'Alfa Bygg AB' })
      expect(ids(matchDepositsToRows([alfa, beta], [alfasRow, alfasOwn], REGISTER))).toEqual(['tx-own', 'tx-a'])
      // Not when a person has booked the row, nor when Alfa's new row does not carry the OCR.
      expect(ids(matchDepositsToRows([alfa, beta], [{ ...alfasRow, journal_entry_id: 'je-1' }, alfasOwn], REGISTER))).toEqual(['tx-own', 'no_row'])
      const thanks = phrase({ id: 'tx-thanks', description: 'Tack', merchant_name: 'Alfa Bygg AB' })
      expect(ids(matchDepositsToRows([alfa, beta], [alfasRow, thanks], REGISTER))).toEqual(['tx-thanks', 'no_row'])
    })

    it('does not keep a later day waiting for two rows that cannot be told apart', () => {
      const gammas = { ...paidBy('Gamma Golv AB', '20033', '18'), date: '2026-09-17' }
      const rows = [phrase({ id: 'tx-1' }), phrase({ id: 'tx-2', description: 'SWED2609160XY9ZZ' }), phrase({ id: 'tx-3', date: '2026-09-17', description: 'SWED2609170QQ1AA' })]
      expect(ids(matchDepositsToRows([alfas, betas, gammas], rows, REGISTER))).toEqual(['ambiguous', 'ambiguous', 'tx-3'])
      // Three deposits and two rows: the third may be the row of the day after.
      const deltas = paidBy('Delta El AB', '20041', '19')
      expect(ids(matchDepositsToRows([alfas, betas, deltas, gammas], rows, REGISTER))).toEqual(['ambiguous', 'ambiguous', 'ambiguous', 'no_row'])
    })

    it('never reads the bank\'s own id as an OCR', () => {
      const idOnly = phrase({ id: 'tx-id', description: 'SWED2609162AB1CD' })
      expect(matchDepositsToRows([paidBy('Alfa Bygg AB', '2609162', '16')], [idOnly], REGISTER)).toEqual([{ status: 'matched', row: idOnly, unconfirmed: true }])
    })

    it('is no proof that our own debits were paid', () => {
      const idOnly = phrase({ id: 'tx-id' })
      expect(ids(matchDepositsToRows([{ ...alfas, expected: true }], [idOnly], REGISTER))).toEqual(['no_row'])
      const worded = row({ id: 'tx-worded', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' })
      expect(ids(matchDepositsToRows([{ ...alfas, expected: true }], [worded], REGISTER))).toEqual(['tx-worded'])
    })

    it('reads a free text as the payer\'s words, not as an OCR', () => {
      const rent = phrase({ id: 'tx-rent', description: 'Hyra 2026', merchant_name: 'Beta Måleri AB' })
      const short = phrase({ id: 'tx-short', description: 'Faktura 102', merchant_name: 'Beta Måleri AB' })
      expect(ids(matchDepositsToRows([paidBy('Alfa Bygg AB', 'Hyra 2026', '16')], [rent], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', 'Hyra 2026', '16')], [rent], REGISTER))).toEqual(['tx-rent'])
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', 'Faktura 101', '16')], [short], REGISTER))).toEqual(['no_row'])
      expect(ids(matchDepositsToRows([paidBy('Beta Måleri AB', '102', '16')], [short], REGISTER))).toEqual(['tx-short'])
    })

    it('goes to the deposit whose payer it names, in either order, also when the deposits carry no serial', () => {
      const idOnly = phrase({ id: 'tx-id' })
      for (const [alfa, beta] of [[alfas, betas], [{ ...alfas, serial: null }, { ...betas, serial: null }]] as const) {
        expect(ids(matchDepositsToRows([alfa, beta], [betasRow], REGISTER))).toEqual(['no_row', 'tx-beta'])
        expect(ids(matchDepositsToRows([beta, alfa], [betasRow], REGISTER))).toEqual(['tx-beta', 'no_row'])
        expect(ids(matchDepositsToRows([alfa, beta], [idOnly, betasRow], REGISTER))).toEqual(['tx-id', 'tx-beta'])
        expect(ids(matchDepositsToRows([beta, alfa], [idOnly, betasRow], REGISTER))).toEqual(['tx-beta', 'tx-id'])
      }
    })

    it('never displaces a row that is the deposit by its own text', () => {
      const worded = row({ id: 'tx-worded', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' })
      const nextDay = row({ id: 'tx-giro', date: '2026-09-17', amount: 750, description: `BG ${OWN_BG}` })
      for (const own of [worded, nextDay]) {
        expect(ids(matchDepositsToRows([fjardes], [phrase({ id: 'tx-id' }), own], REGISTER))).toEqual([own.id])
      }
    })

    it('is offered to a deposit whose neighbour took the row that says bankgiro in its text', () => {
      const worded = row({ id: 'tx-worded', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' })
      const dayAfter = { ...betas, date: '2026-09-17' }
      expect(ids(matchDepositsToRows([alfas, dayAfter], [worded, { ...betasRow, date: '2026-09-17' }], REGISTER))).toEqual(['tx-worded', 'tx-beta'])
    })
  })

  it('takes a row that says Autogiro: an Autogiro deposit comes through the same bankgiro', () => {
    const autogiro = row({ id: 'tx-autogiro', date: '2026-09-16', amount: 750, description: 'AUTOGIRO INSÄTTNING' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [autogiro], REGISTER)).toEqual([{ status: 'matched', row: autogiro }])
  })

  it('takes no row further than three days from the payment date', () => {
    const late = row({ id: 'tx-late', date: '2026-09-20', amount: 750, description: 'BANKGIRO INBET' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [late], REGISTER)).toEqual([{ status: 'no_row' }])
  })

  it('prefers the row that prints the deposit serial number over an equally dated one', () => {
    const bare = row({ id: 'tx-bare', date: '2026-09-14', amount: 1500, description: `BG ${OWN_BG}` })
    const matches = matchDepositsToRows(deposits().slice(0, 1), [bare, ROWS[0]!], REGISTER)
    expect(matches).toEqual([{ status: 'matched', row: ROWS[0] }])
  })

  it('leaves a deposit ambiguous when two rows fit it equally well', () => {
    const twinA = row({ id: 'tx-a', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' })
    const twinB = row({ id: 'tx-b', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' })
    expect(matchDepositsToRows(deposits().slice(2, 3), [twinA, twinB], REGISTER)).toEqual([
      { status: 'ambiguous', candidates: 2 },
    ])
  })

  it('pairs deposits that look the same with as many rows that look the same', () => {
    const same = deposits()[2]!
    const twins = [same, { ...same, payments: [{ ...same.payments[0]!, payer_name: 'Någon Annan AB' }] }]
    const rows = [
      row({ id: 'tx-b', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' }),
      row({ id: 'tx-a', date: '2026-09-16', amount: 750, description: 'BANKGIRO INBET' }),
    ]
    const matches = matchDepositsToRows(twins, rows, REGISTER)
    expect(matches.map((m) => (m.status === 'matched' ? m.row.id : m.status))).toEqual(['tx-a', 'tx-b'])
  })

  it('lets the deposit that fits a row best claim it first', () => {
    // Two 750,00 deposits on the 16th and the 17th; only the 17th's row has synced.
    const sixteenth = deposits()[2]!
    const seventeenth = { ...sixteenth, date: '2026-09-17', serial: '00016' }
    const matches = matchDepositsToRows([sixteenth, seventeenth], [ROWS[2]!], REGISTER)
    expect(matches).toEqual([{ status: 'no_row' }, { status: 'matched', row: ROWS[2] }])
  })
})

// ── Attaching ───────────────────────────────────────────────────────────

describe('attachBgMaxDeposits', () => {
  it('previews without writing anything', async () => {
    const mock = setup()
    const summary = await attachBgMaxDeposits(mock.supabase as unknown as SupabaseClient, {
      companyId: 'company-1',
      userId: 'user-1',
      deposits: deposits(),
      apply: false,
    })
    expect(summary).toMatchObject({
      applied: false,
      deposits: 4,
      payments: 6,
      matched_deposits: 3,
      matched_payments: 5,
      no_row: 1,
      ambiguous: 0,
    })
    expect(mock.tables()).not.toContain('bank_transaction_parts')
    expect(mock.findCalls('transactions', 'update')).toEqual([])
    expect(loadInvoiceMatchPool).not.toHaveBeenCalled()
  })

  it('stores each payment as a part of its bank row and proposes the invoice its OCR names', async () => {
    const mock = setup()
    const summary = await attachBgMaxDeposits(mock.supabase as unknown as SupabaseClient, {
      companyId: 'company-1',
      userId: 'user-1',
      deposits: deposits(),
      apply: true,
    })

    const inserts = mock.payloads('bank_transaction_parts', 'insert') as Array<Array<Record<string, unknown>>>
    expect(inserts).toHaveLength(3)
    // Deposit 1: two payers, both resolved, summing to the row: one batch allocation.
    expect(inserts[0]).toEqual([
      expect.objectContaining({
        transaction_id: 'tx-seb', seq: 1, amount: 500, reference: '10017', counterparty_name: 'Kund AB',
        counterparty_org_number: '5560160680', provider_part_id: '000000000101',
        suggested_invoice_id: 'inv-1001', suggestion_reason: 'ocr_exact',
      }),
      expect.objectContaining({
        transaction_id: 'tx-seb', seq: 2, amount: 1000, reference: 'Faktura 1002', invoice_numbers: ['10025'],
        message: 'Tack för leveransen', suggested_invoice_id: 'inv-1002',
      }),
    ])
    // Deposit 2: the deduction is a negative part that pays no invoice.
    expect(inserts[1]).toEqual([
      expect.objectContaining({ transaction_id: 'tx-swedbank', amount: 250, suggested_invoice_id: 'inv-1003' }),
      expect.objectContaining({ transaction_id: 'tx-swedbank', amount: -50, suggested_invoice_id: null, suggestion_reason: null }),
    ])
    // Deposit 3: one payment for one invoice.
    expect(inserts[2]).toEqual([expect.objectContaining({ transaction_id: 'tx-worded', amount: 750, suggested_invoice_id: 'inv-1004' })])

    // The complete split marks its row; the single payment becomes the row's one-click match.
    expect(mock.payloads('transactions', 'update')).toEqual([
      { potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95, potential_invoice_id: null, potential_supplier_invoice_id: null },
      { potential_invoice_id: 'inv-1004' },
    ])
    expect(mock.payloads('payment_match_log', 'insert')).toEqual([
      expect.objectContaining({ transaction_id: 'tx-seb', action: 'auto_suggested', match_method: 'bankgiro_split' }),
      expect.objectContaining({ transaction_id: 'tx-worded', action: 'auto_suggested', invoice_id: 'inv-1004', match_method: 'bgmax_ocr_exact' }),
    ])
    // Never a new bank row, never the row's own amount, date or text.
    expect(mock.findCalls('transactions', 'insert')).toEqual([])
    for (const update of mock.payloads('transactions', 'update') as Array<Record<string, unknown>>) {
      expect(Object.keys(update).every((k) => k.startsWith('potential_'))).toBe(true)
    }

    expect(summary).toMatchObject({
      applied: true,
      matched_deposits: 3,
      matched_payments: 5,
      suggested_payments: 4,
      ready_rows: 2,
      no_row: 1,
    })
    expect(summary.outcomes[3]).toMatchObject({ date: '2026-09-30', amount: 999, status: 'no_row', transaction_id: null })
  })

  it('a deposit with no bank row writes nothing and attaches once the row has synced', async () => {
    const lateRow = row({ id: 'tx-30th', date: '2026-09-30', amount: 999, description: `BG ${OWN_BG} 00015` })
    const before = setup()
    await attachBgMaxDeposits(before.supabase as unknown as SupabaseClient, {
      companyId: 'company-1', userId: 'user-1', deposits: deposits().slice(3), apply: true,
    })
    expect(before.tables()).not.toContain('bank_transaction_parts')

    const after = setup([...ROWS, lateRow])
    const summary = await attachBgMaxDeposits(after.supabase as unknown as SupabaseClient, {
      companyId: 'company-1', userId: 'user-1', deposits: deposits().slice(3), apply: true,
    })
    expect(summary.matched_deposits).toBe(1)
    expect(after.payloads('bank_transaction_parts', 'insert')).toEqual([
      [expect.objectContaining({ transaction_id: 'tx-30th', amount: 999, reference: null, suggested_invoice_id: null })],
    ])
  })

  it('is idempotent: the same file again writes the same split and no second hint', async () => {
    const first = setup()
    await attachBgMaxDeposits(first.supabase as unknown as SupabaseClient, {
      companyId: 'company-1', userId: 'user-1', deposits: deposits(), apply: true,
    })
    // The rows as the first upload left them.
    const afterFirst = ROWS.map((r) =>
      r.id === 'tx-seb'
        ? { ...r, potential_match_method: 'bankgiro_split' }
        : r.id === 'tx-worded'
          ? { ...r, potential_invoice_id: 'inv-1004' }
          : r,
    )
    const second = setup(afterFirst)
    const summary = await attachBgMaxDeposits(second.supabase as unknown as SupabaseClient, {
      companyId: 'company-1', userId: 'user-1', deposits: deposits(), apply: true,
    })

    expect(second.payloads('bank_transaction_parts', 'insert')).toEqual(first.payloads('bank_transaction_parts', 'insert'))
    // Each row's split replaces its previous one: a delete per row before the insert.
    expect(second.findCalls('bank_transaction_parts', 'delete')).toHaveLength(3)
    expect(second.payloads('transactions', 'update')).not.toContainEqual({ potential_invoice_id: 'inv-1004' })
    expect(summary.ready_rows).toBe(2)
  })

  it('stores the split of a booked row without proposing invoices', async () => {
    const booked = ROWS.map((r) => (r.id === 'tx-seb' ? { ...r, journal_entry_id: 'je-1' } : r))
    const mock = setup(booked)
    await attachBgMaxDeposits(mock.supabase as unknown as SupabaseClient, {
      companyId: 'company-1', userId: 'user-1', deposits: deposits().slice(0, 1), apply: true,
    })
    expect(mock.payloads('bank_transaction_parts', 'insert')).toEqual([
      [
        expect.objectContaining({ seq: 1, suggested_invoice_id: null }),
        expect.objectContaining({ seq: 2, suggested_invoice_id: null }),
      ],
    ])
    expect(mock.findCalls('transactions', 'update')).toEqual([])
  })

  it('fails the call when the split write is refused', async () => {
    const mock = setup()
    mock.setTable('bank_transaction_parts', { error: { message: 'new row violates row-level security policy' } })
    await expect(
      attachBgMaxDeposits(mock.supabase as unknown as SupabaseClient, {
        companyId: 'company-1', userId: 'user-1', deposits: deposits().slice(0, 1), apply: true,
      }),
    ).rejects.toThrow(/bank_transaction_parts delete refused/)
  })
})

describe('attachBgMaxDeposits with auto_book_customer_payments (crm#2226)', () => {
  const apply = (mock: ReturnType<typeof setup>) =>
    attachBgMaxDeposits(mock.supabase as unknown as SupabaseClient, {
      companyId: 'company-1',
      userId: 'user-1',
      deposits: deposits(),
      apply: true,
    })

  it('books the payment whose OCR names its invoice, instead of hinting it', async () => {
    mockReadSwitch.mockResolvedValue(true)
    mockAutoBookPayment.mockResolvedValue({ ok: true, journalEntryId: 'je-1' })
    const mock = setup()

    const summary = await apply(mock)

    // Deposit 3: one payment, OCR 10041 for invoice 1004.
    expect(mockAutoBookPayment).toHaveBeenCalledTimes(1)
    expect(mockAutoBookPayment).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      expect.objectContaining({ id: 'tx-worded' }),
      { id: 'inv-1004' },
    )
    // Deposit 1 names invoice 1002 in a message, not by OCR: it stays a suggestion.
    expect(mockAutoBookSplit).not.toHaveBeenCalled()
    expect(mock.payloads('transactions', 'update')).toEqual([
      { potential_match_method: 'bankgiro_split', potential_match_confidence: 0.95, potential_invoice_id: null, potential_supplier_invoice_id: null },
    ])
    expect(summary).toMatchObject({ ready_rows: 1, booked_rows: 1 })
  })

  it('suggests the invoice, and books nothing, on a row found by its reference without the OCR', async () => {
    mockReadSwitch.mockResolvedValue(true)
    mockAutoBookPayment.mockResolvedValue({ ok: true, journalEntryId: 'je-1' })
    const idOnly = row({ id: 'tx-id', date: '2026-09-16', amount: 750, description: 'SWED2609160AB1CD', reference: 'Bankgiro inbetalning' })
    const mock = setup([idOnly])
    expect(await apply(mock)).toMatchObject({ matched_deposits: 1, ready_rows: 1, booked_rows: 0 })
    expect(mockAutoBookPayment).not.toHaveBeenCalled()
    expect(mock.payloads('transactions', 'update')).toEqual([{ potential_invoice_id: 'inv-1004' }])
    const thanks = setup([{ ...idOnly, description: 'Tack', original_description: 'Tack', merchant_name: 'Fjärde Kunden AB' }])
    expect(await apply(thanks)).toMatchObject({ matched_deposits: 1, ready_rows: 1, booked_rows: 0 })
    expect(mockAutoBookPayment).not.toHaveBeenCalled()

    // The same deposit's row with its payer and OCR books as it does at other banks.
    const named = setup([{ ...idOnly, description: '10041', original_description: '10041', merchant_name: 'Fjärde Kunden AB' }])
    expect(await apply(named)).toMatchObject({ matched_deposits: 1, booked_rows: 1 })
  })

  it('books a complete split whose every part names its invoice by OCR', async () => {
    mockReadSwitch.mockResolvedValue(true)
    mockAutoBookPayment.mockResolvedValue({ ok: false, code: 'INVOICE_PAID_NO_FISCAL_PERIOD' })
    mockSplitAllocations.mockReturnValue([
      { invoice_id: 'inv-1001', amount: 500 },
      { invoice_id: 'inv-1002', amount: 1000 },
    ])
    mockAutoBookSplit.mockResolvedValue({ ok: true, journalEntryId: 'je-split' })
    const mock = setup()

    const summary = await apply(mock)

    expect(mockAutoBookSplit).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1' }),
      expect.objectContaining({ id: 'tx-seb' }),
      [
        { invoice_id: 'inv-1001', amount: 500 },
        { invoice_id: 'inv-1002', amount: 1000 },
      ],
    )
    // The single payment's booking was refused: it keeps its hint.
    expect(mock.payloads('transactions', 'update')).toContainEqual({ potential_invoice_id: 'inv-1004' })
    expect(summary).toMatchObject({ booked_rows: 1, ready_rows: 1 })
  })

  it('books nothing with the switch off', async () => {
    const mock = setup()

    const summary = await apply(mock)

    expect(mockAutoBookPayment).not.toHaveBeenCalled()
    expect(mockAutoBookSplit).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ ready_rows: 2, booked_rows: 0 })
  })
})
