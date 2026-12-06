import { describe, it, expect } from 'vitest'
import { bookingTargetOf } from '../booking-target'

describe('bookingTargetOf', () => {
  it('carries the FX trio, the cash account, the provider identity and the bank balance', () => {
    const target = bookingTargetOf({
      id: 'tx-1', date: '2026-11-20', amount: -249, currency: 'SEK', amount_sek: null, exchange_rate: null,
      cash_account_id: 'ca-bank', external_id: 'op_row_77', import_source: 'open_payments',
      bank_connection_id: 'bc-1', provider_transaction_id: 'ref-1', bank_file_import_id: null, balance_after: 10_000,
    })
    expect(target).toEqual({
      id: 'tx-1', date: '2026-11-20', amount: -249, currency: 'SEK', amount_sek: null, exchange_rate: null,
      cash_account_id: 'ca-bank', external_id: 'op_row_77', import_source: 'open_payments',
      bank_connection_id: 'bc-1', provider_transaction_id: 'ref-1', bank_file_import_id: null, balance_after: 10_000,
    })
  })

  it('reads a column the read left out as null, never as a value', () => {
    const target = bookingTargetOf({ id: 'tx-1', date: '2026-11-20', amount: -249, currency: null })
    expect(target.balance_after).toBeNull()
    expect(target.external_id).toBeNull()
    expect(target.cash_account_id).toBeNull()
    expect(target.currency).toBeNull()
  })

  it('takes no settlement account: the guard looks it up from the cash account', () => {
    const row = { id: 'tx-1', date: '2026-11-20', amount: -249, currency: 'SEK', settlement_account: '1930' }
    expect(bookingTargetOf(row)).not.toHaveProperty('settlement_account')
  })
})
