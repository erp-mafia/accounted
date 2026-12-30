/**
 * An approved gnubok_create_transactions row goes through the shared ingest
 * pipeline, not a raw insert of its own.
 *
 * ingestTransactions is what every other door that stores a bank row runs
 * (the PSD2 sync, the bank-file import, v1 POST /transactions/ingest): the
 * external_id and content dedup against rows a feed or an import already
 * stored, the invoice / supplier-invoice / payment-order / ROT-RUT
 * suggestions and the collections sweep. The executor kept a raw insert from
 * before ingest was shared, so a movement the bank feed had already stored was
 * inserted a second time when an agent typed it, and the row got none of the
 * suggestions. The executor keeps what only it does: the argument checks, the
 * refusal of a foreign row whose rate cannot be had while the approver is
 * present, and the manual kassakonto for ledger_account.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/transactions/ingest', async () => {
  const actual = await vi.importActual<typeof import('@/lib/transactions/ingest')>('@/lib/transactions/ingest')
  return { ...actual, ingestTransactions: vi.fn() }
})

vi.mock('@/lib/currency/riksbanken', async () => {
  const actual = await vi.importActual<typeof import('@/lib/currency/riksbanken')>('@/lib/currency/riksbanken')
  return {
    ...actual,
    fetchExchangeRate: vi.fn(),
    isExchangeRateTemporarilyUnavailable: vi.fn(() => false),
  }
})

vi.mock('@/lib/cash-accounts/service', async () => {
  const actual = await vi.importActual<typeof import('@/lib/cash-accounts/service')>('@/lib/cash-accounts/service')
  return { ...actual, ensureManualCashAccount: vi.fn(async () => 'ca-1935') }
})

import { commitPendingOperation } from '../commit'
import { ingestTransactions } from '@/lib/transactions/ingest'
import { fetchExchangeRate } from '@/lib/currency/riksbanken'
import { cashAccountCurrencyMismatch, ensureManualCashAccount, reenableIfUnused } from '@/lib/cash-accounts/service'

const mockIngest = vi.mocked(ingestTransactions)

function makePendingOp(params: Record<string, unknown>): PendingOperation {
  return {
    id: 'op-7f3a',
    user_id: 'user-1',
    company_id: 'company-1',
    operation_type: 'create_transaction',
    status: 'pending',
    title: 'Ny transaktion',
    params,
    preview_data: params,
    result_data: null,
    actor_type: 'user',
    actor_id: null,
    actor_label: null,
    risk_level: 'medium',
    created_at: '2026-10-13T00:00:00Z',
    resolved_at: null,
    updated_at: '2026-10-13T00:00:00Z',
  } as PendingOperation
}

function ingestResult(overrides: Record<string, unknown> = {}) {
  return {
    imported: 1,
    duplicates: 0,
    duplicates_by_reason: { external_id_match: 0, content_match_booked: 0, content_match_unbooked: 0 },
    skipped: [],
    reconciled: 0,
    auto_categorized: 0,
    auto_matched_invoices: 0,
    errors: 0,
    transaction_ids: ['tx-42'],
    ...overrides,
  }
}

/**
 * CAS claim, the default cash account lookup when the row names no
 * ledger_account (crm#1171), then the dispatcher's status update: ingest
 * itself is mocked.
 */
function claimedSupabase(cashAccounts: { data: unknown; error: unknown } | null = { data: [], error: null }) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { id: 'op-7f3a' }, error: null })
  if (cashAccounts) enqueue(cashAccounts)
  enqueue({ data: null, error: null })
  return supabase
}

beforeEach(() => {
  vi.clearAllMocks()
  eventBus.clear()
})

