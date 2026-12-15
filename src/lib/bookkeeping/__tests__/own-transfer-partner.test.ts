/**
 * ownTransferPartner: which two open bank rows are one transfer between the
 * company's own accounts (../own-account-detector.ts).
 */
import { describe, expect, it } from 'vitest'
import type { TransferAccount } from '@/lib/cash-accounts/service'
import { ownTransferPartner, type OwnTransferLeg } from '../own-account-detector'

const account = (ledger: string, over: Partial<TransferAccount> = {}): TransferAccount => ({
  ledger, name: null, iban: null, physicalKey: null, ...over,
})
const ACCOUNTS: ReadonlyMap<string, TransferAccount> = new Map([
  ['main', account('1930', { iban: 'IBAN-MAIN', physicalKey: 'IBAN-MAIN|SEK' })],
  ['savings', account('1940', { iban: 'IBAN-SAVINGS', physicalKey: 'IBAN-SAVINGS|SEK' })],
  ['buffer', account('1950')],
])

const leg = (id: string, amount: number, cash_account_id: string | null, over: Partial<OwnTransferLeg> = {}): OwnTransferLeg => ({
  id, amount, cash_account_id, date: '2026-12-03', currency: 'SEK', ...over,
})
const out = leg('out', -5000, 'main')
const into = leg('in', 5000, 'savings')

/** The partner found from each side: the rule answers the same pair both ways. */
function pair(rows: OwnTransferLeg[], one = rows[0], other = rows[1]): [string | null, string | null] {
  return [ownTransferPartner(one, rows, ACCOUNTS)?.id ?? null, ownTransferPartner(other, rows, ACCOUNTS)?.id ?? null]
}

describe('ownTransferPartner', () => {
  it('pairs the opposite amounts on two own accounts, from either side', () => {
    expect(pair([out, into])).toEqual(['in', 'out'])
  })

  it('pairs rows dated a day apart, and none further apart', () => {
    expect(pair([out, { ...into, date: '2026-12-04' }])).toEqual(['in', 'out'])
    expect(pair([out, { ...into, date: '2026-12-02' }])).toEqual(['in', 'out'])
    expect(pair([{ ...out, date: '2026-11-30' }, { ...into, date: '2026-12-01' }])).toEqual(['in', 'out'])
    expect(pair([out, { ...into, date: '2026-12-05' }])).toEqual([null, null])
  })

  it('pairs no rows on each their side of New Year: one date would leave one account wrong on 31 December', () => {
    expect(pair([{ ...out, date: '2026-12-31' }, { ...into, date: '2027-01-01' }])).toEqual([null, null])
    expect(pair([{ ...out, date: '2027-01-01' }, { ...into, date: '2026-12-31' }])).toEqual([null, null])
    expect(pair([{ ...out, date: '2026-12-31' }, { ...into, date: '2026-12-31' }])).toEqual(['in', 'out'])
  })

  it('reads the amount to the öre, as a number or as text', () => {
    expect(pair([leg('out', -0.3, 'main'), leg('in', 0.1 + 0.2, 'savings')])).toEqual(['in', 'out'])
    expect(pair([out, { ...into, amount: '5000.00' as unknown as number }])).toEqual(['in', 'out'])
    expect(pair([out, { ...into, amount: 5000.01 }])).toEqual([null, null])
    expect(pair([out, { ...into, amount: -5000 }])).toEqual([null, null])
    expect(pair([leg('out', 0, 'main'), leg('in', 0, 'savings')])).toEqual([null, null])
  })

  it('pairs nothing when either row has a second candidate', () => {
    // Two rows in: which one the money went to is not known.
    expect(pair([out, into, leg('in-2', 5000, 'buffer')])).toEqual([null, null])
    // Two rows out, one in, and the rival a day further from the asked row than from its partner.
    const rows = [out, { ...into, date: '2026-12-04' }, leg('out-2', -5000, 'main', { date: '2026-12-05' })]
    expect(pair(rows)).toEqual([null, null])
  })

  it('lets a row on an account outside the rule rival the pair, and never be half of one', () => {
    // A card or a clearing account is no transfer account; neither is a row on no known account.
    for (const elsewhere of ['card', null]) {
      expect(pair([out, into, leg('bill', 5000, elsewhere)])).toEqual([null, null])
      expect(pair([out, leg('bill', 5000, elsewhere)])).toEqual([null, null])
    }
  })

  it('never pairs two rows of one bank account: the same row, or a reconnect’s twin', () => {
    expect(pair([out, { ...into, cash_account_id: 'main' }])).toEqual([null, null])
    const twins = new Map([...ACCOUNTS, ['twin', account('1931', { iban: 'IBAN-MAIN', physicalKey: 'IBAN-MAIN|SEK' })]])
    const onTwin = { ...into, cash_account_id: 'twin' }
    expect(ownTransferPartner(out, [out, onTwin], twins)).toBeNull()
  })

  it('never pairs a row whose counterparty IBAN is someone else’s', () => {
    expect(pair([{ ...out, counterparty_iban: 'IBAN-SUPPLIER' }, into])).toEqual([null, null])
    expect(pair([out, { ...into, counterparty_iban: 'IBAN-CUSTOMER' }])).toEqual([null, null])
    // The other own account's, as some banks write it: the pair stands.
    expect(pair([{ ...out, counterparty_iban: 'iban-savings' }, into])).toEqual(['in', 'out'])
  })

  it('never pairs another currency, and one is no rival', () => {
    expect(pair([out, { ...into, currency: 'EUR' }])).toEqual([null, null])
    expect(pair([{ ...out, currency: 'EUR' }, { ...into, currency: 'EUR' }])).toEqual([null, null])
    expect(pair([out, into, leg('eur', 5000, 'buffer', { currency: 'EUR' })])).toEqual(['in', 'out'])
  })

  it('pairs nothing for a row that is not open itself', () => {
    expect(ownTransferPartner(out, [into], ACCOUNTS)).toBeNull()
    // Nor takes another open row for its own answer back.
    expect(ownTransferPartner(out, [into, leg('out-2', -5000, 'main')], ACCOUNTS)).toBeNull()
  })
})
