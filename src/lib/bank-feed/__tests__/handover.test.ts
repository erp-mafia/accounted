import { describe, expect, it } from 'vitest'
import { enableBankingRowsTakenOver, openPaymentsRowsTakenOver, takenOverBy } from '../handover'

const NAMED = '9f6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
const SAME = '8e6c1a2b-9c0d-4e8f-8a1b-2c3d4e5f6a7b'
const IBAN_A = 'SE8050000000052131234567'
const IBAN_B = 'SE4550000000058398257466'

const eb = (id: string, accounts: Array<{ iban?: string | null; currency?: string; enabled: boolean }>) => ({
  id,
  aggregator: 'enable_banking',
  accounts_data: accounts.map((a, i) => ({ uid: `${id}-${i}`, currency: a.currency ?? 'SEK', iban: a.iban ?? null, enabled: a.enabled })),
})

describe('enableBankingRowsTakenOver', () => {
  it('takes over the row a switch named, whatever it reads', () => {
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: NAMED, live: [eb(NAMED, [{ iban: IBAN_B, enabled: true }])] })).toEqual([NAMED])
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: NAMED, live: [eb(NAMED, [{ iban: null, enabled: true }])] })).toEqual([NAMED])
  })

  it('takes over an Enable Banking row whose every account it reads is now read, the IBAN spaced or cased either way and the currency SEK when unnamed', () => {
    const live = [eb(SAME, [{ iban: 'se80 5000 0000 0521 3123 4567', currency: '', enabled: true }, { iban: IBAN_B, enabled: false }])]
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: null, live })).toEqual([SAME])
  })

  it('keeps a row still reading an account the new connection does not, or one without an IBAN, or in another currency', () => {
    const reads = [{ iban: IBAN_A, currency: 'SEK' }]
    expect(enableBankingRowsTakenOver({ reads, replaced: null, live: [eb(SAME, [{ iban: IBAN_A, enabled: true }, { iban: IBAN_B, enabled: true }])] })).toEqual([])
    expect(enableBankingRowsTakenOver({ reads, replaced: null, live: [eb(SAME, [{ iban: IBAN_A, enabled: true }, { iban: null, enabled: true }])] })).toEqual([])
    expect(enableBankingRowsTakenOver({ reads, replaced: null, live: [eb(SAME, [{ iban: IBAN_A, currency: 'EUR', enabled: true }])] })).toEqual([])
  })

  it('keeps a row that reads nothing, never takes over an Open Payments row, and takes nothing when the new connection reads no IBAN', () => {
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: null, live: [eb(SAME, [{ iban: IBAN_A, enabled: false }])] })).toEqual([])
    const openPayments = { ...eb(SAME, [{ iban: IBAN_A, enabled: true }]), aggregator: 'open_payments' }
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: SAME, live: [openPayments] })).toEqual([])
    expect(enableBankingRowsTakenOver({ reads: [{ iban: null, currency: 'SEK' }], replaced: null, live: [eb(SAME, [{ iban: null, enabled: true }])] })).toEqual([])
  })

  it('names the switch\'s row only when it is still live, and each row once', () => {
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: NAMED, live: [] })).toEqual([])
    expect(enableBankingRowsTakenOver({ reads: [{ iban: IBAN_A, currency: 'SEK' }], replaced: NAMED, live: [eb(NAMED, [{ iban: IBAN_A, enabled: true }])] })).toEqual([NAMED])
  })
})

describe('openPaymentsRowsTakenOver', () => {
  const op = (id: string, accounts: Parameters<typeof eb>[1], status = 'active') => ({ ...eb(id, accounts), aggregator: 'open_payments', status })
  const reads = [{ iban: IBAN_A, currency: 'SEK' }]

  it('takes over an older row whose every account is now read, whatever state its feed is in', () => {
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A.toLowerCase().replace(/(.{4})/g, '$1 '), currency: '', enabled: true }, { iban: IBAN_B, enabled: false }])] })).toEqual([SAME])
    expect(openPaymentsRowsTakenOver({ reads: [...reads, { iban: IBAN_B, currency: 'SEK' }], live: [op(SAME, [{ iban: IBAN_A, enabled: true }], 'error'), op(NAMED, [{ iban: IBAN_B, enabled: true }], 'expired')] })).toEqual([SAME, NAMED])
  })

  it('keeps a row still reading an account the connection does not, or one without an IBAN, or in another currency, and one that reads nothing', () => {
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, enabled: true }, { iban: IBAN_B, enabled: true }])] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, enabled: true }, { iban: null, enabled: true }])] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, currency: 'EUR', enabled: true }])] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, enabled: false }])] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads: [{ iban: null, currency: 'SEK' }], live: [op(SAME, [{ iban: null, enabled: true }])] })).toEqual([])
  })

  it('never takes over a newer attempt at its account step, or an Enable Banking row', () => {
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, enabled: true }], 'pending_selection')] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads, live: [op(SAME, [{ iban: IBAN_A, enabled: true }], 'a state added later')] })).toEqual([])
    expect(openPaymentsRowsTakenOver({ reads, live: [{ ...eb(SAME, [{ iban: IBAN_A, enabled: true }]), status: 'active' }] })).toEqual([])
  })
})

