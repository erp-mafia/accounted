import { describe, expect, it } from 'vitest'
import {
  cardLedgerChoices,
  connectionAccountsOf,
  hasAccountSwitches,
  ledgerChoices,
  ledgersHeldByOtherRows,
  ledgersHeldElsewhere,
  mustStayOn,
  type CashAccountRowLike,
} from '../ledger-rows'

function row(id: string, overrides: Partial<CashAccountRowLike> = {}): CashAccountRowLike {
  return {
    id,
    bank_connection_id: 'conn-1',
    external_uid: `uid-${id}`,
    enabled: true,
    name: `Konto ${id}`,
    iban: `SE45 5000 0000 0583 9825 ${id}`,
    currency: 'SEK',
    ledger_account: '1930',
    bank_connection: { status: 'active' },
    ...overrides,
  }
}

const chart = [
  { account_number: '1910', account_name: 'Kassa' },
  { account_number: '1930', account_name: 'Företagskonto' },
  { account_number: '1931', account_name: 'Bankkonto SEK' },
  { account_number: '2440', account_name: 'Leverantörsskulder' },
]
const name = (ledger: string) => `Namn ${ledger}`

describe('connectionAccountsOf', () => {
  it('lists this connection\'s accounts, switched off ones too, in ledger order, with the IBAN tail', () => {
    const rows = [
      row('4308', { ledger_account: '1931' }),
      row('1030', { ledger_account: '1930', is_primary: true, invoice_payee: true }),
      row('9999', { ledger_account: '1940', enabled: false, balance_updated_at: '2026-11-20T10:00:00Z' }),
      row('8888', { bank_connection_id: 'conn-2' }),
      row('7777', { bank_connection_id: null, external_uid: null }),
    ]

    expect(connectionAccountsOf('conn-1', rows)).toEqual([
      { cashAccountId: '1030', uid: 'uid-1030', name: 'Konto 1030', ibanLast4: '1030', currency: 'SEK', ledger: '1930', enabled: true, primary: true, onInvoices: true, balanceUpdatedAt: null },
      { cashAccountId: '4308', uid: 'uid-4308', name: 'Konto 4308', ibanLast4: '4308', currency: 'SEK', ledger: '1931', enabled: true, primary: false, onInvoices: false, balanceUpdatedAt: null },
      { cashAccountId: '9999', uid: 'uid-9999', name: 'Konto 9999', ibanLast4: '9999', currency: 'SEK', ledger: '1940', enabled: false, primary: false, onInvoices: false, balanceUpdatedAt: '2026-11-20T10:00:00Z' },
    ])
  })
})

describe('the switch on an account', () => {
  const accounts = (...rows: CashAccountRowLike[]) => connectionAccountsOf('conn-1', rows)

  it('is there when the connection has several accounts, or one that is off', () => {
    expect(hasAccountSwitches(accounts(row('1')))).toBe(false)
    expect(hasAccountSwitches(accounts(row('1'), row('2', { ledger_account: '1931' })))).toBe(true)
    expect(hasAccountSwitches(accounts(row('1', { enabled: false })))).toBe(true)
  })

  it('is locked for the primary account and for the last one that is on, never for one that is off', () => {
    const three = accounts(row('1', { is_primary: true }), row('2', { ledger_account: '1931' }), row('3', { ledger_account: '1932', enabled: false }))
    expect(three.map((account) => mustStayOn(account, three))).toEqual([true, false, false])
    const oneOn = accounts(row('1'), row('2', { ledger_account: '1931', enabled: false }))
    expect(oneOn.map((account) => mustStayOn(account, oneOn))).toEqual([true, false])
  })
})