describe('commitPendingOperation: create_transaction through ingestTransactions', () => {
  it('stores the row through ingest with the staged fields, import_source mcp and no auto-booking', async () => {
    mockIngest.mockResolvedValueOnce(ingestResult() as never)
    const supabase = claimedSupabase()

    const result = await commitPendingOperation(
      supabase as never,
      'user-1',
      'company-1',
      makePendingOp({
        date: '2026-10-01',
        amount: -129.5,
        description: 'AWS subscription',
        currency: 'SEK',
        ledger_account: null,
        bank_connection_id: null,
        external_id: 'recAirtable123',
      }),
    )

    expect(result.status).toBe('committed')
    expect(result.data).toMatchObject({ transaction_id: 'tx-42' })
    expect(mockIngest).toHaveBeenCalledTimes(1)
    const [client, companyId, userId, rows, options] = mockIngest.mock.calls[0]
    expect(client).toBe(supabase)
    expect(companyId).toBe('company-1')
    expect(userId).toBe('user-1')
    expect(rows).toEqual([
      {
        date: '2026-10-01',
        description: 'AWS subscription',
        amount: -129.5,
        currency: 'SEK',
        external_id: 'recAirtable123',
        import_source: 'mcp',
        bank_connection_id: null,
      },
    ])
    expect(options).toEqual({ settlementAccount: undefined, skipAutoCategorization: true })
  })

  it('a row staged without external_id (the old params shape) gets mcp:<operation id>', async () => {
    mockIngest.mockResolvedValueOnce(ingestResult() as never)

    const result = await commitPendingOperation(
      claimedSupabase() as never,
      'user-1',
      'company-1',
      // Exactly what the staging wrote before this change.
      makePendingOp({ date: '2026-10-01', amount: 100, description: 'Swish in', currency: 'SEK' }),
    )

    expect(result.status).toBe('committed')
    expect(mockIngest.mock.calls[0][3][0]).toMatchObject({ external_id: 'mcp:op-7f3a', import_source: 'mcp' })
  })

  it('binds the manual kassakonto for ledger_account and settles the batch on it', async () => {
    mockIngest.mockResolvedValueOnce(ingestResult() as never)

    const result = await commitPendingOperation(
      claimedSupabase(null) as never,
      'user-1',
      'company-1',
      makePendingOp({ date: '2026-10-01', amount: -200, description: 'WISE KORT', currency: 'SEK', ledger_account: '1935' }),
    )

    expect(result.status).toBe('committed')
    expect(ensureManualCashAccount).toHaveBeenCalledWith(expect.anything(), 'company-1', '1935', 'SEK')
    expect(mockIngest.mock.calls[0][4]).toEqual({ settlementAccount: '1935', skipAutoCategorization: true })
    expect(result.data).toMatchObject({ transaction_id: 'tx-42', cash_account_id: 'ca-1935' })
  })

  describe('ledger_account whose kassakonto is in another currency', () => {
    it('409 CASH_ACCOUNT_CURRENCY_MISMATCH in Swedish, closing the proposal as one to stage again, before ingest', async () => {
      vi.mocked(fetchExchangeRate).mockResolvedValueOnce({ currency: 'GBP', rate: 13.4, date: '2026-11-20' } as never)
      vi.mocked(ensureManualCashAccount).mockRejectedValueOnce(cashAccountCurrencyMismatch('1948', 'EUR', 'GBP'))

      const result = await commitPendingOperation(
        claimedSupabase(null) as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-11-20', amount: -42.5, description: 'Kortköp London', currency: 'GBP', ledger_account: '1948' }),
        // The app's own approval: still closed, since the proposal itself
        // names the account (fixable-refusals.ts keeps only fixes outside it).
        { keepFixableRefusals: true },
      )

      expect(result).toMatchObject({
        status: 'rejected',
        auto_rejected: true,
        http_status: 409,
        code: 'CASH_ACCOUNT_CURRENCY_MISMATCH',
        data: { ledger_account: '1948', account_currency: 'EUR', currency: 'GBP' },
        operation_status: 'rejected',
      })
      expect(result.error).toBe(
        'Bankkontot på 1948 är i EUR, men transaktionen är i GBP. Ett bankkonto har bara en valuta, så inget sparades. ' +
          'Lägg transaktionen på ett bankkonto i GBP.',
      )
      expect(mockIngest).not.toHaveBeenCalled()
    })

    it('any other kassakonto failure stays a failure', async () => {
      vi.mocked(ensureManualCashAccount).mockRejectedValueOnce(new Error('ensureManualCashAccount lookup failed: timeout'))

      const result = await commitPendingOperation(
        claimedSupabase(null) as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-10-01', amount: -200, description: 'WISE KORT', currency: 'SEK', ledger_account: '1935' }),
      )

      expect(result).toMatchObject({ status: 'failed', http_status: 500 })
      expect(result.code).toBeUndefined()
      expect(mockIngest).not.toHaveBeenCalled()
    })
  })

  describe('ledger_account whose bank account is a turned-off invoice payee', () => {
    // The refusal as ensureManualCashAccount throws it: reenableIfUnused's
    // own, which refuses before it touches the database.
    async function disabledPayeeRefusal(): Promise<unknown> {
      return reenableIfUnused({} as never, 'company-1', {
        id: 'ca-1930',
        enabled: false,
        bank_connection_id: null,
        invoice_payee: true,
      }).catch((err: unknown) => err)
    }

    async function commitOnDisabledPayee(opts: { keepFixableRefusals?: boolean }) {
      vi.mocked(ensureManualCashAccount).mockRejectedValueOnce(await disabledPayeeRefusal())
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-7f3a' }, error: null }) // CAS claim
      enqueue({ data: null, error: null }) // the dispatcher's status write
      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-11-20', amount: -1250, description: 'Hyra november', currency: 'SEK', ledger_account: '1930' }),
        opts,
      )
      return { result, statusWrites: findCalls('pending_operations', 'update').map(([payload]) => payload) }
    }

    it('the app\'s single approval: 409 CASH_ACCOUNT_DISABLED_PAYEE in Swedish, the proposal kept pending, before ingest', async () => {
      const { result, statusWrites } = await commitOnDisabledPayee({ keepFixableRefusals: true })

      expect(result).toMatchObject({
        status: 'failed',
        http_status: 409,
        code: 'CASH_ACCOUNT_DISABLED_PAYEE',
        data: { ledger_account: '1930' },
        operation_status: 'pending',
      })
      expect(result.error).toBe(
        'Bankkontot på 1930 är avstängt och markerat att visas på fakturor, så transaktionen sparades inte. ' +
          'En ägare eller administratör behöver aktivera det under Pengar → Konton och saldo (då visas det på fakturor igen) ' +
          'eller dölja det på fakturor under Inställningar → Försäljning och inköp → Fakturor.',
      )
      expect(statusWrites.at(-1)).toEqual({ status: 'pending' })
      expect(mockIngest).not.toHaveBeenCalled()
    })

    it('every other door (bulk, keys, agents): the same refusal closes the proposal as one to stage again', async () => {
      const { result, statusWrites } = await commitOnDisabledPayee({})

      expect(result).toMatchObject({
        status: 'rejected',
        auto_rejected: true,
        http_status: 409,
        code: 'CASH_ACCOUNT_DISABLED_PAYEE',
        data: { ledger_account: '1930' },
        operation_status: 'rejected',
      })
      expect(statusWrites.at(-1)).toMatchObject({
        status: 'rejected',
        rejection_category: 'failed',
        result_data: { auto_rejected: true, error_code: 'CASH_ACCOUNT_DISABLED_PAYEE', details: { ledger_account: '1930' } },
      })
      expect(mockIngest).not.toHaveBeenCalled()
    })
  })

  describe('ledger_account on a company card', () => {
    async function commitOnCard(card: unknown, params: Record<string, unknown> = {}) {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-7f3a' }, error: null }) // CAS claim
      enqueue({ data: card, error: null }) // the card on that ledger
      enqueue({ data: null, error: null }) // dispatcher's update
      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-10-01', amount: -349, description: 'Molnkontoret AB', currency: 'SEK', ledger_account: '2890', ...params }),
      )
      return { result, lookupEqs: findCalls('cash_accounts', 'eq') }
    }

    it('binds the row to the existing card and never creates an account', async () => {
      mockIngest.mockResolvedValueOnce(ingestResult() as never)
      const { result, lookupEqs } = await commitOnCard({ id: 'card-1', currency: 'SEK', enabled: true, name: 'Eurocard' })
      expect(result.status).toBe('committed')
      expect(ensureManualCashAccount).not.toHaveBeenCalled()
      expect(mockIngest.mock.calls.at(-1)?.[4]).toEqual({ settlementAccount: '2890', skipAutoCategorization: true })
      expect(lookupEqs).toContainEqual(['kind', 'card'])
    })

    it('refuses a card ledger no card of the company books on', async () => {
      const { result } = await commitOnCard(null)
      expect(result.status).not.toBe('committed')
      expect(ensureManualCashAccount).not.toHaveBeenCalled()
      expect(mockIngest).not.toHaveBeenCalled()
    })
  })

  // crm#1171: a row staged without ledger_account was stored with
  // cash_account_id NULL, while every bank-feed and bank-file row is bound.
  // Ingest binds a batch by its settlement account's ledger number.
  describe('without ledger_account: the default account in the row currency (crm#1171)', () => {
    const CONNECTION_ID = '5f0c1f0e-6a3b-4d0c-9b1e-2f6f3a7c8d21'

    async function commitWith(cashAccounts: { data: unknown; error: unknown }, params: Record<string, unknown> = {}) {
      mockIngest.mockResolvedValueOnce(ingestResult() as never)
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-7f3a' }, error: null }) // CAS claim
      if (params.bank_connection_id) enqueue({ data: { id: params.bank_connection_id }, error: null }) // the connection is the company's
      enqueue(cashAccounts) // default cash account lookup
      enqueue({ data: null, error: null }) // dispatcher's update
      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-10-01', amount: -99, description: 'Kortköp', currency: 'SEK', ...params }),
      )
      const options = mockIngest.mock.calls.at(-1)?.[4]
      return { result, settlementAccount: options?.settlementAccount, lookupEqs: findCalls('cash_accounts', 'eq') }
    }

    it('settles on the only enabled account in that currency', async () => {
      const { result, settlementAccount } = await commitWith({
        data: [{ id: 'ca-1935', ledger_account: '1935', is_primary: false, bank_connection_id: null }],
        error: null,
      })
      expect(result.status).toBe('committed')
      expect(settlementAccount).toBe('1935')
      expect(result.data).toMatchObject({ transaction_id: 'tx-42', cash_account_id: 'ca-1935' })
    })

    it('settles on the primary when the company has several enabled accounts in that currency', async () => {
      const { result, settlementAccount, lookupEqs } = await commitWith({
        data: [
          { id: 'ca-1686', ledger_account: '1686', is_primary: false, bank_connection_id: null },
          { id: 'ca-1930', ledger_account: '1930', is_primary: true, bank_connection_id: 'bc-1' },
        ],
        error: null,
      })
      expect(result.status).toBe('committed')
      expect(settlementAccount).toBe('1930')
      expect(result.data).toMatchObject({ cash_account_id: 'ca-1930' })
      // Only the company's own enabled accounts in the row's currency.
      expect(lookupEqs).toEqual([['company_id', 'company-1'], ['enabled', true], ['kind', 'bank'], ['currency', 'SEK']])
    })

    it('settles only on an account of the given bank connection, never another bank', async () => {
      const bound = await commitWith(
        {
          data: [
            { id: 'ca-primary', ledger_account: '1930', is_primary: true, bank_connection_id: 'bc-1' },
            { id: 'ca-other-bank', ledger_account: '1931', is_primary: false, bank_connection_id: CONNECTION_ID },
          ],
          error: null,
        },
        { bank_connection_id: CONNECTION_ID },
      )
      expect(bound.settlementAccount).toBe('1931')

      const ambiguous = await commitWith(
        {
          data: [
            { id: 'ca-primary', ledger_account: '1930', is_primary: true, bank_connection_id: 'bc-1' },
            { id: 'ca-a', ledger_account: '1931', is_primary: false, bank_connection_id: CONNECTION_ID },
            { id: 'ca-b', ledger_account: '1932', is_primary: false, bank_connection_id: CONNECTION_ID },
          ],
          error: null,
        },
        { bank_connection_id: CONNECTION_ID },
      )
      expect(ambiguous.result.status).toBe('committed')
      expect(ambiguous.settlementAccount).toBeUndefined()
      expect(ambiguous.result.data).toMatchObject({ cash_account_id: null })
    })

    it.each([
      ['is not one of the company', CONNECTION_ID],
      ['is no id at all', 'nordea'],
    ])('refuses a bank connection that %s, storing nothing', async (_label, connectionId) => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-7f3a' }, error: null }) // CAS claim
      enqueue({ data: null, error: null }) // no such connection
      enqueue({ data: null, error: null }) // dispatcher's update
      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-10-01', amount: -129.5, description: 'AWS', currency: 'SEK', bank_connection_id: connectionId }),
      )
      expect(result).toMatchObject({
        http_status: 400,
        error: 'Bankkopplingen i förslaget finns inte i företaget, så transaktionen sparades inte.',
      })
      expect(mockIngest).not.toHaveBeenCalled()
      // Looked up within the company; what is no id is not looked up at all.
      expect(findCalls('bank_connections', 'eq')).toEqual(connectionId === CONNECTION_ID ? [['id', CONNECTION_ID], ['company_id', 'company-1']] : [])
    })

    it('keeps the proposal for another approval when the bank connection cannot be read', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: { id: 'op-7f3a' }, error: null }) // CAS claim
      enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
      enqueue({ data: null, error: null }) // dispatcher's update
      const result = await commitPendingOperation(
        supabase as never,
        'user-1',
        'company-1',
        makePendingOp({ date: '2026-10-01', amount: -129.5, description: 'AWS', currency: 'SEK', bank_connection_id: CONNECTION_ID }),
      )
      expect(result).toMatchObject({ http_status: 503, operation_status: 'pending' })
      expect(findCalls('pending_operations', 'update').at(-1)).toEqual([{ status: 'pending' }])
      expect(mockIngest).not.toHaveBeenCalled()
    })

    it('leaves the row unassigned, and still stores it, when the lookup fails', async () => {
      const { result, settlementAccount } = await commitWith({ data: null, error: { message: 'timeout' } })
      expect(result.status).toBe('committed')
      expect(settlementAccount).toBeUndefined()
    })
  })

  it('409 TX_CREATE_DUPLICATE naming the stored row when ingest finds the movement already stored', async () => {
    mockIngest.mockResolvedValueOnce(
      ingestResult({
        imported: 0,
        duplicates: 1,
        transaction_ids: [],
        skipped: [
          {
            external_id: 'mcp:op-7f3a',
            reason: 'content_match_unbooked',
            matched_external_id: 'eb-123',
            matched_transaction_id: 'tx-feed-9',
          },
        ],
      }) as never,
    )

    const result = await commitPendingOperation(
      claimedSupabase() as never,
      'user-1',
      'company-1',
      makePendingOp({ date: '2026-10-01', amount: -129.5, description: 'AWS', currency: 'SEK' }),
    )

    expect(result.status).toBe('rejected')
    expect(result.http_status).toBe(409)
    expect(result.code).toBe('TX_CREATE_DUPLICATE')
    expect(result.error).toMatch(/tx-feed-9/)
  })

  it('keeps refusing a foreign row whose rate cannot be had, before any kassakonto or ingest', async () => {
    vi.mocked(fetchExchangeRate).mockResolvedValueOnce(null)

    const result = await commitPendingOperation(
      claimedSupabase(null) as never,
      'user-1',
      'company-1',
      makePendingOp({ date: '2026-10-01', amount: -50, description: 'Wise card', currency: 'USD', ledger_account: '1935' }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(400)
    expect(result.error).toMatch(/1 USD = 1 SEK/)
    expect(ensureManualCashAccount).not.toHaveBeenCalled()
    expect(mockIngest).not.toHaveBeenCalled()
  })

  it('a foreign row with a rate goes to ingest, which reads the cached rate', async () => {
    vi.mocked(fetchExchangeRate).mockResolvedValueOnce({ currency: 'USD', rate: 10.5, date: '2026-10-01' } as never)
    mockIngest.mockResolvedValueOnce(ingestResult() as never)

    const result = await commitPendingOperation(
      claimedSupabase() as never,
      'user-1',
      'company-1',
      makePendingOp({ date: '2026-10-01', amount: 1500, description: 'Stripe payout', currency: 'USD' }),
    )

    expect(result.status).toBe('committed')
    expect(mockIngest.mock.calls[0][3][0]).toMatchObject({ amount: 1500, currency: 'USD' })
  })

  it('500 without the database message when ingest could not insert the row', async () => {
    mockIngest.mockResolvedValueOnce(
      ingestResult({ imported: 0, errors: 1, transaction_ids: [], first_error: { message: 'insert failed', code: 'XX000' } }) as never,
    )

    const result = await commitPendingOperation(
      claimedSupabase() as never,
      'user-1',
      'company-1',
      makePendingOp({ date: '2026-10-01', amount: 1, description: 'x', currency: 'SEK' }),
    )

    expect(result.status).toBe('failed')
    expect(result.http_status).toBe(500)
    expect(JSON.stringify(result)).not.toContain('insert failed')
  })
})
