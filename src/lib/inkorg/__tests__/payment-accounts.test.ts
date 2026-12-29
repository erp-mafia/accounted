import { describe, expect, it } from 'vitest'
import { MAX_DECISION_ACTIONS, focusDecision, offersRemoval } from '../decision'
import { inkorgPaymentAccounts, namedPaymentAccount, paymentAccountOfCard, type InkorgPaymentAccount } from '../payment-accounts'
import { makeItem, reading } from './fixtures'

type Row = Parameters<typeof inkorgPaymentAccounts>[0][number]
const NO_ROWS: ReadonlySet<string> = new Set()

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: 'acc',
    name: null,
    ledger_account: '1930',
    enabled: true,
    is_primary: false,
    bank_connection_id: null,
    currency: 'SEK',
    kind: 'bank',
    card_last4: null,
    ...overrides,
  }
}

const TANK: InkorgPaymentAccount = { id: 'tank', name: 'Tankkort', ledger_account: '1939', kind: 'bank', card_last4: [], own_cards_only: false }
const FUEL: InkorgPaymentAccount = { ...TANK, id: 'fuel', name: 'Drivmedelskort', card_last4: ['3667'], own_cards_only: true }
const CARD: InkorgPaymentAccount = { id: 'card', name: 'Företagskort', ledger_account: '2890', kind: 'card', card_last4: ['5511', '7702'], own_cards_only: true }

describe('inkorgPaymentAccounts', () => {
  it('keeps the cards and the accounts no bank feed brings rows in for, cards first', () => {
    const accounts = inkorgPaymentAccounts([
      row({ id: 'bank', name: 'Företagskonto', ledger_account: '1930', is_primary: true, bank_connection_id: 'conn' }),
      row({ id: 'tank', name: ' Tankkort ', ledger_account: '1939' }),
      row({ id: 'card', name: 'Företagskort', ledger_account: '2890', kind: 'card', card_last4: ['5511', '7702'] }),
    ], NO_ROWS)
    expect(accounts).toEqual([CARD, TANK])
  })

  it('leaves out the primary account, a fed account, a switched-off one, a currency account and a ledger that is no cash or card ledger', () => {
    expect(
      inkorgPaymentAccounts([
        // The primary account is "Företagskontot", even with no bank connection.
        row({ id: 'primary', is_primary: true }),
        // A fed account brings the purchase in as a row of its own.
        row({ id: 'savings', ledger_account: '1940', bank_connection_id: 'conn' }),
        row({ id: 'off', ledger_account: '1941', enabled: false }),
        row({ id: 'eur', ledger_account: '1942', currency: 'EUR' }),
        row({ id: 'odd', ledger_account: '1686' }),
      ], NO_ROWS),
    ).toEqual([])
  })

  it('leaves out an account that holds bank rows: an imported statement brings the purchase in as a row to match', () => {
    const rows = [row({ id: 'primary', is_primary: true }), row({ id: 'tank', ledger_account: '1939' }), row({ id: 'card', ledger_account: '2890', kind: 'card', card_last4: ['5511'] })]
    expect(inkorgPaymentAccounts(rows, new Set(['card'])).map((a) => a.id)).toEqual(['tank'])
  })

  it('leaves out the account "Företagskontot" stands for when no primary is flagged: the only bank account', () => {
    expect(inkorgPaymentAccounts([row({ id: 'only', ledger_account: '1939' })], NO_ROWS)).toEqual([])
  })

  it('a bank account carries the numbers registered on it, as a card does', () => {
    const [account] = inkorgPaymentAccounts([row({ is_primary: true }), row({ id: 'fuel', name: 'Drivmedelskort', ledger_account: '1939', card_last4: ['3667'] })], NO_ROWS)
    expect(account).toEqual(FUEL)
  })

  it('a number on the primary account or on a fed one names no other account that carries it', () => {
    const fuel = row({ id: 'fuel', ledger_account: '1939', card_last4: ['3667'] })
    for (const other of [row({ id: 'primary', is_primary: true, card_last4: ['3667'] }), row({ id: 'fed', ledger_account: '1940', bank_connection_id: 'conn', card_last4: ['3667'] })]) {
      const accounts = inkorgPaymentAccounts([row({ id: 'main', is_primary: true, ledger_account: '1935' }), other, fuel], NO_ROWS)
      expect(accounts.map((a) => [a.id, a.card_last4, a.own_cards_only])).toEqual([['fuel', [], true]])
      expect(namedPaymentAccount(accounts, '3667')).toBeNull()
    }
  })

  it('drops a number another card carries, also a card left out for its rows: the purchase may be that card\'s row', () => {
    const rows = [
      row({ id: 'primary', is_primary: true }),
      row({ id: 'fed-card', ledger_account: '2890', kind: 'card', card_last4: ['5511'] }),
      row({ id: 'card', ledger_account: '2899', kind: 'card', card_last4: ['5511', '7702'] }),
    ]
    const accounts = inkorgPaymentAccounts(rows, new Set(['fed-card']))
    expect(accounts.map((a) => [a.id, a.card_last4])).toEqual([['card', ['7702']]])
    expect(paymentAccountOfCard(accounts, '5511')).toBeNull()
    expect(namedPaymentAccount(accounts, '5511')).toBeNull()
    expect(paymentAccountOfCard(accounts, '7702')?.id).toBe('card')
  })
})

