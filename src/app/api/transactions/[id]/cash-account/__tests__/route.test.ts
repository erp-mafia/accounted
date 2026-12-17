import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  parseJsonResponse,
  createMockRouteParams,
  createQueuedMockSupabase,
  makeTransaction,
} from '@/tests/helpers'

const { supabase: mockSupabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(mockSupabase),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))

// PATCH goes through withRouteContext → requireAuth.
vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(),
}))

vi.mock('@/lib/sandbox/guard', () => ({
  guardSandbox: vi.fn(),
}))

import { PATCH } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'
import { guardSandbox } from '@/lib/sandbox/guard'
import { NextResponse } from 'next/server'

describe('PATCH /api/transactions/[id]/cash-account (move cash account)', () => {
  const mockUser = { id: 'user-1', email: 'test@test.se' }

  function patchReq(body: unknown) {
    return new Request('http://localhost/api/transactions/tx-1/cash-account', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  /** A movable staging row: unbooked, unmatched. */
  function movableTx(overrides: Record<string, unknown> = {}) {
    return makeTransaction({
      id: 'tx-1',
      journal_entry_id: null,
      invoice_id: null,
      supplier_invoice_id: null,
      cash_account_id: 'ca-1',
      currency: 'SEK',
      ...overrides,
    })
  }

  const targetAccount = { id: 'ca-2', ledger_account: '1931', currency: 'SEK' }

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    vi.mocked(requireAuth).mockResolvedValue({
      user: mockUser as never,
      supabase: mockSupabase as never,
      error: null,
    })
    vi.mocked(guardSandbox).mockResolvedValue(null)
  })

  it('returns 401 when not authenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null as never,
      supabase: mockSupabase as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(401)
  })

  it.each(['4000', '193', '19301', 'abcd', ''])(
    'returns 400 for a non-19xx account_number (%s)',
    async (accountNumber) => {
      const res = await PATCH(
        patchReq({ account_number: accountNumber }),
        createMockRouteParams({ id: 'tx-1' }),
      )
      const { status } = await parseJsonResponse(res)
      expect(status).toBe(400)
    },
  )

  it('returns 400 when account_number is missing', async () => {
    const res = await PATCH(patchReq({}), createMockRouteParams({ id: 'tx-1' }))
    const { status } = await parseJsonResponse(res)
    expect(status).toBe(400)
  })

  it('returns 404 when the transaction is not found', async () => {
    enqueue({ data: null, error: { message: 'Not found' } }) // tx fetch

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(404)
    expect(body.error.code).toBe('TX_CATEGORIZE_TX_NOT_FOUND')
  })

  it('returns 409 when the transaction is booked (journal_entry_id set)', async () => {
    enqueue({ data: movableTx({ journal_entry_id: 'je-1' }), error: null }) // tx fetch

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_MOVE_BOOKED')
  })

  it('returns 409 when matched to an invoice even if journal_entry_id is null', async () => {
    enqueue({ data: movableTx({ invoice_id: 'inv-1' }), error: null }) // tx fetch

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_MOVE_BOOKED')
  })

  it('returns 409 when matched to a supplier invoice even if journal_entry_id is null', async () => {
    enqueue({ data: movableTx({ supplier_invoice_id: 'si-1' }), error: null }) // tx fetch

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_MOVE_BOOKED')
  })

  it('returns 409 when anchored via transaction_voucher_links (bulk-book N>1)', async () => {
    enqueue({ data: movableTx(), error: null }) // tx fetch passes the field gate
    enqueue({ data: [{ transaction_id: 'tx-1' }], error: null }) // tvl pre-check hits

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_MOVE_BOOKED')
  })

  it('returns 404 when the account is not one of the company cash accounts', async () => {
    enqueue({ data: movableTx(), error: null }) // tx fetch
    enqueue({ data: [], error: null }) // tvl pre-check clean
    enqueue({ data: null, error: null }) // cash account lookup misses

    const res = await PATCH(patchReq({ account_number: '1959' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(404)
    expect(body.error.code).toBe('TRANSACTION_MOVE_UNKNOWN_ACCOUNT')
  })

  it('returns 400 when the transaction currency does not match the target account', async () => {
    enqueue({ data: movableTx({ currency: 'EUR' }), error: null }) // tx fetch
    enqueue({ data: [], error: null }) // tvl pre-check clean
    enqueue({ data: targetAccount, error: null }) // SEK account

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_MOVE_CURRENCY_MISMATCH')
  })

  it('returns 400 when a card row would move to a bank account (the sign would be wrong)', async () => {
    enqueue({ data: { ...movableTx(), cash_accounts: { kind: 'card' } }, error: null }) // tx on a card
    enqueue({ data: [], error: null }) // tvl pre-check clean
    enqueue({ data: { ...targetAccount, kind: 'bank' }, error: null })

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_MOVE_KIND_MISMATCH')
    expect(findCalls('transactions', 'update')).toHaveLength(0)
  })

  it('returns 400 when a bank row would move to a company card', async () => {
    enqueue({ data: { ...movableTx(), cash_accounts: { kind: 'bank' } }, error: null })
    enqueue({ data: [], error: null })
    enqueue({ data: { id: 'card-1', ledger_account: '2890', currency: 'SEK', kind: 'card' }, error: null })

    const res = await PATCH(patchReq({ account_number: '2890' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(400)
    expect(body.error.code).toBe('TRANSACTION_MOVE_KIND_MISMATCH')
  })

  it('returns 400 for a ledger that is neither a bank nor a card account', async () => {
    const res = await PATCH(patchReq({ account_number: '2893' }), createMockRouteParams({ id: 'tx-1' }))
    expect(res.status).toBe(400)
  })

  it('moves a movable transaction to the target account', async () => {
    enqueue({ data: movableTx(), error: null }) // tx fetch
    enqueue({ data: [], error: null }) // tvl pre-check clean
    enqueue({ data: targetAccount, error: null }) // account lookup
    enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null }) // update

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ data: { id: string; cash_account_id: string } }>(res)
    expect(status).toBe(200)
    expect(body.data).toEqual({ id: 'tx-1', cash_account_id: 'ca-2' })
  })

  // desk crm#59: an account the company turned off as unused must not collect
  // open rows out of sight. The disable guard refuses that state; this route
  // was a way around it for any API caller naming the ledger.
  describe('a disabled target account', () => {
    it('turns a disabled account no bank connection holds back on before the move', async () => {
      enqueue({ data: movableTx(), error: null }) // tx fetch
      enqueue({ data: [], error: null }) // tvl pre-check clean
      enqueue({ data: { ...targetAccount, enabled: false, bank_connection_id: null }, error: null })
      enqueue({ data: [{ id: 'ca-2' }], error: null }) // re-enable matched the row
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null }) // move

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
      expect(findCalls('cash_accounts', 'update')).toEqual([[{ enabled: true }]])
      expect(findCalls('cash_accounts', 'is')).toContainEqual(['bank_connection_id', null])
    })

    it('leaves a disabled account a bank connection holds alone', async () => {
      enqueue({ data: movableTx(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: { ...targetAccount, enabled: false, bank_connection_id: 'conn-1' }, error: null })
      enqueue({ data: [{ id: 'conn-1', status: 'active' }], error: null })
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null })

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
      expect(findCalls('cash_accounts', 'update')).toHaveLength(0)
    })

    it('answers 409 and moves nothing when the disabled target is an invoice payee', async () => {
      enqueue({ data: movableTx(), error: null })
      enqueue({ data: [], error: null })
      enqueue({
        data: { ...targetAccount, enabled: false, bank_connection_id: null, invoice_payee: true },
        error: null,
      })

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
      expect(status).toBe(409)
      expect(body.error.code).toBe('CASH_ACCOUNT_DISABLED_PAYEE')
      expect(findCalls('cash_accounts', 'update')).toHaveLength(0)
      expect(findCalls('transactions', 'update')).toHaveLength(0)
    })

    it('moves nothing when the re-enable matches no row (a bank connection claimed the account)', async () => {
      enqueue({ data: movableTx(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: { ...targetAccount, enabled: false, bank_connection_id: null }, error: null })
      enqueue({ data: [], error: null }) // guarded UPDATE matched nothing

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(findCalls('transactions', 'update')).toHaveLength(0)
    })

    it('moves nothing when the re-enable fails', async () => {
      enqueue({ data: movableTx(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: { ...targetAccount, enabled: false, bank_connection_id: null }, error: null })
      enqueue({ data: null, error: { message: 'rls denied' } }) // re-enable fails

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBeGreaterThanOrEqual(500)
      expect(findCalls('transactions', 'update')).toHaveLength(0)
    })
  })

  // crm#1498: a company moved its företagskonto's bank rows onto the 1930 row
  // of its second account, then swapped the two accounts' ledger accounts in
  // the bank picker. The moved rows stayed with the other account and booked
  // on 1935. A bank-feed row belongs to the account it was fetched from.
  describe('a bank-feed row onto another bank account', () => {
    const OWN = 'SE1250000000012345678901'
    const OTHER = 'SE9850000000098765432109'
    const feedRow = () => movableTx({ external_id: `eb_${OWN}_2026-10-01_-39900_0` })
    const otherAccount = { ...targetAccount, ledger_account: '1930', iban: OTHER }

    it('answers 409 naming the row\'s own account and moves nothing', async () => {
      enqueue({ data: feedRow(), error: null }) // tx fetch
      enqueue({ data: [], error: null }) // tvl pre-check clean
      enqueue({ data: otherAccount, error: null }) // target: another IBAN
      enqueue({
        data: [
          { ledger_account: '1930', iban: OTHER, currency: 'SEK' },
          { ledger_account: '1935', iban: 'SE12 5000 0000 0123 4567 8901', currency: 'SEK' },
        ],
        error: null,
      }) // the company's accounts with an IBAN

      const res = await PATCH(patchReq({ account_number: '1930' }), createMockRouteParams({ id: 'tx-1' }))
      const { status, body } = await parseJsonResponse<{
        error: { code: string; message: string; details?: Record<string, unknown> }
      }>(res)
      expect(status).toBe(409)
      expect(body.error.code).toBe('TRANSACTION_MOVE_OTHER_BANK_ACCOUNT')
      expect(body.error.message).toContain('8901')
      expect(body.error.message).toContain('1935')
      expect(body.error.details).toMatchObject({ origin_ledger_account: '1935', origin_iban_last4: '8901' })
      expect(findCalls('transactions', 'update')).toHaveLength(0)
    })

    it('moves the row back onto its own account without reading the other accounts', async () => {
      enqueue({ data: feedRow(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: { ...targetAccount, ledger_account: '1930', iban: OWN }, error: null })
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null }) // move

      const res = await PATCH(patchReq({ account_number: '1930' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
      expect(findCalls('transactions', 'update')).toEqual([[{ cash_account_id: 'ca-2' }]])
    })

    it('moves the row onto an account without an IBAN (a manual or seeded row)', async () => {
      enqueue({ data: feedRow(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: { ...targetAccount, iban: null }, error: null })
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null })

      const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
    })

    it('moves the row when its own account is not one of the company\'s cash accounts', async () => {
      enqueue({ data: feedRow(), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: otherAccount, error: null })
      enqueue({ data: [{ ledger_account: '1930', iban: OTHER, currency: 'SEK' }], error: null })
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null })

      const res = await PATCH(patchReq({ account_number: '1930' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
    })

    it('moves a bank-file row (no feed origin) as before', async () => {
      enqueue({ data: movableTx({ external_id: 'seb_2026-10-01_-399_0' }), error: null })
      enqueue({ data: [], error: null })
      enqueue({ data: otherAccount, error: null })
      enqueue({ data: { id: 'tx-1', cash_account_id: 'ca-2' }, error: null })

      const res = await PATCH(patchReq({ account_number: '1930' }), createMockRouteParams({ id: 'tx-1' }))
      expect(res.status).toBe(200)
    })
  })

  it('returns 409 when the row is booked between read and write (optimistic-lock miss)', async () => {
    enqueue({ data: movableTx(), error: null }) // tx fetch passes the read gate
    enqueue({ data: [], error: null }) // tvl pre-check clean
    enqueue({ data: targetAccount, error: null }) // account lookup
    enqueue({ data: null, error: null }) // UPDATE affects 0 rows (gate re-assert failed)

    const res = await PATCH(patchReq({ account_number: '1931' }), createMockRouteParams({ id: 'tx-1' }))
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(res)
    expect(status).toBe(409)
    expect(body.error.code).toBe('TRANSACTION_MOVE_BOOKED')
  })
})
