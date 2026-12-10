import { describe, expect, it } from 'vitest'
import {
  cardColumnsForKey,
  cardPayeeKeys,
  classifyPayeeChange,
  payeeAlertFor,
  payeeHoldFor,
  payeeKeyGiro,
  payeeKeyLabel,
  paymentOrderPayeeKey,
  statedPayeeKey,
} from '../payee-change'

const CARD_BG = { bankgiro: '5050-1055', plusgiro: null, clearing_number: null, account_number: null, bank_account: null, iban: null }

describe('statedPayeeKey and cardPayeeKeys: the database key format, normalised', () => {
  it('reads the stated account in payment_order_payee_check order and normalises digits and IBANs', () => {
    expect(statedPayeeKey({ payee_bankgiro: '5050-1055', payee_plusgiro: '12345-6' })).toBe('bankgiro:50501055')
    expect(statedPayeeKey({ payee_plusgiro: ' 1234 56-6 ' })).toBe('plusgiro:1234566')
    expect(statedPayeeKey({ payee_clearing: '8327-9', payee_account: '123 456 789' })).toBe('bank_account:83279:123456789')
    expect(statedPayeeKey({ payee_clearing: '8327', payee_account: null })).toBeNull()
    expect(statedPayeeKey({ payee_iban: 'se45 5000 0000 0583 9825 7466' })).toBe('iban:SE4550000000058398257466')
    expect(statedPayeeKey({})).toBeNull()
  })

  it('lists every account on the card in payment priority, the free text only with a separator', () => {
    expect(
      cardPayeeKeys({
        bankgiro: '5050-1055',
        plusgiro: '1234566',
        clearing_number: '3300',
        account_number: '7001011234',
        bank_account: '8327-9 123456789',
        iban: 'SE4550000000058398257466',
      }),
    ).toEqual([
      'bankgiro:50501055',
      'plusgiro:1234566',
      'bank_account:3300:7001011234',
      'bank_account:8327:9123456789',
      'iban:SE4550000000058398257466',
    ])
    expect(cardPayeeKeys({ bank_account: '83279123456789' })).toEqual([])
    expect(cardPayeeKeys({})).toEqual([])
  })
})

describe('paymentOrderPayeeKey: payment_order_payee_key over the order\'s own type', () => {
  const order = (fields: Record<string, string | null>) => ({
    payee_type: 'bank_account',
    payee_bankgiro: null,
    payee_plusgiro: null,
    payee_clearing: null,
    payee_account: null,
    payee_iban: null,
    ...fields,
  })

  it('keys the account the order pays, by its type only, in the database format', () => {
    expect(paymentOrderPayeeKey(order({ payee_type: 'bankgiro', payee_bankgiro: '5050-1055' }))).toBe('bankgiro:50501055')
    expect(paymentOrderPayeeKey(order({ payee_type: 'plusgiro', payee_plusgiro: '1234 56-6' }))).toBe('plusgiro:1234566')
    expect(paymentOrderPayeeKey(order({ payee_clearing: '8327-9', payee_account: '123 456 789' }))).toBe('bank_account:83279:123456789')
    expect(paymentOrderPayeeKey(order({ payee_type: 'iban', payee_iban: 'de89 3704 0044 0532 0130 00' }))).toBe('iban:DE89370400440532013000')
    // Another column filled in is not the account this order pays.
    expect(paymentOrderPayeeKey(order({ payee_type: 'bankgiro', payee_bankgiro: '5050-1055', payee_clearing: '3300', payee_account: '1234567' }))).toBe(
      'bankgiro:50501055',
    )
  })

  it('keys nothing for an order whose account is incomplete or of no known type', () => {
    expect(paymentOrderPayeeKey(order({ payee_clearing: '8327', payee_account: null }))).toBeNull()
    expect(paymentOrderPayeeKey(order({ payee_type: 'bankgiro', payee_bankgiro: ' - ' }))).toBeNull()
    expect(paymentOrderPayeeKey(order({ payee_type: 'swish', payee_bankgiro: '5050-1055' }))).toBeNull()
  })
})

