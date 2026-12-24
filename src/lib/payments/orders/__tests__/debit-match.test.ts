import { describe, expect, it } from 'vitest'
import type { Transaction } from '@/types'
import { debitNamesPayee, debitNamesPayeeInFull, findOrderForDebit, type OrderDebit } from '../debit-match'
import { ARCIM, arcimDebit, arcimOrder } from './fixtures'

function debitOf(row: Transaction): OrderDebit {
  return {
    amount: row.amount,
    currency: row.currency,
    date: row.date,
    value_date: row.value_date ?? null,
    cash_account_id: row.cash_account_id,
    description: row.description,
    reference: row.reference,
    counterparty_iban: row.counterparty_iban,
    counterparty_account: row.counterparty_account,
    end_to_end_id: row.end_to_end_id ?? null,
  }
}

/** Row 0d1d0000: Swedbank's debit of order 40e40000, no end-to-end id, bankgiro zero-padded in the text. */
const SWEDBANK = debitOf(arcimDebit())
/** The same debit as a bank that writes nothing a matcher can read would report it. */
const BARE = { ...SWEDBANK, description: 'UTBETALNING', reference: null }

describe('findOrderForDebit', () => {
  it('matches the production Swedbank debit to its executed order: amount, account, date and the zero-padded bankgiro', () => {
    const match = findOrderForDebit(SWEDBANK, [arcimOrder()])

    expect(match).toMatchObject({ confidence: 0.98, basis: 'payee' })
    expect(match?.order.id).toBe(ARCIM.orderId)
  })

  it('matches by the end-to-end id whatever its case, before amount or date are even looked at', () => {
    const other = arcimOrder({
      id: 'other',
      supplier_invoice_id: 'inv-other',
      amount: 9.5,
      requested_execution_date: '2026-01-01',
      cash_account_id: 'acct-x',
      end_to_end_id: `ACC${'b'.repeat(32)}`,
    })
    const debit = { ...BARE, amount: -9.5, end_to_end_id: `ACC${'B'.repeat(32)}` }

    const match = findOrderForDebit(debit, [arcimOrder(), other])

    expect(match).toMatchObject({ confidence: 0.99, basis: 'end_to_end_id' })
    expect(match?.order.id).toBe('other')
  })

  it('settles a unique amount, account and date match without payee evidence at 0.95', () => {
    expect(findOrderForDebit(BARE, [arcimOrder()])).toMatchObject({ confidence: 0.95, basis: 'amount_account_date' })
  })

  it('lets a debit the feed could not bind to an account match', () => {
    expect(findOrderForDebit({ ...SWEDBANK, cash_account_id: null }, [arcimOrder()])).toMatchObject({ confidence: 0.98 })
  })

  it('never matches a debit from another account', () => {
    expect(findOrderForDebit({ ...SWEDBANK, cash_account_id: 'another-account' }, [arcimOrder()])).toBeNull()
  })

  it('never matches another amount, a credit or another currency', () => {
    expect(findOrderForDebit({ ...SWEDBANK, amount: -10.01 }, [arcimOrder()])).toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, amount: 10 }, [arcimOrder()])).toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, currency: 'EUR' }, [arcimOrder()])).toBeNull()
  })

  it('keeps to the execution window, the day before to three days after, by booking date or value date', () => {
    const orders = [arcimOrder()]
    expect(findOrderForDebit({ ...SWEDBANK, date: '2026-10-12', value_date: null }, orders)).not.toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, date: '2026-10-16', value_date: null }, orders)).not.toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, date: '2026-10-11', value_date: null }, orders)).toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, date: '2026-10-17', value_date: null }, orders)).toBeNull()
    // Booked after a weekend, value-dated on the execution day.
    expect(findOrderForDebit({ ...SWEDBANK, date: '2026-10-20', value_date: '2026-10-14' }, orders)).not.toBeNull()
  })

  it('refuses two orders of the same amount on the same day without payee evidence, and picks the one the text names', () => {
    const mattsson = arcimOrder()
    const derome = arcimOrder({
      id: 'order-derome',
      supplier_invoice_id: 'inv-derome',
      end_to_end_id: `ACC${'1'.repeat(32)}`,
      payee_bankgiro: '50501055',
      payee_name: 'Derome Bygg AB',
    })

    expect(findOrderForDebit(BARE, [mattsson, derome])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [mattsson, derome])?.order.id).toBe(ARCIM.orderId)
    expect(findOrderForDebit({ ...BARE, description: 'DEROME BYGG BG 5050-1055' }, [mattsson, derome])?.order.id).toBe('order-derome')
    expect(findOrderForDebit({ ...BARE, counterparty_account: '5050-1055' }, [mattsson, derome])?.order.id).toBe('order-derome')
  })

  it('ignores orders no debit may settle: unsigned, already matched, without an invoice or without a payment at the bank', () => {
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ status: 'approved' })])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ status: 'submitted' })])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ supplier_invoice_payment_id: 'sip-earlier' })])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ supplier_invoice_id: null })])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ provider_payment_id: null })])).toBeNull()
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ status: 'accepted' })])).toMatchObject({ confidence: 0.98 })
    expect(findOrderForDebit(SWEDBANK, [arcimOrder({ status: 'awaiting_second_signer' })])).toMatchObject({ confidence: 0.98 })
  })

  it('never settles by amount a debit that carries another of our end-to-end ids, but a bank id of its own does not stand in the way', () => {
    expect(findOrderForDebit({ ...SWEDBANK, end_to_end_id: `ACC${'f'.repeat(32)}` }, [arcimOrder()])).toBeNull()
    expect(findOrderForDebit({ ...SWEDBANK, end_to_end_id: 'NOTPROVIDED' }, [arcimOrder()])).toMatchObject({ confidence: 0.98 })
  })

  it("tells two payments of one amount to one payee apart by the bank's own id of each in the text", () => {
    const november = arcimOrder({ id: 'november', provider_payment_id: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d' })
    const december = arcimOrder({ id: 'december', end_to_end_id: `ACC${'1'.repeat(32)}`, provider_payment_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' })
    // As SEB writes it for a business account: without hyphens, and our end-to-end id nowhere.
    const seb = (id: string) => ({ ...SWEDBANK, description: `5990000001 EndToEndID: ${id} ${id.slice(0, 16)}...\nOriginator's Reference: Ulti\n${id}\n5447` })

    expect(findOrderForDebit(seb('1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed'), [november, december])).toMatchObject({ order: { id: 'december' }, confidence: 0.99, basis: 'end_to_end_id' })
    expect(findOrderForDebit(seb('9B1DEB4D3B7D4BAD9BDD2B0D7B3DCB6D'), [november, december])).toMatchObject({ order: { id: 'november' }, basis: 'end_to_end_id' })
    expect(findOrderForDebit(seb('1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed'), [november, december])).toMatchObject({ order: { id: 'december' }, basis: 'end_to_end_id' })
    // A longer id that holds it is another id.
    expect(findOrderForDebit(seb('1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed07'), [november, december])).toBeNull()
    // A row that names both is a person's to split, and a payment made in the online bank has an id nobody here knows.
    expect(findOrderForDebit(seb('1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed 9b1deb4d3b7d4bad9bdd2b0d7b3dcb6d'), [november, december])).toBeNull()
    expect(findOrderForDebit(seb('6ec0bd7f11c043da975e2a8ad9ebae0b'), [november, december])).toBeNull()
    // One of our own ids names its payment and no other, whatever the text says.
    expect(findOrderForDebit({ ...seb('1b9d6bcdbbfd4b2d9b5dab8dfbbd4bed'), end_to_end_id: `ACC${'9'.repeat(32)}` }, [november, december])).toBeNull()
  })

  it('answers null for no candidates', () => {
    expect(findOrderForDebit(SWEDBANK, [])).toBeNull()
  })
})

describe('debitNamesPayee', () => {
  it('finds the bankgiro zero-padded, hyphenated, or as the counterparty account, never inside a longer number', () => {
    const order = arcimOrder()
    expect(debitNamesPayee({ ...BARE, description: 'EXEMPEL BG 0000055778815' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'BG 5577-8815' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, reference: '55778815' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, counterparty_account: '5577-8815' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'REF 155778815' }, order)).toBe(false)
    expect(debitNamesPayee({ ...BARE, description: 'REF 557788151' }, order)).toBe(false)
  })

  it('finds the plusgiro the same way, and never a run of four digits or fewer', () => {
    const order = arcimOrder({ payee_bankgiro: null, payee_plusgiro: '12345-6', payee_name: 'Okänd' })
    expect(debitNamesPayee({ ...BARE, description: 'PG 123456' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'PG 1234' }, arcimOrder({ payee_bankgiro: null, payee_plusgiro: '1234', payee_name: 'Okänd' }))).toBe(false)
  })

  it('matches the payee IBAN against the counterparty IBAN, spaces and case aside', () => {
    const order = arcimOrder({ payee_bankgiro: null, payee_iban: 'SE4550000000058398257466', payee_name: 'Okänd' })
    expect(debitNamesPayee({ ...BARE, counterparty_iban: 'se45 5000 0000 0583 9825 7466' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, counterparty_iban: 'SE4550000000058398257467' }, order)).toBe(false)
  })

  it('finds the payee name by its significant words, legal forms and short words aside, half of them enough', () => {
    const order = arcimOrder({ payee_bankgiro: null })
    expect(debitNamesPayee({ ...BARE, description: 'EXEMPEL SYSTEMS' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'Exempel System AB' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'SYSTEMS AB' }, order)).toBe(true)
    expect(debitNamesPayee({ ...BARE, description: 'AB' }, order)).toBe(false)
    expect(debitNamesPayee({ ...BARE, description: 'VATTENFALL' }, order)).toBe(false)
    expect(debitNamesPayee({ ...BARE, description: 'ICA' }, arcimOrder({ payee_bankgiro: null, payee_name: 'ICA AB' }))).toBe(false)
    expect(debitNamesPayee({ ...BARE, description: 'AKERI SVENSSON' }, arcimOrder({ payee_bankgiro: null, payee_name: 'Åkeri Svensson AB' }))).toBe(true)
  })
})

describe('debitNamesPayeeInFull', () => {
  it('takes the whole name or an account of the payee, never only a surname somebody else has too', () => {
    const bo = arcimOrder({ payee_name: 'Bo Åkerlund', payee_bankgiro: null, payee_account: '901234567' })
    const names = (own: Partial<OrderDebit>) => debitNamesPayeeInFull({ ...BARE, ...own }, bo)

    expect(names({ description: 'LÖN BO AKERLUND 000123' })).toBe(true)
    expect(names({ description: 'LÖN', counterparty_account: '8327901234567' })).toBe(true)
    for (const description of ['LÖN ANNA ÅKERLUND', 'LÖN BOEL ÅKERLUND']) {
      expect(debitNamesPayee({ ...BARE, description }, bo)).toBe(true)
      expect(names({ description })).toBe(false)
    }
  })
})