// A reconnect under another name of the bank left the older connection
// live: its account is bound to the newer one, so its read stops there, and
// saving its choice again would move the account back (./feed.ts).
describe('takenOverBy', () => {
  const op = (id: string, accounts: Parameters<typeof eb>[1], status = 'active') => ({ ...eb(id, accounts), aggregator: 'open_payments', status })
  const left = op(SAME, [{ iban: IBAN_A, enabled: true }], 'error')
  const cash = (connection: string | null, iban: string | null, enabled = true, currency = 'SEK') => ({ bank_connection_id: connection, iban, currency, enabled })

  it('names the connection every account of this one is bound to and read by', () => {
    const newer = op(NAMED, [{ iban: IBAN_B, enabled: true }, { iban: IBAN_A, enabled: true }])
    expect(takenOverBy({ row: left, live: [newer], bound: [cash(NAMED, 'se80 5000 0000 0521 3123 4567'), cash(NAMED, IBAN_B)] })).toBe(NAMED)
  })

  it('names none when an account is bound nowhere or elsewhere, or bound but switched off there', () => {
    const newer = op(NAMED, [{ iban: IBAN_A, enabled: true }])
    expect(takenOverBy({ row: left, live: [newer], bound: [] })).toBeNull()
    expect(takenOverBy({ row: left, live: [newer], bound: [cash('third', IBAN_A)] })).toBeNull()
    expect(takenOverBy({ row: left, live: [newer], bound: [cash(NAMED, IBAN_A, false)] })).toBeNull()
    expect(takenOverBy({ row: left, live: [newer], bound: [cash(NAMED, IBAN_A, true, 'EUR')] })).toBeNull()
  })

  it('names none when this one reads another account too, one without an IBAN, or one not marked either way', () => {
    const newer = op(NAMED, [{ iban: IBAN_A, enabled: true }])
    expect(takenOverBy({ row: op(SAME, [{ iban: IBAN_A, enabled: true }, { iban: IBAN_B, enabled: true }]), live: [newer], bound: [cash(NAMED, IBAN_A)] })).toBeNull()
    expect(takenOverBy({ row: op(SAME, [{ iban: null, enabled: true }]), live: [op(NAMED, [{ iban: null, enabled: true }])], bound: [cash(NAMED, null)] })).toBeNull()
    // The feed reads an account without the mark as switched on: it is one of this one's.
    const unmarked = { ...op(SAME, [{ iban: IBAN_A, enabled: true }]), accounts_data: [{ uid: 'a', currency: 'SEK', iban: IBAN_A, enabled: true }, { uid: 'b', currency: 'SEK', iban: IBAN_B }] }
    expect(takenOverBy({ row: unmarked, live: [newer], bound: [cash(NAMED, IBAN_A), cash(SAME, IBAN_B)] })).toBeNull()
  })

  it('names none that does not read the account itself, or is not active: in error, expired, at its account step, Enable Banking', () => {
    const bound = [cash(NAMED, IBAN_A)]
    expect(takenOverBy({ row: left, live: [op(NAMED, [{ iban: IBAN_A, enabled: false }])], bound })).toBeNull()
    expect(takenOverBy({ row: left, live: [op(NAMED, [{ iban: IBAN_A, enabled: true }], 'error')], bound })).toBeNull()
    expect(takenOverBy({ row: left, live: [op(NAMED, [{ iban: IBAN_A, enabled: true }], 'expired')], bound })).toBeNull()
    expect(takenOverBy({ row: left, live: [op(NAMED, [{ iban: IBAN_A, enabled: true }], 'pending_selection')], bound })).toBeNull()
    expect(takenOverBy({ row: left, live: [{ ...eb(NAMED, [{ iban: IBAN_A, enabled: true }]), status: 'active' }], bound })).toBeNull()
  })

  it('never names this one, and of two connections reading one account only the one it is bound to keeps it', () => {
    const one = op(SAME, [{ iban: IBAN_A, enabled: true }])
    const other = op(NAMED, [{ iban: IBAN_A, enabled: true }])
    const bound = [cash(NAMED, IBAN_A)]
    expect(takenOverBy({ row: one, live: [one], bound: [cash(SAME, IBAN_A)] })).toBeNull()
    expect(takenOverBy({ row: one, live: [other], bound })).toBe(NAMED)
    expect(takenOverBy({ row: other, live: [one], bound })).toBeNull()
  })
})
