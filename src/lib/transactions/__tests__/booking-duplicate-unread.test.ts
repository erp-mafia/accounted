/**
 * A read of the duplicate guard that fails is not the answer "no duplicate".
 * One read at a time is refused in books where that read decides the answer.
 */
import { describe, expect, it } from 'vitest'
import { createGatewaySupabase, type GatewayRequest } from '@/tests/gateway-supabase'
import { detectBookingDuplicate } from '../booking-duplicate-detection'

type Row = Record<string, unknown>

const COMPANY = '5b0c3c1e-0000-4000-8000-000000000001'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const TARGET = id(1)
const BANK = id(11)
/** The same bank account after a reconnect: the same IBAN and currency. */
const BANK_AGAIN = id(12)
const SIBLING = id(2)
const ENTRY = id(21)

const account = (n: string, ledger: string): Row => ({ id: n, company_id: COMPANY, ledger_account: ledger, iban: 'SE4550000000058398257466', currency: 'SEK' })
const bankRow = (over: Row): Row => ({
  company_id: COMPANY, date: '2026-03-20', amount: -500, currency: 'SEK', amount_sek: null, exchange_rate: null, description: 'Hyra',
  cash_account_id: BANK, journal_entry_id: null, is_booked: true, external_id: null, import_source: 'manual', bank_connection_id: null,
  provider_transaction_id: null, bank_file_import_id: null, balance_after: null, ...over,
})
const entry = (over: Row = {}): Row => ({
  id: ENTRY, company_id: COMPANY, entry_date: '2026-03-20', description: 'Hyra', voucher_series: 'A', voucher_number: 7, status: 'posted',
  source_type: 'manual', source_id: null, bank_booking_context: null, ...over,
})
const credit = (amount = 500): Row => ({ id: id(31), journal_entry_id: ENTRY, account_number: '1930', debit_amount: 0, credit_amount: amount })
const accounts = [account(BANK, '1930'), account(BANK_AGAIN, '1931')]
const target = { id: TARGET, date: '2026-03-20', amount: -500, currency: 'SEK', cash_account_id: BANK }

const detect = (tables: Record<string, Row[]>, refuse?: (request: GatewayRequest) => boolean, options: { rpc?: Record<string, () => unknown> } = {}) =>
  detectBookingDuplicate(createGatewaySupabase({ cash_accounts: accounts, ...tables }, { refuse, ...options }).supabase, COMPANY, target)

/** Books in which one half alone finds the duplicate, and the read it needs for that. */
const cases: Array<{ name: string; tables: Record<string, Row[]>; refuse: (request: GatewayRequest) => boolean; rpc?: Record<string, () => unknown> }> = [
  {
    name: 'the rows of the days around it',
    tables: { transactions: [bankRow({ id: SIBLING, journal_entry_id: ENTRY })] },
    refuse: (r) => r.table === 'transactions' && r.url.includes('date=gte'),
  },
  {
    name: 'the voucher links of a row booked through one',
    tables: { transactions: [bankRow({ id: SIBLING })], transaction_voucher_links: [{ id: id(41), company_id: COMPANY, transaction_id: SIBLING, journal_entry_id: ENTRY }] },
    refuse: (r) => r.table === 'transaction_voucher_links' && r.url.includes('transaction_id=in'),
  },
  {
    name: 'whether two cash accounts are one bank account',
    tables: { transactions: [bankRow({ id: SIBLING, journal_entry_id: ENTRY, cash_account_id: BANK_AGAIN })] },
    refuse: (r) => r.table === 'cash_accounts' && r.url.includes('iban'),
  },
  {
    name: "the row's own account",
    tables: { journal_entries: [entry()], journal_entry_lines: [credit()] },
    refuse: (r) => r.table === 'cash_accounts',
  },
  {
    name: 'the verifikat of the days around it',
    tables: { journal_entries: [entry()], journal_entry_lines: [credit()] },
    refuse: (r) => r.table === 'journal_entries',
  },
  {
    name: 'their lines on the account',
    tables: { journal_entries: [entry()], journal_entry_lines: [credit()] },
    refuse: (r) => r.table === 'journal_entry_lines',
  },
  {
    name: 'the bank rows linked to a verifikat',
    tables: { journal_entries: [entry()], journal_entry_lines: [credit()] },
    refuse: (r) => r.table === 'transactions' && r.url.includes('journal_entry_id=in'),
  },
  {
    name: 'whether a linked verifikat is a transfer whose other leg this row is',
    tables: {
      journal_entries: [entry({ source_type: 'bank_transaction', source_id: SIBLING })],
      journal_entry_lines: [credit()],
      transactions: [bankRow({ id: SIBLING, amount: 500, cash_account_id: id(13), journal_entry_id: ENTRY })],
    },
    rpc: { bank_account_unlinked_lines: () => [{ line_id: id(31), journal_entry_id: ENTRY, entry_date: '2026-03-20', voucher_number: 7, linked_elsewhere: true }] },
    refuse: (r) => r.table === 'rpc:bank_account_unlinked_lines',
  },
  {
    name: 'what a verifikat of the day still has room for',
    tables: { journal_entries: [entry()], journal_entry_lines: [credit(1700)] },
    refuse: (r) => r.table === 'transaction_voucher_links' && r.url.includes('bank_line'),
  },
]

describe('detectBookingDuplicate, a read that fails', () => {
  it.each(cases)('finds the duplicate by $name, and throws when that cannot be read', async ({ tables, refuse, rpc }) => {
    expect(await detect(tables, undefined, { rpc })).toMatchObject({ journal_entry_id: ENTRY })
    await expect(detect(tables, refuse, { rpc })).rejects.toThrow(/statement timeout|could not be read/)
  })

  it('answers no duplicate when everything is read and nothing books the row', async () => {
    expect(await detect({})).toBeNull()
  })

  it('still names a duplicate one half found when another half cannot be read', async () => {
    const found = await detect({ journal_entries: [entry()], journal_entry_lines: [credit()] }, (r) => r.table === 'transactions' && r.url.includes('date=gte'))
    expect(found).toMatchObject({ journal_entry_id: ENTRY, voucher_label: 'A7' })
  })
})
