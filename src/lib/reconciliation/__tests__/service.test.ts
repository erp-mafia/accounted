import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const skattekontoStatusMock = vi.fn()
const bankStatusMock = vi.fn()

vi.mock('../skattekonto-reconciliation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skattekonto-reconciliation')>()),
  getSkattekontoReconciliationStatus: (...args: unknown[]) => skattekontoStatusMock(...args),
}))
vi.mock('../bank-reconciliation', () => ({
  getReconciliationStatus: (...args: unknown[]) => bankStatusMock(...args),
}))
const listManualMock = vi.fn()
const manualStatusMock = vi.fn()
const booksMock = vi.fn(async (..._args: unknown[]): Promise<unknown> => null)
vi.mock('../manual-reconciliation', () => ({
  loadBalanceSheetSnapshot: (...args: unknown[]) => booksMock(...args),
  listManualAccounts: (...args: unknown[]) => listManualMock(...args),
  getManualReconciliationStatus: (...args: unknown[]) => manualStatusMock(...args),
}))
const balanceCheckMock = vi.fn()
vi.mock('../bank-balance-check', () => ({
  checkBankBalance: (...args: unknown[]) => balanceCheckMock(...args),
}))

const unbookedMock = vi.fn()
vi.mock('../unbooked-balance', () => ({
  readUnbookedMovements: (...args: unknown[]) => unbookedMock(...args),
}))

import { bankAccountKey, lacksAccounts, parseAccountKey, ReconciliationFailedReadSchema } from '../schemas'
import { getAccountStatus, listReconciliationAccounts, readReconciliationAccounts } from '../service'

const COMPANY = 'company-1'
const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'
const ID_C = '33333333-3333-4333-8333-333333333333'

function cashAccount(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `Konto ${id.slice(0, 2)}`,
    ledger_account: '1930',
    currency: 'SEK',
    iban: null,
    enabled: true,
    is_primary: false,
    source: 'enable_banking',
    bank_connection_id: 'conn-1',
    created_at: '2026-08-01T00:00:00Z',
    ...overrides,
  }
}

function bankStatus(overrides: Record<string, unknown> = {}) {
  return {
    currency: 'SEK',
    bank_transaction_total: 100,
    ignored_transaction_total: 0,
    ignored_transaction_count: 0,
    gl_1930_balance: 100,
    gl_1930_period_movement: 100,
    gl_1930_opening_balance: 0,
    gl_1930_correction_adjustment: 0,
    difference: 0,
    is_reconciled: true,
    matched_count: 3,
    unmatched_transaction_count: 0,
    unmatched_transaction_total: 0,
    unmatched_gl_line_count: 0,
    unmatched_gl_line_total: 0,
    unexplained_difference: 0,
    unconvertible_gl_line_count: 0,
    not_reconcilable_reason: null,
    ...overrides,
  }
}

it('lacksAccounts: every failed read but a status may have cost the list an account', () => {
  expect(ReconciliationFailedReadSchema.options.filter((read) => lacksAccounts([read]))).toEqual(['skattekonto', 'manual', 'signoffs'])
  expect(lacksAccounts([])).toBe(false)
  expect(lacksAccounts(['account_status', 'signoffs'])).toBe(true)
})

describe('account keys', () => {
  it('parses the three kinds and rejects anything else', () => {
    expect(parseAccountKey(bankAccountKey(ID_A))).toEqual({ kind: 'bank', cashAccountId: ID_A })
    expect(parseAccountKey('skattekonto')).toEqual({ kind: 'skattekonto' })
    expect(parseAccountKey('manual:1910')).toEqual({ kind: 'manual', accountNumber: '1910' })
    expect(parseAccountKey('bank:not-a-uuid')).toBeNull()
    expect(parseAccountKey('1930')).toBeNull()
    expect(parseAccountKey('')).toBeNull()
  })
})