describe('classifyPayeeChange', () => {
  it('is same when the invoice states nothing, or an account the card holds (any of them)', () => {
    expect(classifyPayeeChange({ invoice: {}, card: CARD_BG })).toEqual({ kind: 'same', statedKey: null, cardKey: 'bankgiro:50501055' })
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '50501055' }, card: CARD_BG }).kind).toBe('same')
    // The card has both; the invoice prints only the plusgiro.
    expect(classifyPayeeChange({ invoice: { payee_plusgiro: '1234566' }, card: { ...CARD_BG, plusgiro: '123456-6' } }).kind).toBe('same')
  })

  it('is changed when the card has accounts and the invoice states another, also across types', () => {
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '9020-0001' }, card: CARD_BG })).toEqual({
      kind: 'changed',
      statedKey: 'bankgiro:90200001',
      cardKey: 'bankgiro:50501055',
    })
    // The backfill would have made this bankgiro the card's payment account silently.
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '9020-0001' }, card: { plusgiro: '1234566' } }).kind).toBe('changed')
    // A different bankgiro alerts whatever IBAN the footer prints beside it.
    expect(
      classifyPayeeChange({ invoice: { payee_bankgiro: '9020-0001', payee_iban: 'SE4550000000058398257466' }, card: CARD_BG }).kind,
    ).toBe('changed')
  })

  it('compares the account a payment would use: an IBAN only where the card pays no domestic account (crm#1220)', () => {
    const IBAN = 'SE4550000000058398257466'
    const OTHER_IBAN = 'SE3550000000054910000003'
    // The card's bankgiro on the invoice, an IBAN from its footer beside it.
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '5050-1055', payee_iban: IBAN }, card: CARD_BG })).toEqual({
      kind: 'same',
      statedKey: 'bankgiro:50501055',
      cardKey: 'bankgiro:50501055',
    })
    // Only the IBAN was read (as an invoice registered before accounted#15
    // through the MCP approval stored it): a payment still uses the card's bankgiro.
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: CARD_BG })).toEqual({
      kind: 'same',
      statedKey: `iban:${IBAN}`,
      cardKey: 'bankgiro:50501055',
    })
    expect(classifyPayeeChange({ invoice: { payee_iban: OTHER_IBAN }, card: { ...CARD_BG, iban: IBAN } }).kind).toBe('same')
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: { clearing_number: '3300', account_number: '7001011234' } }).kind).toBe('same')
    // A card that pays an IBAN only: the IBAN is the account, and another one alerts.
    expect(classifyPayeeChange({ invoice: { payee_iban: OTHER_IBAN }, card: { iban: IBAN } })).toEqual({
      kind: 'changed',
      statedKey: `iban:${OTHER_IBAN}`,
      cardKey: `iban:${IBAN}`,
    })
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: { iban: IBAN } }).kind).toBe('same')
    // A domestic account a card with only an IBAN lacks would become the one paid.
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '5050-1055', payee_iban: IBAN }, card: { iban: IBAN } }).kind).toBe('changed')
    // An empty card: nothing to differ from, whatever is stated.
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: {} }).kind).toBe('new_supplier_account')
    // first_payment asks about the account a payment uses, the card's.
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: CARD_BG, paidPayeeKeys: ['bankgiro:50501055'] }).kind).toBe('same')
    expect(classifyPayeeChange({ invoice: { payee_iban: IBAN }, card: CARD_BG, paidPayeeKeys: [] }).kind).toBe('first_payment')
  })

  it('is new_supplier_account when the card has no account at all', () => {
    expect(classifyPayeeChange({ invoice: { payee_bankgiro: '9020-0001' }, card: {} })).toEqual({
      kind: 'new_supplier_account',
      statedKey: 'bankgiro:90200001',
      cardKey: null,
    })
  })

  it('is first_payment for a card account nobody paid, only when the caller read the paid accounts', () => {
    const invoice = { payee_bankgiro: '5050-1055' }
    expect(classifyPayeeChange({ invoice, card: CARD_BG, paidPayeeKeys: [] }).kind).toBe('first_payment')
    expect(classifyPayeeChange({ invoice, card: CARD_BG, paidPayeeKeys: ['bankgiro:50501055'] }).kind).toBe('same')
    expect(classifyPayeeChange({ invoice, card: CARD_BG }).kind).toBe('same')
  })
})

describe('payeeAlertFor and payeeHoldFor', () => {
  it('alerts a changed account always, a new one only for a supplier paid before, never the rest', () => {
    expect(payeeAlertFor('changed', false)).toBe('changed')
    expect(payeeAlertFor('new_supplier_account', true)).toBe('new_supplier_account')
    expect(payeeAlertFor('new_supplier_account', false)).toBeNull()
    expect(payeeAlertFor('first_payment', true)).toBeNull()
    expect(payeeAlertFor('same', true)).toBeNull()
  })

  it('holds until confirmed; a rejection holds for good', () => {
    expect(payeeHoldFor('changed', null)).toBe('payee_unconfirmed')
    expect(payeeHoldFor('new_supplier_account', null)).toBe('payee_unconfirmed')
    expect(payeeHoldFor('changed', 'rejected')).toBe('payee_rejected')
    expect(payeeHoldFor('changed', 'confirmed')).toBeNull()
    expect(payeeHoldFor(null, 'rejected')).toBeNull()
  })
})

describe('labels and card columns', () => {
  it('labels a key as people read it and finds the giro for a lookup', () => {
    expect(payeeKeyLabel('bankgiro:50501055')).toBe('BG 5050-1055')
    expect(payeeKeyLabel('plusgiro:1234566')).toBe('PG 123456-6')
    expect(payeeKeyLabel('bank_account:8327:123456789')).toBe('8327 123456789')
    expect(payeeKeyLabel('iban:SE4550000000058398257466')).toBe('IBAN SE45 5000 0000 0583 9825 7466')
    expect(payeeKeyGiro('bankgiro:50501055')).toEqual({ giro: '50501055', type: 'bankgiro' })
    expect(payeeKeyGiro('bank_account:8327:123456789')).toBeNull()
  })

  it('writes the account so a payment reads it first, keeping lower accounts', () => {
    expect(cardColumnsForKey('bankgiro:90200001')).toEqual({ bankgiro: '9020-0001' })
    expect(cardColumnsForKey('plusgiro:1234566')).toEqual({ bankgiro: null, plusgiro: '123456-6' })
    expect(cardColumnsForKey('bank_account:8327:123456789')).toEqual({ bankgiro: null, plusgiro: null, clearing_number: '8327', account_number: '123456789' })
    expect(cardColumnsForKey('iban:SE4550000000058398257466')).toEqual({ iban: 'SE4550000000058398257466' })
    expect(cardColumnsForKey('nonsense')).toBeNull()
    // What it writes resolves back to the same key on the card.
    for (const key of ['bankgiro:90200001', 'plusgiro:1234566', 'bank_account:8327:123456789']) {
      expect(cardPayeeKeys({ ...CARD_BG, plusgiro: '1111111', ...cardColumnsForKey(key) })[0]).toBe(key)
    }
  })
})
