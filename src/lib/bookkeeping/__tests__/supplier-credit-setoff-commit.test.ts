/**
 * commitSupplierCreditSetoff(): the engine door that posts a supplier credit
 * set-off and settles the credit and every invoice against it in one database
 * transaction (commit_supplier_credit_setoff, migration 20261228112000).
 *
 * What the database guarantees is pinned against real Postgres in
 * tests/pg/commit-supplier-credit-setoff.pg.test.ts. These tests pin the
 * engine's side: what it sends, that a draft is never stranded, that a
 * refused invoice is an answer, and that a lost answer is answered as what
 * the database did.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import type { JournalEntry } from '@/types'

const emit = vi.fn().mockResolvedValue([])
vi.mock('@/lib/events', () => ({ eventBus: { emit: (...args: unknown[]) => emit(...args) } }))

const { commitSupplierCreditSetoff } = await import('../engine')
const { BookkeepingDatabaseError } = await import('../errors')
const { runWithActor } = await import('../actor-context-node')

const RPC = 'rpc:commit_supplier_credit_setoff'
const DRAFT = { id: 'draft-1', company_id: 'co-1', status: 'draft', voucher_series: 'A', voucher_number: 0, lines: [] } as unknown as JournalEntry
const POSTED = { ...DRAFT, status: 'posted', voucher_number: 12 }
const LINKS = [
  { supplierInvoiceId: 'cre-1', amount: 480, remainingAfter: -20 },
  { supplierInvoiceId: 'inv-1', amount: 480, remainingAfter: 770 },
]

const commit = (mock: ReturnType<typeof createTableMockSupabase>) =>
  commitSupplierCreditSetoff(mock.supabase as never, 'co-1', 'user-1', DRAFT, LINKS)
/** The cancel of a draft: status cancelled, only while it is still a draft. */
const cancels = (mock: ReturnType<typeof createTableMockSupabase>) => mock.payloads('journal_entries', 'update')

beforeEach(() => {
  vi.clearAllMocks()
})

describe('commitSupplierCreditSetoff', () => {
  it('sends the draft and what it settles to the one function, then announces the verifikat', async () => {
    const mock = createTableMockSupabase({ [RPC]: { data: { ok: true, voucher_number: 12 } }, journal_entries: { data: POSTED } })
    expect(await runWithActor({ type: 'user', label: 'Anna' }, () => commit(mock))).toEqual({ outcome: 'posted', entry: POSTED })
    expect(mock.payloads(RPC, 'rpc')).toEqual([
      {
        p_company_id: 'co-1',
        p_user_id: 'user-1',
        p_entry_id: 'draft-1',
        p_links: [
          { supplier_invoice_id: 'cre-1', amount: 480, remaining_after: -20 },
          { supplier_invoice_id: 'inv-1', amount: 480, remaining_after: 770 },
        ],
        p_commit_method: 'user_accept',
        p_actor_type: 'user',
        p_actor_label: 'Anna',
      },
    ])
    expect(cancels(mock)).toEqual([])
    expect(emit).toHaveBeenCalledWith({ type: 'journal_entry.committed', payload: { entry: POSTED, userId: 'user-1', companyId: 'co-1' } })
  })

  it('an invoice that cannot be settled any more is an answer: the draft is cancelled', async () => {
    const mock = createTableMockSupabase({
      [RPC]: { data: { ok: false, code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID', supplier_invoice_id: 'inv-1', details: { status: 'paid' } } },
    })
    expect(await commit(mock)).toEqual({
      outcome: 'refused',
      code: 'LINK_SI_VOUCHER_INVOICE_FULLY_PAID',
      supplierInvoiceId: 'inv-1',
      details: { status: 'paid' },
    })
    expect(cancels(mock)).toEqual([{ status: 'cancelled' }])
    expect(emit).not.toHaveBeenCalled()
  })

  it('a refusal by the database throws, and the draft is cancelled', async () => {
    const mock = createTableMockSupabase({
      [RPC]: { error: { code: 'P0001', message: 'Cannot write to a locked/closed fiscal period' } },
      journal_entries: { data: { ...DRAFT, status: 'cancelled' } },
    })
    await expect(commit(mock)).rejects.toBeInstanceOf(BookkeepingDatabaseError)
    expect(cancels(mock)).toEqual([{ status: 'cancelled' }])
    expect(emit).not.toHaveBeenCalled()
  })

  it('a lost answer is answered as what the database did', async () => {
    const mock = createTableMockSupabase({ [RPC]: { error: { message: 'TypeError: fetch failed' } }, journal_entries: { data: POSTED } })
    expect(await commit(mock)).toEqual({ outcome: 'posted', entry: POSTED })
    expect(emit).toHaveBeenCalledTimes(1)
  })
})