describe('ledgerChoices', () => {
  it('offers the chart\'s bank accounts, never another class', () => {
    expect(ledgerChoices('1931', chart, new Set(), name).map((c) => [c.account_number, c.account_name])).toEqual([
      ['1910', 'Kassa'],
      ['1930', 'Företagskonto'],
      ['1931', 'Bankkonto SEK'],
    ])
  })

  it('leaves out an account another connection syncs onto, but always keeps the current one, named when the chart lacks it', () => {
    const choices = ledgerChoices('1937', chart, new Set(['1930', '1937']), name).map((c) => [c.account_number, c.account_name])
    expect(choices).toEqual([['1910', 'Kassa'], ['1931', 'Bankkonto SEK'], ['1937', 'Namn 1937']])
  })

  it('leaves a card\'s own liability account to the card choices', () => {
    expect(ledgerChoices('2899', chart, new Set(), name).map((c) => c.account_number)).toEqual(['1910', '1930', '1931'])
  })
})

describe('cardLedgerChoices', () => {
  const withCards = [...chart, { account_number: '2890', account_name: 'Övriga kortfristiga skulder' }]

  it('offers the card liability accounts the add-card dialog offers, named by the chart or the fallback', () => {
    expect(cardLedgerChoices('1935', withCards, new Set(), name).map((c) => [c.account_number, c.account_name])).toEqual([
      ['2890', 'Övriga kortfristiga skulder'],
      ['2899', 'Namn 2899'],
      ['2894', 'Namn 2894'],
      ['2896', 'Namn 2896'],
      ['2480', 'Namn 2480'],
    ])
  })

  it('leaves out one another row holds and keeps the card\'s own, also one not offered', () => {
    expect(cardLedgerChoices('2485', withCards, new Set(['2890', '2485']), name).map((c) => c.account_number))
      .toEqual(['2485', '2899', '2894', '2896', '2480'])
  })

  it('offers the first free card ledger when other rows hold every offered one', () => {
    const offered = new Set(['2890', '2899', '2894', '2896', '2480'])
    expect(cardLedgerChoices('1935', withCards, offered, name).map((c) => c.account_number)).toEqual(['2481'])
    expect(cardLedgerChoices('2899', withCards, new Set(['2890', '2894', '2896', '2480', '2481']), name).map((c) => c.account_number))
      .toEqual(['2899', '2482'])
    expect(cardLedgerChoices('1935', withCards, new Set([...offered, ...Array.from({ length: 10 }, (_, n) => `248${n}`)]), name)).toEqual([])
  })
})

describe('ledgersHeldByOtherRows', () => {
  it('counts every row outside the connection, a card read from statement files included', () => {
    const rows = [
      row('a', { ledger_account: '1930' }),
      row('b', { bank_connection_id: 'conn-2', ledger_account: '1940', enabled: false }),
      row('e', { bank_connection_id: null, external_uid: null, ledger_account: '2890' }),
    ]
    expect([...ledgersHeldByOtherRows('conn-1', rows)].sort()).toEqual(['1940', '2890'])
  })

  it('counts an account of the connection that is switched off', () => {
    expect([...ledgersHeldByOtherRows('conn-1', [row('a'), row('b', { ledger_account: '2890', enabled: false })])]).toEqual(['2890'])
  })
})

describe('ledgersHeldElsewhere', () => {
  it('counts only enabled accounts of other live connections', () => {
    const rows = [
      row('a', { ledger_account: '1930' }),
      row('b', { bank_connection_id: 'conn-2', ledger_account: '1940' }),
      row('c', { bank_connection_id: 'conn-3', ledger_account: '1941', bank_connection: { status: 'revoked' } }),
      row('d', { bank_connection_id: 'conn-2', ledger_account: '1942', enabled: false }),
      row('e', { bank_connection_id: null, external_uid: null, ledger_account: '1920' }),
    ]
    expect([...ledgersHeldElsewhere('conn-1', rows)]).toEqual(['1940'])
  })

  // Moving another account there would delete the switched-off one's row.
  it('counts an account of the connection that is switched off, which does not trade places', () => {
    const rows = [row('a'), row('b', { ledger_account: '1940' }), row('c', { ledger_account: '1950', enabled: false })]
    expect([...ledgersHeldElsewhere('conn-1', rows)]).toEqual(['1950'])
  })
})