describe('listReconciliationAccounts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    skattekontoStatusMock.mockReset()
    bankStatusMock.mockReset()
    listManualMock.mockReset()
    listManualMock.mockResolvedValue([])
  })

  it('appends the manual accounts after the fed ones, excluding the accounts the feeds own', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { is_primary: true }), cashAccount(ID_C, { ledger_account: '1931', iban: 'SE2' })] })
    enqueue({ data: [{ id: 's1', account_key: 'manual:2440', through_date: '2026-06-30', reopened_at: null }] }) // latest sign-offs
    enqueue({ data: [] }) // bank names for logos
    enqueue({ data: null })
    enqueue({ data: null })
    skattekontoStatusMock.mockResolvedValue({
      account_key: 'skattekonto',
      kind: 'skattekonto',
      account_number: '1630',
      currency: 'SEK',
      as_of: '2026-08-20T04:00:00.000Z',
      stale: false,
      is_reconciled: true,
      unexplained_difference: 0,
      counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 1, ignored: 0 },
      skattekonto: { fetched_at: '2026-08-20T04:00:00.000Z' },
    })
    listManualMock.mockResolvedValue([
      { account_key: 'manual:1510', kind: 'manual', account_number: '1510', name: 'Kundfordringar' },
      // The skattekonto's own account: the skattekonto row owns it.
      { account_key: 'manual:1630', kind: 'manual', account_number: '1630', name: 'Skattekonto' },
      { account_key: 'manual:2440', kind: 'manual', account_number: '2440', name: 'Leverantörsskulder' },
    ])

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      windowFrom: '2026-01-01',
      windowTo: '2026-07-31',
      withStatus: false,
    })

    expect(accounts.map((a) => a.account_key)).toEqual([
      bankAccountKey(ID_A),
      bankAccountKey(ID_C),
      'skattekonto',
      'manual:1510',
      'manual:2440',
    ])
    const [, , opts] = listManualMock.mock.calls[0] as [unknown, unknown, { asOf: string; exclude: Set<string>; withStatus: boolean; signoffs: Map<string, unknown> }]
    expect(opts.asOf).toBe('2026-07-31')
    // The cash accounts' ledgers up front; the skattekonto's account once its
    // read answers (the groups read concurrently).
    expect([...opts.exclude].sort()).toEqual(['1930', '1931'])
    expect(opts.withStatus).toBe(false)
    expect(opts.signoffs.has('manual:2440')).toBe(true)
  })

  // One read that fails. The list to show keeps the rest and names what is
  // missing; the list to say something about every account from is refused,
  // since an account left out of it would count as one the company lacks.
  describe('a read that fails', () => {
    const skattekonto = {
      account_key: 'skattekonto',
      kind: 'skattekonto',
      account_number: '1630',
      currency: 'SEK',
      as_of: '2026-08-20T04:00:00.000Z',
      stale: false,
      is_reconciled: true,
      unexplained_difference: 0,
      counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 1, ignored: 0 },
      skattekonto: { fetched_at: '2026-08-20T04:00:00.000Z' },
    }

    interface Answer { data?: unknown; error?: unknown }
    function company({ signoffs = { data: [] }, sync = [{ data: [] }, { data: { created_at: '2026-08-20T06:00:00Z' } }] }: { signoffs?: Answer; sync?: Answer[] } = {}) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [cashAccount(ID_A, { is_primary: true })] })
      enqueue(signoffs)
      // The connections (bank names for logos, sync times), then the account's newest row.
      for (const answer of sync) enqueue(answer)
      skattekontoStatusMock.mockResolvedValue(skattekonto)
      listManualMock.mockResolvedValue([{ account_key: 'manual:1510', kind: 'manual', account_number: '1510', signed_off_through: null }])
      bankStatusMock.mockResolvedValue(bankStatus())
      return supabase as never
    }
    const options = { today: '2026-08-20' }

    it('names nothing when everything was read', async () => {
      const read = await readReconciliationAccounts(company(), COMPANY, options)
      expect(read.accounts.map((a) => a.account_key)).toEqual([bankAccountKey(ID_A), 'skattekonto', 'manual:1510'])
      expect(read.failed_reads).toEqual([])
    })

    it('the other balance accounts: the fed ones are listed, or nothing at all', async () => {
      const failed = () => {
        const supabase = company()
        listManualMock.mockRejectedValue(new Error('trial balance down'))
        return supabase
      }
      const read = await readReconciliationAccounts(failed(), COMPANY, options)
      expect(read.accounts.map((a) => a.account_key)).toEqual([bankAccountKey(ID_A), 'skattekonto'])
      expect(read.failed_reads).toEqual(['manual'])
      await expect(listReconciliationAccounts(failed(), COMPANY, options)).rejects.toThrow('trial balance down')
    })

    it('the skattekonto: the others are listed, or nothing at all', async () => {
      const failed = () => {
        const supabase = company()
        skattekontoStatusMock.mockRejectedValue(new Error('rows timed out'))
        // Its own account is not one nobody else keeps the figures for, whichever of the two it is on.
        const manual = (n: string) => ({ account_key: `manual:${n}`, kind: 'manual', account_number: n, signed_off_through: null })
        listManualMock.mockResolvedValue(['1510', '1630', '2012'].map(manual))
        return supabase
      }
      const read = await readReconciliationAccounts(failed(), COMPANY, options)
      expect(read.accounts.map((a) => a.account_key)).toEqual([bankAccountKey(ID_A), 'manual:1510'])
      expect(read.failed_reads).toEqual(['skattekonto'])
      await expect(listReconciliationAccounts(failed(), COMPANY, options)).rejects.toThrow('rows timed out')
    })

    it('the sign-offs: the date is left out on every account, since null says never signed', async () => {
      const failed = () => company({ signoffs: { data: null, error: { message: 'timeout' } } })
      const read = await readReconciliationAccounts(failed(), COMPANY, options)
      expect(read.accounts).toHaveLength(3)
      for (const account of read.accounts) expect(account).not.toHaveProperty('signed_off_through')
      expect(read.failed_reads).toEqual(['signoffs'])
      // The balance accounts are told so: a state only a sign-off gives is not known without it.
      expect(listManualMock).toHaveBeenLastCalledWith(expect.anything(), COMPANY, expect.objectContaining({ signoffs: null }))
      await expect(listReconciliationAccounts(failed(), COMPANY, options)).rejects.toThrow('timeout')
    })

    it('the sync time: said to be unread, so null is not never, and never called old; the status is still given', async () => {
      const boom = { data: null, error: { message: 'timeout' } }
      const at = '2026-08-20T06:00:00Z'
      // The account's newest row, or the one read of the connections, which is not made again per account.
      for (const sync of [[{ data: [] }, boom], [boom]]) {
        const supabase = company({ sync })
        const read = await readReconciliationAccounts(supabase, COMPANY, options)
        const connectionReads = (supabase as { from: { mock: { calls: string[][] } } }).from.mock.calls.filter(([table]) => table === 'bank_connections')
        expect(connectionReads).toHaveLength(1)
        const [bank] = read.accounts
        expect(bank.source).toEqual({ type: 'psd2', synced_at: null, synced_at_unread: true, stale: false })
        expect(bank.status?.state).toBe('reconciled')
        expect(read.failed_reads).toEqual([])
      }
      const read = await readReconciliationAccounts(company(), COMPANY, options)
      expect(read.accounts[0].source).toEqual({ type: 'psd2', synced_at: at, stale: false })
    })

    it('an account\'s status: listed without one, in both lists', async () => {
      const failed = () => {
        const supabase = company()
        bankStatusMock.mockRejectedValue(new Error('canceling statement due to statement timeout'))
        return supabase
      }
      const read = await readReconciliationAccounts(failed(), COMPANY, options)
      expect(read.accounts[0]).toMatchObject({ account_key: bankAccountKey(ID_A), status: null })
      expect(read.failed_reads).toEqual(['account_status'])
      const accounts = await listReconciliationAccounts(failed(), COMPANY, options)
      expect(accounts).toHaveLength(3)
      expect(accounts[0].status).toBeNull()

      // A balance account without its status is the same, and none is missing when none was asked for.
      const supabase = company()
      listManualMock.mockResolvedValue([{ account_key: 'manual:1510', kind: 'manual', account_number: '1510', status: null }])
      expect((await readReconciliationAccounts(supabase, COMPANY, options)).failed_reads).toEqual(['account_status'])
      expect((await readReconciliationAccounts(company(), COMPANY, { ...options, withStatus: false })).failed_reads).toEqual([])
    })
  })

  it('lists enabled cash accounts, folds reconnect duplicates by IBAN, and appends the skattekonto when configured', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        cashAccount(ID_A, { is_primary: true, iban: 'SE1', created_at: '2026-06-01T00:00:00Z' }),
        cashAccount(ID_B, { iban: 'SE1', created_at: '2026-08-10T00:00:00Z' }),
        cashAccount(ID_C, { ledger_account: '1931', iban: 'SE2' }),
      ],
    })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [] }) // ledgersWithPostedLines: no ledger carries posted lines
    enqueue({ data: [{ id: 'conn-1', bank_name: 'Swedbank' }] }) // bank names for logos
    // latestBankSyncAt per account (withStatus=false skips bankStatus): three maybeSingle reads
    enqueue({ data: { created_at: '2026-08-19T06:00:00Z' } })
    enqueue({ data: { created_at: '2026-06-01T06:00:00Z' } })
    enqueue({ data: null })
    skattekontoStatusMock.mockResolvedValue({
      account_key: 'skattekonto',
      kind: 'skattekonto',
      account_number: '1630',
      currency: 'SEK',
      as_of: '2026-08-20T04:00:00.000Z',
      stale: false,
      is_reconciled: false,
      unexplained_difference: 0,
      counts: { proposed: 2, unmatched_external: 3, unmatched_ledger: 1, matched: 41, ignored: 0 },
      skattekonto: { fetched_at: '2026-08-20T04:00:00.000Z' },
    })

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      withStatus: false,
    })

    expect(accounts.map((a) => a.account_key)).toEqual([
      bankAccountKey(ID_A),
      bankAccountKey(ID_B),
      bankAccountKey(ID_C),
      'skattekonto',
    ])
    const byKey = Object.fromEntries(accounts.map((a) => [a.account_key, a]))
    // The duplicate the account does not stand on is marked, never dropped.
    expect(byKey[bankAccountKey(ID_B)].superseded_by).toBe(bankAccountKey(ID_A))
    expect(byKey[bankAccountKey(ID_A)].superseded_by).toBeNull()
    expect(byKey[bankAccountKey(ID_C)].superseded_by).toBeNull()
    // The connection's bank name resolves to the committed brand icon.
    expect(byKey[bankAccountKey(ID_A)].logo_url).toBe('/logos/banks/swedbank.png')
    // Sync age drives staleness (7 days).
    expect(byKey[bankAccountKey(ID_A)].source).toMatchObject({ type: 'psd2', stale: false })
    expect(byKey[bankAccountKey(ID_B)].source.stale).toBe(true)
    expect(byKey[bankAccountKey(ID_C)].source).toMatchObject({ synced_at: null, stale: true })
    expect(byKey[bankAccountKey(ID_A)].status).toBeNull()
    // Skattekonto row carries the logo and the open counts.
    expect(byKey.skattekonto).toMatchObject({
      logo_url: '/logos/skatteverket_color.svg',
      source: { type: 'skatteverket_api', stale: false },
      status: { state: 'open', open_counts: { proposed: 2, unmatched_external: 3, unmatched_ledger: 1 } },
    })
  })

  describe('a reconnect duplicate (pickKeeper)', () => {
    const twins = () => [
      cashAccount(ID_A, { is_primary: true, iban: 'SE1' }),
      cashAccount(ID_B, { ledger_account: '1931', iban: 'SE1' }),
    ]
    const ledgerLines = (...accounts: string[]) => [
      { data: [{ id: 'entry-1' }] },
      { data: accounts.map((account_number, i) => ({ id: `line-${i}`, journal_entry_id: 'entry-1', account_number })) },
    ]

    async function supersededBy(ledgerReads: Array<{ data?: unknown; error?: unknown }>) {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: twins() })
      enqueue({ data: [] }) // latest sign-offs (none)
      for (const read of ledgerReads) enqueue(read)
      enqueue({ data: [] }) // bank names for logos
      enqueue({ data: null })
      enqueue({ data: null })
      skattekontoStatusMock.mockResolvedValue(null)
      const accounts = await listReconciliationAccounts(supabase as never, COMPANY, { today: '2026-08-20', withStatus: false })
      return accounts.map((a) => [a.account_key, a.superseded_by])
    }

    it('keeps the row whose ledger carries posted lines, over the primary', async () => {
      expect(await supersededBy(ledgerLines('1931'))).toEqual([
        [bankAccountKey(ID_A), bankAccountKey(ID_B)],
        [bankAccountKey(ID_B), null],
      ])
    })

    it('folds nothing for an account split over two ledgers', async () => {
      expect(await supersededBy(ledgerLines('1930', '1931'))).toEqual([
        [bankAccountKey(ID_A), null],
        [bankAccountKey(ID_B), null],
      ])
    })

    it('folds nothing when the ledger read fails', async () => {
      expect(await supersededBy([{ error: { message: 'timeout' } }])).toEqual([
        [bankAccountKey(ID_A), null],
        [bankAccountKey(ID_B), null],
      ])
    })
  })

  it('carries each account outside balance: the bank-reported balance and the Skatteverket saldo', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: [
        cashAccount(ID_A, { is_primary: true, balance: 36053.97, balance_updated_at: '2026-10-04T06:00:00Z' }),
        cashAccount(ID_C, { ledger_account: '1931', balance: null, balance_updated_at: null }),
      ],
    })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [] }) // bank names for logos
    enqueue({ data: null })
    enqueue({ data: null })
    skattekontoStatusMock.mockResolvedValue({
      account_key: 'skattekonto',
      kind: 'skattekonto',
      account_number: '1630',
      currency: 'SEK',
      as_of: '2026-10-04T18:20:00.000Z',
      stale: false,
      external_balance: 265,
      is_reconciled: true,
      unexplained_difference: 0,
      counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 1, ignored: 0 },
      skattekonto: { saldo_skatteverket: 265, fetched_at: '2026-10-04T18:20:00.000Z' },
    })

    booksMock.mockResolvedValueOnce({
      period: { id: 'fp', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }, as_of: '2026-10-04',
      rows: new Map([
        ['1930', { account_number: '1930', account_name: 'Bank', opening_balance: 0, movement: 0, closing_balance: 36000 }],
        ['1630', { account_number: '1630', account_name: 'Skattekonto', opening_balance: 0, movement: 0, closing_balance: 265 }],
      ]),
    })
    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, { today: '2026-10-04', withStatus: false })
    const byKey = Object.fromEntries(accounts.map((a) => [a.account_key, a]))
    // The booked balance through today beside each: 0 for an account without lines.
    expect(byKey.skattekonto).toMatchObject({ booked_balance: 265 })
    expect(byKey[bankAccountKey(ID_C)]).toMatchObject({ booked_balance: 0 })
    // The skattekonto has no cash account; its balance is Skatteverket's saldo.
    expect(byKey.skattekonto).toMatchObject({ balance: 265, balance_at: '2026-10-04T18:20:00.000Z' })
    expect(byKey[bankAccountKey(ID_A)]).toMatchObject({ balance: 36053.97, balance_at: '2026-10-04T06:00:00Z' })
    expect(byKey[bankAccountKey(ID_C)]).toMatchObject({ balance: null, balance_at: null })
  })

  it('adds the balance including unbooked rows only when asked, and leaves it out when that read fails', async () => {
    const setup = () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: [cashAccount(ID_A, { is_primary: true, balance: 900 }), cashAccount(ID_C, { ledger_account: '1931', currency: 'EUR', balance: 5 })] })
      enqueue({ data: [] }) // latest sign-offs (none)
      enqueue({ data: [] }) // bank names for logos
      enqueue({ data: null })
      enqueue({ data: null })
      skattekontoStatusMock.mockResolvedValue({
        account_key: 'skattekonto', kind: 'skattekonto', account_number: '1630', currency: 'SEK',
        as_of: '2026-10-04T18:20:00.000Z', stale: false, external_balance: -300, is_reconciled: true, unexplained_difference: 0,
        counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 1, ignored: 0 },
        skattekonto: { saldo_skatteverket: -300, fetched_at: '2026-10-04T18:20:00.000Z' },
      })
      booksMock.mockResolvedValueOnce({
        period: { id: 'fp', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }, as_of: '2026-10-04',
        rows: new Map([
          ['1930', { account_number: '1930', account_name: 'Bank', opening_balance: 0, movement: 0, closing_balance: 1000 }],
          ['1630', { account_number: '1630', account_name: 'Skattekonto', opening_balance: 0, movement: 0, closing_balance: -400 }],
        ]),
      })
      return supabase
    }
    const options = { today: '2026-10-04', withStatus: false, includeManual: false }

    const plain = await listReconciliationAccounts(setup() as never, COMPANY, options)
    expect(unbookedMock).not.toHaveBeenCalled()
    expect(plain.some((a) => 'balance_with_unbooked' in a)).toBe(false)

    unbookedMock.mockResolvedValueOnce({ byCashAccount: new Map([[ID_A, -100]]), skattekonto: 100 })
    const accounts = await listReconciliationAccounts(setup() as never, COMPANY, { ...options, includeUnbooked: true })
    const byKey = Object.fromEntries(accounts.map((a) => [a.account_key, a]))
    // Only the accounts with a booked balance: the EUR account has none. The primary account
    // is marked: its reconciliation, and so its balance, holds the unassigned rows.
    expect(unbookedMock).toHaveBeenCalledWith(expect.anything(), COMPANY, [
      { cashAccountId: ID_A, ledgerAccount: '1930', currency: 'SEK', isPrimary: true },
      { cashAccountId: null, ledgerAccount: '1630', currency: 'SEK' },
    ], '2026-10-04')
    expect(byKey[bankAccountKey(ID_A)]).toMatchObject({ booked_balance: 1000, balance_with_unbooked: 900 })
    expect(byKey.skattekonto).toMatchObject({ booked_balance: -400, balance_with_unbooked: -300 })
    expect(byKey[bankAccountKey(ID_C)]).not.toHaveProperty('balance_with_unbooked')

    unbookedMock.mockRejectedValueOnce(new Error('timeout'))
    const failed = await listReconciliationAccounts(setup() as never, COMPANY, { ...options, includeUnbooked: true })
    expect(failed.find((a) => a.account_key === bankAccountKey(ID_A))).toMatchObject({ booked_balance: 1000 })
    expect(failed.some((a) => 'balance_with_unbooked' in a)).toBe(false)
  })

  it('gives an account in another currency no booked balance: the books are in SEK', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { is_primary: true, balance: 100, currency: 'EUR' }), cashAccount(ID_C, { ledger_account: '1931', balance: 50 })] })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [] }) // bank names for logos
    enqueue({ data: null })
    enqueue({ data: null })
    skattekontoStatusMock.mockResolvedValue(null)
    booksMock.mockResolvedValueOnce({
      period: { id: 'fp', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31' }, as_of: '2026-10-04',
      rows: new Map([
        ['1930', { account_number: '1930', account_name: 'Bank EUR', opening_balance: 0, movement: 0, closing_balance: 1100 }],
        ['1931', { account_number: '1931', account_name: 'Bank', opening_balance: 0, movement: 0, closing_balance: 50 }],
      ]),
    })
    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, { today: '2026-10-04', withStatus: false })
    const byKey = Object.fromEntries(accounts.map((a) => [a.account_key, a]))
    expect(byKey[bankAccountKey(ID_A)]).not.toHaveProperty('booked_balance')
    expect(byKey[bankAccountKey(ID_C)]).toMatchObject({ booked_balance: 50 })
  })

  it('omits the skattekonto when the company has neither snapshot nor rows', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { is_primary: true })] })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [] }) // bank names for logos
    enqueue({ data: null })
    skattekontoStatusMock.mockResolvedValue(null)

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      withStatus: false,
    })
    expect(accounts.map((a) => a.kind)).toEqual(['bank'])
  })

  it('reads a quiet but freshly synced connection as current, not stale', async () => {
    // A quiet bank and a healthy connection: staleness follows the
    // connection's last_synced_at, read in the same query as the bank names.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { is_primary: true })] })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [{ id: 'conn-1', bank_name: 'Lunar', last_synced_at: '2026-08-20T04:00:00Z' }] }) // synced this morning
    enqueue({ data: { created_at: '2026-08-01T06:00:00Z' } }) // newest transaction: 19 days old
    skattekontoStatusMock.mockResolvedValue(null)

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      withStatus: false,
    })

    expect(accounts[0].source).toMatchObject({
      type: 'psd2',
      synced_at: '2026-08-20T04:00:00Z',
      stale: false,
    })
  })

  it('keeps a file-imported account on its transaction timestamp', async () => {
    // No connection to ask, so the newest transaction stays the only signal
    // and an account nothing has touched for weeks still reads stale.
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { source: 'file', bank_connection_id: null })] })
    enqueue({ data: [] }) // latest sign-offs (none)
    // No connection ids, so the bank_name read for logos never happens.
    enqueue({ data: { created_at: '2026-08-01T06:00:00Z' } })
    skattekontoStatusMock.mockResolvedValue(null)

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      withStatus: false,
    })

    expect(accounts[0].source).toMatchObject({
      type: 'bank_file',
      synced_at: '2026-08-01T06:00:00Z',
      stale: true,
    })
  })

  it('computes the bank status through the existing engine with the account scope and maps it to the common shape', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [cashAccount(ID_A, { is_primary: true, currency: 'SEK' })] })
    enqueue({ data: [] }) // latest sign-offs (none)
    enqueue({ data: [] }) // bank names for logos
    bankStatusMock.mockResolvedValue(bankStatus({ unmatched_transaction_count: 2, unmatched_transaction_total: -1046, is_reconciled: false }))
    // latestBankSyncAt: one read serves the status and the account row.
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })
    skattekontoStatusMock.mockResolvedValue(null)

    const accounts = await listReconciliationAccounts(supabase as never, COMPANY, {
      today: '2026-08-20',
      windowFrom: '2026-01-01',
      windowTo: '2026-08-20',
    })

    expect(bankStatusMock).toHaveBeenCalledWith(
      supabase,
      COMPANY,
      '2026-01-01',
      '2026-08-20',
      '1930',
      'SEK',
      ID_A,
      true,
    )
    expect(accounts[0].status).toMatchObject({
      state: 'open',
      open_counts: { proposed: 0, unmatched_external: 2, unmatched_ledger: 0 },
      unexplained_difference: 0,
    })
  })
})

