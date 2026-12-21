/**
 * proposeOwnTransfers: the transfer between own accounts that each open row
 * is one side of, as proposeForTransactions proposes it, for a reader that
 * needs only that answer (Kvittojakten's worklist). What matters: only open
 * rows are asked about, money a clearing proposal knows is no transfer, and
 * a failed read of the rows throws instead of answering "no transfer".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import { accountProposal, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { ownTransferProposal } from '../own-transfer'

const { loadTransfers, clearingPropose } = vi.hoisted(() => ({
  loadTransfers: vi.fn(),
  clearingPropose: vi.fn(),
}))
vi.mock('../own-transfer', async (importActual) => ({
  ...(await importActual<typeof import('../own-transfer')>()),
  loadOwnTransferProposals: loadTransfers,
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({
  CLEARING_PROPOSERS: [{ id: 'fake', module: 'pos', propose: clearingPropose }],
}))

import { proposeOwnTransfers } from '../propose'

const COMPANY_ID = 'company-1'

const out1930 = makeTransaction({ id: 'tx-out', amount: -537.73, date: '2026-03-14', cash_account_id: 'cash-1930', description: 'Income sorter' })
const in1940 = makeTransaction({ id: 'tx-in', amount: 537.73, date: '2026-03-14', cash_account_id: 'cash-1940', description: 'Income sorter' })
const payout = makeTransaction({ id: 'tx-payout', amount: -1200, date: '2026-03-14', cash_account_id: 'cash-1930' })

const account1940 = { ledger: '1940', name: 'Sparkonto' }
const transferOf = (tx: typeof out1930, partner: typeof in1940): BookingProposal => ownTransferProposal(tx, partner, account1940)

const clearing = (): BookingProposal => ({
  ...accountProposal({
    id: 'clearing:pos:swish',
    source: 'clearing',
    account: '1686',
    label: 'Swish från kassan',
    category: 'income_other',
    vat_treatment: 'exempt',
    amount: 1200,
    confidence: 0.9,
  }),
  requires_review: true,
})

beforeEach(() => {
  vi.clearAllMocks()
  clearingPropose.mockResolvedValue(new Map())
})

describe('proposeOwnTransfers', () => {
  it('answers the other side of each open row that is one side of a transfer', async () => {
    const { supabase, calls } = createTableMockSupabase({ open_bank_rows: { data: [out1930], error: null } })
    loadTransfers.mockResolvedValue(new Map([['tx-out', transferOf(out1930, in1940)]]))

    const pairs = await proposeOwnTransfers(supabase as never, COMPANY_ID, ['tx-out'])

    expect(pairs.get('tx-out')).toEqual({ transaction_id: 'tx-in', date: '2026-03-14', account: '1940', account_name: 'Sparkonto', way: 'to' })
    // The rows are read as open bank rows of this company, and only those go on to the pairing.
    expect(calls.filter((c) => c.table === 'open_bank_rows' && c.method === 'eq')).toEqual([
      { table: 'open_bank_rows', method: 'eq', args: ['company_id', COMPANY_ID] },
    ])
    expect(loadTransfers.mock.calls[0][2].map((r: { id: string }) => r.id)).toEqual(['tx-out'])
  })

  it('reads nothing for no rows, and pairs nothing for a row no longer open', async () => {
    const { supabase, calls } = createTableMockSupabase({ open_bank_rows: { data: [], error: null } })
    expect((await proposeOwnTransfers(supabase as never, COMPANY_ID, [])).size).toBe(0)
    expect(calls).toEqual([])

    expect((await proposeOwnTransfers(supabase as never, COMPANY_ID, ['tx-booked'])).size).toBe(0)
    expect(loadTransfers).not.toHaveBeenCalled()
  })

  it('leaves out money a clearing proposal knows, on either row', async () => {
    // 1 200 kr in on 1940 is money the till already booked onto a clearing
    // account; the 1 200 kr out on 1930 is then no transfer to it either.
    const payoutIn = makeTransaction({ id: 'tx-payout-in', amount: 1200, date: '2026-03-14', cash_account_id: 'cash-1940' })
    const { supabase } = createTableMockSupabase({ open_bank_rows: { data: [out1930, payout, payoutIn], error: null } })
    loadTransfers.mockResolvedValue(
      new Map([
        ['tx-out', transferOf(out1930, in1940)],
        ['tx-payout', transferOf(payout, payoutIn)],
        ['tx-payout-in', transferOf(payoutIn, payout)],
      ]),
    )
    clearingPropose.mockResolvedValue(new Map([['tx-payout-in', clearing()]]))

    const pairs = await proposeOwnTransfers(supabase as never, COMPANY_ID, ['tx-out', 'tx-payout', 'tx-payout-in'])

    expect([...pairs.keys()]).toEqual(['tx-out'])
  })

  it('throws when a clearing check fails, never answering "transfer" for money it may know', async () => {
    // Money in is what a clearing may know: the 537,73 kr on 1940.
    const { supabase } = createTableMockSupabase({ open_bank_rows: { data: [in1940], error: null } })
    loadTransfers.mockResolvedValue(new Map([['tx-in', transferOf(in1940, out1930)]]))
    clearingPropose.mockRejectedValue(new Error('webshop payouts read failed'))

    await expect(proposeOwnTransfers(supabase as never, COMPANY_ID, ['tx-in'])).rejects.toThrow('webshop payouts read failed')
    expect(clearingPropose).toHaveBeenCalled()
  })

  it('throws on a failed read of the rows, never answering "no transfer"', async () => {
    const { supabase } = createTableMockSupabase({ open_bank_rows: { data: null, error: { message: 'boom' } } })
    await expect(proposeOwnTransfers(supabase as never, COMPANY_ID, ['tx-out'])).rejects.toThrow('open rows read failed: boom')
  })
})