describe('paymentAccountOfCard', () => {
  it('names the registered card the read number is one of', () => {
    expect(paymentAccountOfCard([TANK, CARD], '5511')).toBe(CARD)
    expect(paymentAccountOfCard([TANK, CARD], '•• 7702')).toBe(CARD)
  })

  it('names a bank account the read number is registered on', () => {
    expect(paymentAccountOfCard([TANK, CARD, FUEL], '3667')).toBe(FUEL)
    expect(paymentAccountOfCard([CARD, { ...FUEL, card_last4: ['5511'] }], '5511')).toBeNull()
  })

  it('never a guess: no number, an unknown number, or two cards with the same number name none', () => {
    expect(paymentAccountOfCard([CARD], null)).toBeNull()
    expect(paymentAccountOfCard([CARD], '5512')).toBeNull()
    expect(paymentAccountOfCard([CARD, { ...CARD, id: 'card-2', ledger_account: '2899' }], '5511')).toBeNull()
  })
})

describe('namedPaymentAccount', () => {
  it('the registered card the number is one of, else the one account unless the receipt names another card', () => {
    expect(namedPaymentAccount([TANK, CARD], '7702')).toBe(CARD)
    expect(namedPaymentAccount([TANK, CARD], null)).toBeNull()
    expect(namedPaymentAccount([TANK], '9999')).toBe(TANK)
    expect(namedPaymentAccount([CARD], null)).toBe(CARD)
    // The one card is not the card the receipt names: the person picks from the list.
    expect(namedPaymentAccount([CARD], '9999')).toBeNull()
    // Nor is a bank account that says which cards pay from it.
    expect(namedPaymentAccount([FUEL], '9999')).toBeNull()
    expect(namedPaymentAccount([FUEL], null)).toBe(FUEL)
  })
})

