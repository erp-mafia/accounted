/**
 * One staged reconciliation_match as its approval meets it
 * (lib/reconciliation/approval-batch.ts): the batch one approval links in
 * time, and which staged pairs stand linked after an approval that was cut
 * off. The reads run against real Postgres in
 * tests/pg/reconciliation-match-interrupted-approval.pg.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { oneApprovalBatch, readStagedPairsLinked, stagedMatchPairs } from '../approval-batch'
import { MAX_LINK_REQUEST_PAIRS } from '../limits'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => id(from + i))
const oneToOne = (n: number) => ({ external_ids: [id(n)], journal_entry_ids: [id(100_000 + n)] })

const COMPANY = 'company-1'
const BANK = `bank:${id(999_999)}`

beforeEach(() => {
  vi.clearAllMocks()
})

describe('oneApprovalBatch', () => {
  it('holds at most the links explicit pairs are capped at, and leaves the rest for the next call', () => {
    const pairs = Array.from({ length: MAX_LINK_REQUEST_PAIRS + 50 }, (_, i) => oneToOne(i))

    const { batch, left } = oneApprovalBatch(pairs)

    expect(batch).toEqual(pairs.slice(0, MAX_LINK_REQUEST_PAIRS))
    expect(left).toEqual(pairs.slice(MAX_LINK_REQUEST_PAIRS))
  })

  it('counts every row of an N:1 pair, since each is its own link, and never divides a pair', () => {
    // Three rows on one verifikat per pair: 66 pairs are 198 links, a 67th is 201.
    const pairs = Array.from({ length: 80 }, (_, i) => ({ external_ids: rows(i * 3, 3), journal_entry_ids: [id(100_000 + i)] }))

    const { batch, left } = oneApprovalBatch(pairs)

    expect(batch).toHaveLength(66)
    expect(left).toHaveLength(14)
    expect(left[0]).toBe(pairs[66])
  })

  it('counts a pair of verifikat settled against each other as one link', () => {
    const settlement = { external_ids: [], journal_entry_ids: [id(1), id(2)] }
    const pairs = [...Array.from({ length: MAX_LINK_REQUEST_PAIRS - 1 }, (_, i) => oneToOne(i + 10)), settlement, oneToOne(5)]

    const { batch, left } = oneApprovalBatch(pairs)

    expect(batch).toHaveLength(MAX_LINK_REQUEST_PAIRS)
    expect(batch.at(-1)).toBe(settlement)
    expect(left).toEqual([oneToOne(5)])
  })

  it('takes the first pair even when it alone is over the cap, so every call moves forward', () => {
    const big = { external_ids: rows(0, 5), journal_entry_ids: [id(100_000)] }

    expect(oneApprovalBatch([big, oneToOne(9)], 3)).toEqual({ batch: [big], left: [oneToOne(9)] })
  })

  it('keeps a batch under the cap whole', () => {
    const pairs = [oneToOne(1), oneToOne(2)]
    expect(oneApprovalBatch(pairs)).toEqual({ batch: pairs, left: [] })
  })
})

describe('stagedMatchPairs', () => {
  it('reads the pairs the tool stages, a pair of verifikat without rows included', () => {
    expect(stagedMatchPairs([oneToOne(1), { journal_entry_ids: [id(2), id(3)] }])).toEqual([
      oneToOne(1),
      { external_ids: [], journal_entry_ids: [id(2), id(3)] },
    ])
  })

  it('says nothing about params that are not staged pairs', () => {
    expect(stagedMatchPairs(undefined)).toBeNull()
    expect(stagedMatchPairs([])).toBeNull()
    expect(stagedMatchPairs([{ external_ids: [id(1)] }])).toBeNull()
    expect(stagedMatchPairs([{ external_ids: ['not-an-id'], journal_entry_ids: [id(2)] }])).toBeNull()
  })
})

describe('readStagedPairsLinked', () => {
  it('bank: a pointer or a bank_line link to one of the pair\'s verifikat links a row; an N:1 pair stands linked only whole', async () => {
    const pairs = [
      oneToOne(1), // pointer: linked
      { external_ids: [id(2)], journal_entry_ids: [id(200), id(201)] }, // split: bank_line links
      oneToOne(3), // pointer to another verifikat: not as staged
      { external_ids: [id(4), id(5)], journal_entry_ids: [id(400)] }, // N:1, one row of two linked
      oneToOne(6), // open
    ]
    const queue = createQueuedMockSupabase()
    // transactions: the rows' pointers
    queue.enqueue({
      data: [
        { id: id(1), journal_entry_id: id(100_001) },
        { id: id(2), journal_entry_id: null },
        { id: id(3), journal_entry_id: id(77) },
        { id: id(4), journal_entry_id: id(400) },
        { id: id(5), journal_entry_id: null },
        { id: id(6), journal_entry_id: null },
      ],
    })
    // transaction_voucher_links: the split's slices
    queue.enqueue({
      data: [
        { id: id(9001), transaction_id: id(2), journal_entry_id: id(200) },
        { id: id(9002), transaction_id: id(2), journal_entry_id: id(201) },
      ],
    })

    const result = await readStagedPairsLinked(queue.supabase as never, COMPANY, BANK, pairs)

    expect(result).toEqual({ linked: [true, true, false, false, false], any: true })
    expect(queue.findCall('transactions', 'eq')).toEqual(['company_id', COMPANY])
    expect(queue.findCall('transaction_voucher_links', 'eq')).toEqual(['company_id', COMPANY])
    // No pair without rows: no settlement is read.
    expect(queue.findCall('account_reconciliation_settlements', 'select')).toBeUndefined()
  })

  it('skattekonto: the row\'s pointer to one of the pair\'s verifikat, a 1:N split by its primary', async () => {
    const queue = createQueuedMockSupabase()
    queue.enqueue({
      data: [
        { id: id(1), journal_entry_id: id(100_001) },
        { id: id(2), journal_entry_id: id(201) },
        { id: id(3), journal_entry_id: null },
      ],
    })

    const result = await readStagedPairsLinked(queue.supabase as never, COMPANY, 'skattekonto', [
      oneToOne(1),
      { external_ids: [id(2)], journal_entry_ids: [id(200), id(201)] },
      oneToOne(3),
    ])

    expect(result).toEqual({ linked: [true, true, false], any: true })
    expect(queue.findCall('skattekonto_transactions', 'in')).toEqual(['id', [id(1), id(2), id(3)]])
    expect(queue.findCall('transaction_voucher_links', 'select')).toBeUndefined()
  })

  it('verifikat settled against each other stand linked when one live settlement holds them all', async () => {
    const queue = createQueuedMockSupabase()
    // No outside row in the batch: the settlements are the only read.
    queue.enqueue({
      data: [
        { settlement_id: id(50), journal_entry_id: id(1) },
        { settlement_id: id(50), journal_entry_id: id(2) },
        { settlement_id: id(51), journal_entry_id: id(3) },
      ],
    })

    const result = await readStagedPairsLinked(queue.supabase as never, COMPANY, BANK, [
      { external_ids: [], journal_entry_ids: [id(1), id(2)] },
      { external_ids: [], journal_entry_ids: [id(3), id(4)] },
    ])

    expect(result).toEqual({ linked: [true, false], any: true })
    expect(queue.findCall('account_reconciliation_settlements', 'is')).toEqual(['undone_at', null])
  })

  it('nothing linked: no pair stands and nothing posted', async () => {
    const queue = createQueuedMockSupabase()
    queue.enqueue({ data: [{ id: id(1), journal_entry_id: null }] })
    queue.enqueue({ data: [] })

    expect(await readStagedPairsLinked(queue.supabase as never, COMPANY, BANK, [oneToOne(1)])).toEqual({
      linked: [false],
      any: false,
    })
  })

  it('throws on a failed read, so an unread link is never taken for a missing one', async () => {
    const queue = createQueuedMockSupabase()
    queue.enqueue({ error: { message: 'connection reset' } })

    await expect(readStagedPairsLinked(queue.supabase as never, COMPANY, BANK, [oneToOne(1)])).rejects.toThrow(
      /transactions read failed: connection reset/,
    )
  })

  it('reads nothing for an account key the links do not exist on', async () => {
    const queue = createQueuedMockSupabase()

    expect(await readStagedPairsLinked(queue.supabase as never, COMPANY, 'manual:2440', [oneToOne(1)])).toBeNull()
    expect(queue.supabase.from).not.toHaveBeenCalled()
  })
})
