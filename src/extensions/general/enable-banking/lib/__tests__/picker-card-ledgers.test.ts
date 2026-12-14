import { describe, expect, it } from 'vitest'
import { withCardLedgers } from '../picker-card-ledgers'

const IBAN = 'SE4550000000058398257466'
const card = { id: 'card', ledger_account: '2899', iban: IBAN, currency: 'SEK', bank_connection_id: null, external_uid: null, created_at: '2026-01-01T00:00:00Z' }

describe('withCardLedgers', () => {
  it('puts an account that already is a company card on the card\'s ledger, over the currency default a reused session left it on', () => {
    const accounts = [
      { uid: 'acc-card', currency: 'SEK', iban: 'SE45 5000 0000 0583 9825 7466' },
      { uid: 'acc-bank', currency: 'SEK', iban: 'SE0000000000000000000091' },
    ]
    expect(withCardLedgers({ 'acc-card': '1930', 'acc-bank': '' }, accounts, 'conn-new', [card])).toEqual({ 'acc-card': '2899', 'acc-bank': '' })
  })

  it('leaves every other pick alone, and answers the same object when nothing changes', () => {
    const accounts = [{ uid: 'acc-bank', currency: 'SEK', iban: 'SE0000000000000000000091', ledger_account: '1935' }]
    const picks = { 'acc-bank': '1931' }
    expect(withCardLedgers(picks, accounts, 'conn-1', [card])).toBe(picks)
    const onCard = { 'acc-card': '2899' }
    expect(withCardLedgers(onCard, [{ uid: 'acc-card', currency: 'SEK', iban: IBAN }], 'conn-1', [card])).toBe(onCard)
  })

  it('reads a bound account by its own row, so a card left with the same IBAN does not move a bank account', () => {
    const bound = { id: 'bank', ledger_account: '1935', iban: IBAN, currency: 'SEK', bank_connection_id: 'conn-1', external_uid: 'acc-1', created_at: '2026-02-01T00:00:00Z' }
    const picks = { 'acc-1': '1935' }
    expect(withCardLedgers(picks, [{ uid: 'acc-1', currency: 'SEK', iban: IBAN }], 'conn-1', [card, bound])).toBe(picks)
  })

  it('skips a card account that only mirrors the main account, which is never a choice', () => {
    const mirror = { uid: 'mq', name: 'SVEA_MQ_Debit_B2B', currency: 'SEK' }
    const boundCard = { ...card, bank_connection_id: 'conn-1', external_uid: 'mq' }
    const picks = {}
    expect(withCardLedgers(picks, [mirror], 'conn-1', [boundCard])).toBe(picks)
    // The same row bound to an account that is not a mirror is a card.
    expect(withCardLedgers(picks, [{ uid: 'mq', name: 'Kreditkort', currency: 'SEK' }], 'conn-1', [boundCard])).toEqual({ mq: '2899' })
  })
})