describe('getAccountStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    skattekontoStatusMock.mockReset()
    bankStatusMock.mockReset()
    manualStatusMock.mockReset()
    balanceCheckMock.mockReset()
    balanceCheckMock.mockResolvedValue({ check: null, refusal: 'NO_BANK_BALANCE' })
  })

  function manualStatus(overrides: Record<string, unknown> = {}) {
    return {
      account_key: 'manual:2350',
      kind: 'manual',
      account_number: '2350',
      currency: 'SEK',
      as_of: '2026-07-31T00:00:00.000Z',
      stale: false,
      external_balance: null,
      ledger_balance: -250000,
      difference: null,
      unexplained_difference: null,
      is_reconciled: false,
      bridge: [],
      counts: { proposed: 0, unmatched_external: 0, unmatched_ledger: 0, matched: 0, ignored: 0 },
      skattekonto: null,
      bank: null,
      manual: { specification: null },
      ...overrides,
    }
  }

  it('dispatches manual keys to the manual adapter with the window end as the balansdag', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    manualStatusMock.mockResolvedValue(manualStatus())
    enqueue({ data: null }) // latest sign-off
    const s = await getAccountStatus(supabase as never, COMPANY, 'manual:2350', { today: '2026-08-20', windowTo: '2026-07-31' })
    expect(manualStatusMock).toHaveBeenCalledWith(supabase, COMPANY, '2350', { today: '2026-08-20', asOf: '2026-07-31' })
    expect(s).toMatchObject({ account_key: 'manual:2350', external_balance: null, signoff: null })
  })

  it('shows the stated balance from a sign-off made for the same balansdag as the outside side', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    manualStatusMock.mockResolvedValue(manualStatus())
    enqueue({
      data: {
        id: 's1',
        account_key: 'manual:2350',
        through_date: '2026-07-31',
        external_balance: -250000,
        ledger_balance: -250000,
        unexplained_difference: 0,
        note: 'Enligt engagemangsbesked',
        signed_by: 'u1',
        signed_at: '2026-08-01T08:00:00Z',
        reopened_at: null,
        reopened_by: null,
        reopen_reason: null,
      },
    })
    const s = await getAccountStatus(supabase as never, COMPANY, 'manual:2350', { today: '2026-08-20', windowTo: '2026-07-31' })
    expect(s).toMatchObject({ external_balance: -250000, difference: 0, unexplained_difference: 0, is_reconciled: true })
  })

  it('leaves the outside side unknown when the sign-off was for another date', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    manualStatusMock.mockResolvedValue(manualStatus())
    enqueue({ data: { id: 's1', account_key: 'manual:2350', through_date: '2026-06-30', external_balance: -260000, reopened_at: null } })
    const s = await getAccountStatus(supabase as never, COMPANY, 'manual:2350', { today: '2026-08-20', windowTo: '2026-07-31' })
    expect(s).toMatchObject({ external_balance: null, unexplained_difference: null, is_reconciled: false })
  })

  it('returns null for an invalid key and for an unknown cash account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    expect(await getAccountStatus(supabase as never, COMPANY, 'nope')).toBeNull()
    enqueue({ data: null })
    expect(await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A))).toBeNull()
  })

  it('dispatches skattekonto to its engine with the window', async () => {
    const { supabase } = createQueuedMockSupabase()
    skattekontoStatusMock.mockResolvedValue({ account_key: 'skattekonto' })
    const s = await getAccountStatus(supabase as never, COMPANY, 'skattekonto', {
      today: '2026-08-20',
      windowFrom: '2026-07-01',
      windowTo: '2026-07-31',
    })
    expect(s).toEqual({ account_key: 'skattekonto', signoff: null })
    expect(skattekontoStatusMock).toHaveBeenCalledWith(supabase, COMPANY, {
      today: '2026-08-20',
      windowFrom: '2026-07-01',
      windowTo: '2026-07-31',
    })
  })

  it('builds the bank bridge in the #1737 shape', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { is_primary: true }) })
    bankStatusMock.mockResolvedValue(
      bankStatus({
        bank_transaction_total: 122288,
        gl_1930_period_movement: 122334,
        difference: -46,
        unmatched_transaction_total: -1046,
        unmatched_transaction_count: 1,
        unmatched_gl_line_total: -1000,
        unmatched_gl_line_count: 1,
        unexplained_difference: 0,
        is_reconciled: false,
      }),
    )
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(s.kind).toBe('bank')
    expect(s.bridge.map((b) => [b.key, b.amount])).toEqual([
      ['bank_transactions', 122288],
      ['unmatched_external', 1046],
      ['unmatched_ledger', -1000],
      ['ledger_balance', 122334],
    ])
    expect(s.unexplained_difference).toBe(0)
    expect(s.bank).toMatchObject({ bank_transaction_total: 122288 })
  })

  it('exposes the bank-reported balance from cash_accounts on the bank kind (F7)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({
      data: cashAccount(ID_A, {
        balance: 125430.5,
        available_balance: 123930.5,
        balance_updated_at: '2026-08-20T05:12:00Z',
      }),
    })
    bankStatusMock.mockResolvedValue(bankStatus({ difference: -46, unexplained_difference: 0 }))
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    // external_balance stays null for bank: sign-off persists it into
    // account_reconciliations and bokslutsbilagor computes closing - external
    // from that row, so a today-balance on a balansdag sign-off would print a
    // phantom differens. The reported balance lives only in the bank block.
    expect(s.external_balance).toBeNull()
    expect(s.difference).toBe(-46)
    expect(s.unexplained_difference).toBe(0)
    expect(s.bank).toMatchObject({
      bank_reported_balance: 125430.5,
      bank_reported_available_balance: 123930.5,
      bank_balance_updated_at: '2026-08-20T05:12:00Z',
    })
  })

  it('adds the balance check for the account, beside the movement bridge', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    const reference = { date: '2026-08-19', type: 'closingBooked', fetched_at: '2026-08-20T05:12:00+00:00' }
    const row = cashAccount(ID_A, { is_primary: true, balance: 1000, balance_updated_at: '2026-08-20T05:12:00Z', balance_reference: reference })
    enqueue({ data: row })
    bankStatusMock.mockResolvedValue(bankStatus())
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })
    const check = {
      as_of: '2026-08-19',
      fetched_at: '2026-08-20T05:12:00Z',
      balance_type: 'closingBooked',
      bank_balance: 1000,
      booked_balance: 700,
      difference: 300,
      unbooked: { count: 2, total: 150 },
      before_history: { history_start: '2026-06-01', bank_balance: 400, booked_balance: 300, difference: 100 },
      ignored: { count: 0, total: 0 },
      rest: 50,
    }
    balanceCheckMock.mockResolvedValue({ check, refusal: null })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(balanceCheckMock).toHaveBeenCalledWith(
      supabase,
      COMPANY,
      expect.objectContaining({ id: ID_A, ledger_account: '1930', balance_reference: reference }),
    )
    expect(s.bank).toMatchObject({ balance_check: check, balance_check_refusal: null })
    // The movement verdict and everything sign-off reads stay as they were.
    expect(s.is_reconciled).toBe(true)
    expect(s.difference).toBe(0)
    expect(s.external_balance).toBeNull()
  })

  it('reads the balance check on the day a sign-off asks for', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { balance: 1000, balance_updated_at: '2026-08-20T05:12:00Z' }) })
    bankStatusMock.mockResolvedValue(bankStatus())
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })
    balanceCheckMock.mockResolvedValue({ check: null, refusal: 'NO_BANK_BALANCE' })

    await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), {
      today: '2026-08-20',
      windowTo: '2026-07-31',
      balanceCheckOn: '2026-07-31',
    })
    expect(balanceCheckMock).toHaveBeenCalledWith(supabase, COMPANY, expect.objectContaining({ id: ID_A }), { on: '2026-07-31' })
  })

  it('says why there is no balance check', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { currency: 'EUR' }) })
    bankStatusMock.mockResolvedValue(bankStatus({ currency: 'EUR' }))
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })
    balanceCheckMock.mockResolvedValue({ check: null, refusal: 'FOREIGN_CURRENCY_ACCOUNT' })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    expect(s?.bank).toMatchObject({ balance_check: null, balance_check_refusal: 'FOREIGN_CURRENCY_ACCOUNT' })
  })

  it('a failed balance check costs only that block, and says it could not be read', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { balance: 1000, balance_updated_at: '2026-08-20T05:12:00Z' }) })
    bankStatusMock.mockResolvedValue(bankStatus({ difference: -46 }))
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })
    balanceCheckMock.mockRejectedValue(new Error('Kunde inte läsa räkenskapsår: timeout'))

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(s.difference).toBe(-46)
    expect(s.bank).toMatchObject({ balance_check: null, balance_check_refusal: 'READ_FAILED', bank_reported_balance: 1000 })
  })

  it('leaves the sign-off out when it could not be read, since null says there is none', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'timeout' } })
    manualStatusMock.mockResolvedValue(manualStatus())
    const s = await getAccountStatus(supabase as never, COMPANY, 'manual:2350', { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(s).not.toHaveProperty('signoff')
    expect(s.ledger_balance).toBe(-250000)
  })

  // PH 195: a connected account the bank had delivered nothing for compared
  // an empty bank side with an empty ledger and read "Banken och bokföringen
  // stämmer". Two zeros are no agreement.
  it('never calls a bank account without a single bank row avstämd', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { balance: 40.53, balance_updated_at: '2026-10-20T07:48:46Z' }) })
    bankStatusMock.mockResolvedValue(bankStatus({
      bank_transaction_total: 0,
      bank_transaction_count: 0,
      gl_1930_balance: 0,
      gl_1930_period_movement: 0,
      matched_count: 0,
      history_start: null,
      is_reconciled: true,
    }))
    enqueue({ data: null }) // no transaction on the account
    enqueue({ data: { last_synced_at: '2026-10-20T08:28:05Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-10-20' })
    if (!s) throw new Error('expected status')
    expect(s.difference).toBe(0)
    expect(s.is_reconciled).toBe(false)
    expect(s.bank).toMatchObject({ no_bank_rows: true })
  })

  it('says when the sync time could not be read, so stale false is not fresh', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A) })
    bankStatusMock.mockResolvedValue(bankStatus())
    enqueue({ data: null, error: { message: 'timeout' } }) // the newest transaction
    enqueue({ data: null, error: { message: 'timeout' } }) // the connection

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-10-20' })
    expect(s).toMatchObject({ stale: false, synced_at_unread: true })
  })

  it('keeps a quiet window on an account with bank history avstämd', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A) })
    bankStatusMock.mockResolvedValue(bankStatus({
      bank_transaction_total: 0,
      bank_transaction_count: 0,
      gl_1930_period_movement: 0,
      history_start: '2025-01-20',
      is_reconciled: true,
    }))
    enqueue({ data: { created_at: '2026-10-01T06:00:00Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-10-20' })
    if (!s) throw new Error('expected status')
    expect(s.is_reconciled).toBe(true)
    expect(s.bank).toMatchObject({ no_bank_rows: false })
  })

  it('leaves external_balance null on the bank kind when no balance was ever synced', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { balance: null, available_balance: null, balance_updated_at: null }) })
    bankStatusMock.mockResolvedValue(bankStatus())
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(s.external_balance).toBeNull()
    expect(s.bank).toMatchObject({
      bank_reported_balance: null,
      bank_reported_available_balance: null,
      bank_balance_updated_at: null,
    })
  })

  it('suppresses a stored balance that has no timestamp (age unknown = unusable)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: cashAccount(ID_A, { balance: 500, available_balance: 400, balance_updated_at: null }) })
    bankStatusMock.mockResolvedValue(bankStatus())
    enqueue({ data: { created_at: '2026-08-20T06:00:00Z' } })

    const s = await getAccountStatus(supabase as never, COMPANY, bankAccountKey(ID_A), { today: '2026-08-20' })
    if (!s) throw new Error('expected status')
    expect(s.bank).toMatchObject({
      bank_reported_balance: null,
      bank_reported_available_balance: null,
      bank_balance_updated_at: null,
    })
  })
})
