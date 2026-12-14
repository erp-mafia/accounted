import { describe, it, expect } from 'vitest'
import {
  CARD_LEDGER_ORDER,
  cardLedgerOfListedAccount,
  cardLedgersOf,
  cardRowOfAccount,
  isCardCashAccount,
  isCardLedgerAccount,
  suggestCardLedger,
} from '../card-ledger'

describe('isCardLedgerAccount', () => {
  it.each(['2480', '2485', '2489', '2890', '2894', '2896', '2899'])('accepts %s', (account) => {
    expect(isCardLedgerAccount(account)).toBe(true)
  })

  it.each(['2893', '2891', '2892', '2895', '2897', '2898', '2440', '1930', '2490', '28900', '', null, undefined])(
    'refuses %s',
    (account) => {
      expect(isCardLedgerAccount(account as string)).toBe(false)
    },
  )
})

describe('isCardCashAccount / cardLedgersOf', () => {
  it('reads a row without kind as a bank row', () => {
    expect(isCardCashAccount({})).toBe(false)
    expect(isCardCashAccount({ kind: 'bank' })).toBe(false)
    expect(isCardCashAccount({ kind: 'card' })).toBe(true)
    expect(isCardCashAccount(null)).toBe(false)
  })

  it('lists the card ledgers only', () => {
    expect(cardLedgersOf([
      { kind: 'bank', ledger_account: '1930' },
      { kind: 'card', ledger_account: '2890' },
      { ledger_account: '1686' },
      { kind: 'card', ledger_account: '2899' },
    ])).toEqual(['2890', '2899'])
  })
})

describe('suggestCardLedger', () => {
  it('suggests 2890 when nothing uses it', () => {
    expect(suggestCardLedger({ taken: ['1930'], usage: {} })).toEqual({ ledger: '2890', skipped: null })
  })

  it('suggests 2899 and reports 2890 when other verifikat use 2890', () => {
    expect(suggestCardLedger({ taken: ['1930'], usage: { '2890': { lines: 12, balance: -8450 } } })).toEqual({
      ledger: '2899',
      skipped: { ledger: '2890', lines: 12, balance: -8450 },
    })
  })

  it('skips a ledger another card holds without reporting it', () => {
    expect(suggestCardLedger({ taken: ['2890'], usage: {} })).toEqual({ ledger: '2899', skipped: null })
  })

  it('reports only a used ledger ahead of the suggestion', () => {
    // 2890 free and unused: suggested; 2899 used further down is not news.
    expect(suggestCardLedger({ taken: [], usage: { '2899': { lines: 3 } } })).toEqual({ ledger: '2890', skipped: null })
  })

  it('walks 2894, 2896 and kontokredit after 2899', () => {
    const usage = { '2890': { lines: 1 }, '2899': { lines: 2 }, '2894': { lines: 1 } }
    expect(suggestCardLedger({ taken: ['2896'], usage }).ledger).toBe('2480')
  })

  it('suggests the first free ledger, flagged, when every free one is in use', () => {
    const usage = Object.fromEntries(CARD_LEDGER_ORDER.map((ledger) => [ledger, { lines: 1 }]))
    expect(suggestCardLedger({ taken: ['2890'], usage })).toEqual({
      ledger: '2899',
      skipped: { ledger: '2899', lines: 1 },
    })
  })

  it('answers null when every card ledger is taken', () => {
    expect(suggestCardLedger({ taken: CARD_LEDGER_ORDER, usage: {} })).toEqual({ ledger: null, skipped: null })
  })

  it('never suggests 2893', () => {
    expect(CARD_LEDGER_ORDER).not.toContain('2893')
    expect(CARD_LEDGER_ORDER.every(isCardLedgerAccount)).toBe(true)
  })
})

describe('cardRowOfAccount', () => {
  const row = (id: string, ledger_account: string, created_at: string) => ({ id, ledger_account, created_at })

  it('is the card among the rows, never a bank row with the same IBAN', () => {
    expect(cardRowOfAccount([row('bank', '1930', '2025-01-01T00:00:00Z'), row('card', '2899', '2026-01-01T00:00:00Z')])?.id).toBe('card')
    expect(cardRowOfAccount([row('bank', '1930', '2025-01-01T00:00:00Z')])).toBeNull()
    expect(cardRowOfAccount([])).toBeNull()
  })

  it('takes the older of two cards, then the lower id, whatever order they come in', () => {
    const older = row('b-older', '2890', '2026-01-01T00:00:00Z')
    const newer = row('a-newer', '2899', '2026-06-01T00:00:00Z')
    expect(cardRowOfAccount([newer, older])?.id).toBe('b-older')
    expect(cardRowOfAccount([older, newer])?.id).toBe('b-older')
    const twin = row('a-twin', '2896', '2026-01-01T00:00:00Z')
    expect(cardRowOfAccount([older, twin])?.id).toBe('a-twin')
    expect(cardRowOfAccount([twin, older])?.id).toBe('a-twin')
  })
})

describe('cardLedgerOfListedAccount', () => {
  const IBAN = 'SE4550000000058398257466'
  const account = { uid: 'acc-1', iban: 'SE45 5000 0000 0583 9825 7466', currency: 'SEK' }

  it('reads a bound account by the row the connection binds it to, whatever card carries its IBAN', () => {
    const card = { id: 'card', ledger_account: '2899', iban: IBAN, currency: 'SEK', bank_connection_id: null, external_uid: null, created_at: '2026-01-01T00:00:00Z' }
    const boundBank = { id: 'bank', ledger_account: '1935', iban: IBAN, currency: 'SEK', bank_connection_id: 'conn-1', external_uid: 'acc-1', created_at: '2026-02-01T00:00:00Z' }
    expect(cardLedgerOfListedAccount(account, 'conn-1', [card, boundBank])).toBeNull()
    const boundCard = { ...boundBank, id: 'bound-card', ledger_account: '2890' }
    expect(cardLedgerOfListedAccount(account, 'conn-1', [card, boundCard])).toBe('2890')
  })

  it('reads an account the connection binds no row to by the card that carries its IBAN and currency', () => {
    const released = { id: 'card', ledger_account: '2899', iban: IBAN, currency: 'SEK', bank_connection_id: null, external_uid: null, created_at: '2026-01-01T00:00:00Z' }
    const leftBank = { id: 'bank', ledger_account: '1930', iban: IBAN, currency: 'SEK', bank_connection_id: null, external_uid: null, created_at: '2025-01-01T00:00:00Z' }
    // A session reused from another company lists the account with no ledger.
    expect(cardLedgerOfListedAccount(account, 'conn-new', [leftBank, released])).toBe('2899')
    // Another currency pocket of the same IBAN is another account.
    expect(cardLedgerOfListedAccount({ ...account, currency: 'EUR' }, 'conn-new', [released])).toBeNull()
    expect(cardLedgerOfListedAccount({ uid: 'acc-1', iban: null, currency: 'SEK' }, 'conn-new', [released])).toBeNull()
    expect(cardLedgerOfListedAccount(account, 'conn-new', [leftBank])).toBeNull()
  })
})