describe('focusDecision: paid with a card or another account without a bank feed', () => {
  const receipt = (cardLast4: string | null) =>
    makeItem({ extracted_data: reading({ documentKind: 'receipt', payment: { method: 'card', cardLast4 }, totals: { total: 120 } }) })

  it('offers the account between the company account and privately when the company has one', () => {
    const d = focusDecision(receipt('9999'), { paymentAccounts: [TANK] })
    expect(d.question).toBe('who_paid')
    expect(d.actions).toEqual(['match_purchase', 'paid_from_account', 'expense'])
    // The removal falls off the three and stays a quiet link, beside "nobody yet" as before.
    expect(d.quietActions).toEqual(['not_underlag', 'register_invoice'])
    // The one such account is the answer's own name.
    expect(d.paymentAccount).toBe(TANK)
    expect(focusDecision(receipt('9999'), { paymentAccounts: [TANK, CARD] }).paymentAccount).toBeNull()
  })

  it('a lone card the receipt names another number for is offered from the list, never first', () => {
    const d = focusDecision(receipt('9999'), { paymentAccounts: [CARD] })
    expect(d.actions).toEqual(['match_purchase', 'paid_from_account', 'expense'])
    expect(d.paymentAccount).toBeNull()
  })

  it('leads with the card when the receipt names one of its numbers', () => {
    const d = focusDecision(receipt('5511'), { paymentAccounts: [TANK, CARD] })
    expect(d.actions).toEqual(['paid_from_account', 'match_purchase', 'expense'])
    expect(d.paymentAccount).toBe(CARD)
  })

  it('leads with the bank account the receipt\'s card number is registered on', () => {
    const d = focusDecision(receipt('3667'), { paymentAccounts: [FUEL, CARD] })
    expect(d.actions).toEqual(['paid_from_account', 'match_purchase', 'expense'])
    expect(d.paymentAccount).toBe(FUEL)
  })

  it('reads the card off the receipt an invoice came with', () => {
    const invoice = makeItem({
      id: 'invoice',
      extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-10-30' } }),
      pairing: { role: 'invoice', receipt_item_id: 'receipt', basis: 'invoice_number' },
    })
    const companion = makeItem({
      id: 'receipt',
      extracted_data: reading({ documentKind: 'receipt', payment: { method: 'card', cardLast4: '7702' } }),
      pairing: { role: 'receipt', invoice_item_id: 'invoice', basis: 'invoice_number' },
    })
    const d = focusDecision(invoice, { companion, paymentAccounts: [CARD] })
    expect(d.actions).toEqual(['paid_from_account', 'match_purchase', 'expense'])
    expect(d.paymentAccount).toBe(CARD)
  })

  it('names the card the evidence line shows when the invoice and its receipt read different cards', () => {
    const OTHER: InkorgPaymentAccount = { id: 'other', name: 'Kort två', ledger_account: '2891', kind: 'card', card_last4: ['4400'], own_cards_only: true }
    const invoice = makeItem({
      id: 'invoice',
      extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-10-30' }, payment: { method: 'card', cardLast4: '4400' } }),
      pairing: { role: 'invoice', receipt_item_id: 'receipt', basis: 'invoice_number' },
    })
    const companion = makeItem({
      id: 'receipt',
      extracted_data: reading({ documentKind: 'receipt', payment: { method: 'card', cardLast4: '7702' } }),
      pairing: { role: 'receipt', invoice_item_id: 'invoice', basis: 'invoice_number' },
    })
    const d = focusDecision(invoice, { companion, paymentAccounts: [CARD, OTHER] })
    expect(d.evidence).toMatchObject({ kind: 'paid_with', cardLast4: '7702' })
    expect(d.actions[0]).toBe('paid_from_account')
    expect(d.paymentAccount).toBe(CARD)
  })

  it('keeps "nobody yet" for a document not read as a receipt, as a quiet link beside the removal', () => {
    const d = focusDecision(makeItem({ extracted_data: reading({ totals: { total: 99 } }) }), { paymentAccounts: [TANK] })
    expect(d.actions).toEqual(['match_purchase', 'paid_from_account', 'expense'])
    expect(d.quietActions).toEqual(['register_invoice', 'not_underlag'])
  })

  it('without such an account the answers are as before', () => {
    expect(focusDecision(receipt('5511')).actions).toEqual(['match_purchase', 'expense', 'not_underlag'])
    expect(focusDecision(receipt('5511'), { paymentAccounts: [] }).quietActions).toEqual(['register_invoice'])
    const other = focusDecision(makeItem({ extracted_data: reading({ totals: { total: 99 } }) }))
    expect(other.actions).toEqual(['match_purchase', 'expense', 'register_invoice'])
    expect(other.quietActions).toEqual(['not_underlag'])
  })

  it('a bank row found for it, or an unpaid invoice, is not asked about the account', () => {
    const match = { transaction_id: 'tx-1', date: '2026-10-02', amount: -120, currency: 'SEK', counterparty: null, basis: 'rule_amount_date' as const, evidence_level: 'trolig' as const }
    expect(focusDecision(receipt('5511'), { bankMatch: match, paymentAccounts: [CARD] }).actions).not.toContain('paid_from_account')
    const invoice = makeItem({ extracted_data: reading({ documentKind: 'supplier_invoice', invoice: { dueDate: '2026-10-30' } }) })
    expect(focusDecision(invoice, { paymentAccounts: [CARD] }).actions).not.toContain('paid_from_account')
  })

  it('never more than three answers, and the removal is still offered', () => {
    const item = receipt('5511')
    const d = focusDecision(item, { paymentAccounts: [TANK, CARD] })
    expect(d.actions.length).toBeLessThanOrEqual(MAX_DECISION_ACTIONS)
    expect([...d.actions, ...d.quietActions]).toContain('not_underlag')
    expect(offersRemoval(item)).toBe(true)
  })
})
