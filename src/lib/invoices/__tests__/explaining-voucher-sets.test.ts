/**
 * Tests for detectExplainingVoucherSets, the batch form of the set detector
 * that the reconciliation view runs (#2293).
 *
 * The contract: one read of the unexplained legs over the union of the rows'
 * windows, and per row exactly the single detector's verdict
 * (exact öre sum of unlinked legs in the row's direction on the account,
 * within ±7 days, at most four vouchers); a voucher explains at most one row
 * per call; anything that cannot be judged fails open (no proposal).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { detectExplainingVoucherSets, type ExplainingSetBatchRow } from '../duplicate-payment-detection'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()

type Leg = {
  account_number: string
  debit_amount: number
  credit_amount: number
  journal_entry: {
    id: string
    entry_date: string
    description: string | null
    voucher_series: string
    voucher_number: number
    status: string
    source_type: string | null
    company_id: string
  }
}

function leg(opts: {
  id: string
  date: string
  debit?: number
  credit?: number
  account?: string
  source_type?: string | null
}): Leg {
  return {
    account_number: opts.account ?? '1930',
    debit_amount: opts.debit ?? 0,
    credit_amount: opts.credit ?? 0,
    journal_entry: {
      id: opts.id,
      entry_date: opts.date,
      description: `Voucher ${opts.id}`,
      voucher_series: opts.id[0],
      voucher_number: parseInt(opts.id.slice(1), 10) || 1,
      status: 'posted',
      source_type: opts.source_type === undefined ? 'invoice_paid' : opts.source_type,
      company_id: 'company-1',
    },
  }
}

/**
 * The answer of get_unexplained_bank_legs_json: the legs of the window's posted
 * verifikat on the account that nothing explains yet. The read's own rules
 * (scaffolding, the payment and bank-row anchors, the rows being explained)
 * are tested against Postgres in tests/pg/bank-reconciliation-facts.pg.test.ts;
 * here `explained` names the verifikat it leaves out.
 */
function enqueueScan(legs: Leg[], explained: string[] = []) {
  enqueue({
    data: legs
      .filter((l) => !explained.includes(l.journal_entry.id))
      .map((l) => ({
        journal_entry_id: l.journal_entry.id,
        entry_date: l.journal_entry.entry_date,
        description: l.journal_entry.description,
        voucher_series: l.journal_entry.voucher_series,
        voucher_number: l.journal_entry.voucher_number,
        status: l.journal_entry.status,
        source_type: l.journal_entry.source_type,
        account_number: l.account_number,
        debit_amount: l.debit_amount,
        credit_amount: l.credit_amount,
      })),
  })
}

const COMPANY = 'company-1'
const row = (id: string, date: string, amount: number) => ({ id, date, amount, currency: 'SEK' })

async function run(transactions: ExplainingSetBatchRow[]) {
  return detectExplainingVoucherSets(supabase as never, {
    companyId: COMPANY,
    bankAccountNumber: '1930',
    transactions,
  })
}

describe('detectExplainingVoucherSets', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('explains the Bankgirot aggregate with the two mark-paid vouchers in ONE scan', async () => {
    enqueueScan([
      leg({ id: 'A57', date: '2026-07-31', debit: 62500 }),
      leg({ id: 'A58', date: '2026-07-31', debit: 25750 }),
      leg({ id: 'A56', date: '2026-07-20', debit: 150 }),
    ])

    const sets = await run([row('tx-bg', '2026-07-31', 88250), row('tx-other', '2026-07-30', -999)])

    const set = sets.get('tx-bg')
    expect(set).toBeDefined()
    expect(set!.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A57', 'A58'])
    expect(set!.vouchers[0]).toMatchObject({ voucher_series: 'A', voucher_number: 57, voucher_label: 'A57' })
    expect(set!.same_date).toBe(true)
    expect(set!.total).toBe(88250)
    expect(sets.has('tx-other')).toBe(false)
    // One read for the whole batch, never per row: the union of the rows'
    // ±7-day windows on the account, the rows themselves named.
    expect(supabase.from).not.toHaveBeenCalled()
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
    expect(supabase.rpc).toHaveBeenCalledWith('get_unexplained_bank_legs_json', {
      p_company_id: COMPANY,
      p_account_number: '1930',
      p_low: '2026-07-23',
      p_high: '2026-08-07',
      p_own_transaction_ids: ['tx-bg', 'tx-other'],
    })
  })

  it('returns nothing when no set of vouchers sums exactly to a row', async () => {
    enqueueScan([leg({ id: 'A1', date: '2026-07-31', debit: 62500 }), leg({ id: 'A2', date: '2026-07-31', debit: 25000 })])

    const sets = await run([row('tx-bg', '2026-07-31', 88250)])

    expect(sets.size).toBe(0)
  })

  it('sums only legs in the row direction and inside the row window', async () => {
    enqueueScan([
      // Right amount, wrong direction (a credit cannot explain money in).
      leg({ id: 'A1', date: '2026-07-31', credit: 62500 }),
      leg({ id: 'A2', date: '2026-07-31', debit: 25750 }),
      // Right amount, eight days off: outside this row's ±7-day window even
      // though the batch scan fetched it for another row.
      leg({ id: 'A3', date: '2026-08-08', debit: 62500 }),
      // Within the window: explains the row together with A2.
      leg({ id: 'A4', date: '2026-08-06', debit: 62500 }),
    ])

    const sets = await run([row('tx-bg', '2026-07-31', 88250), row('tx-late', '2026-08-10', 1)])

    const set = sets.get('tx-bg')
    expect(set!.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A2', 'A4'])
    expect(set!.same_date).toBe(false)
  })

  it('stops at four vouchers per set', async () => {
    enqueueScan([
      leg({ id: 'A1', date: '2026-07-31', debit: 100 }),
      leg({ id: 'A2', date: '2026-07-31', debit: 200 }),
      leg({ id: 'A3', date: '2026-07-31', debit: 300 }),
      leg({ id: 'A4', date: '2026-07-31', debit: 400 }),
      leg({ id: 'A5', date: '2026-07-31', debit: 5000 }),
    ])

    // 6000 needs all five legs; 1000 is exactly the four small ones.
    const sets = await run([row('tx-five', '2026-07-31', 6000), row('tx-four', '2026-07-31', 1000)])

    expect(sets.has('tx-five')).toBe(false)
    expect(sets.get('tx-four')!.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A1', 'A2', 'A3', 'A4'])
  })

  it('lets a voucher explain at most one row, same-date claims first', async () => {
    enqueueScan([leg({ id: 'A1', date: '2026-07-31', debit: 1000 }), leg({ id: 'A2', date: '2026-07-28', debit: 1000 })])

    // Both rows could take A1; the same-date row gets it, the other re-searches and takes A2.
    const sets = await run([row('tx-early', '2026-07-29', 1000), row('tx-same', '2026-07-31', 1000)])

    expect(sets.get('tx-same')!.vouchers.map((v) => v.journal_entry_id)).toEqual(['A1'])
    expect(sets.get('tx-early')!.vouchers.map((v) => v.journal_entry_id)).toEqual(['A2'])
  })

  it('drops a voucher when nothing is left for the second claim', async () => {
    enqueueScan([leg({ id: 'A1', date: '2026-07-31', debit: 1000 })])

    const sets = await run([row('tx-a', '2026-07-31', 1000), row('tx-b', '2026-07-31', 1000)])

    expect(sets.size).toBe(1)
    expect(sets.get('tx-a')!.vouchers.map((v) => v.journal_entry_id)).toEqual(['A1'])
  })

  it('holds every voucher a row set aside may have taken, not only its best set, and gives that row none', async () => {
    enqueueScan([
      leg({ id: 'A1', date: '2026-07-30', debit: 1000 }),
      leg({ id: 'A2', date: '2026-07-29', debit: 600 }),
      leg({ id: 'A3', date: '2026-07-29', debit: 400 }),
      leg({ id: 'A4', date: '2026-07-29', debit: 250 }),
    ])

    const sets = await run([
      { ...row('tx-aside', '2026-07-30', 1000), set_aside: true },
      row('tx-same', '2026-07-30', 1000),
      row('tx-part', '2026-07-30', 400),
      row('tx-free', '2026-07-30', 250),
    ])

    expect([...sets.keys()]).toEqual(['tx-free'])
  })

  it('holds the vouchers of a row set aside also on a day with more of them than one search reads', async () => {
    const busy = Array.from({ length: 45 }, (_, i) => leg({ id: `B${i}`, date: '2026-07-30', debit: 3000 + i * 7 }))
    enqueueScan([
      ...busy,
      leg({ id: 'A1', date: '2026-07-30', debit: 3100.5 }),
      leg({ id: 'A2', date: '2026-07-30', debit: 1500 }),
      leg({ id: 'A3', date: '2026-07-30', debit: 1400 }),
    ])

    const sets = await run([{ ...row('tx-aside', '2026-07-30', 6000.5), set_aside: true }, row('tx-new', '2026-07-30', 2900)])

    expect(sets.size).toBe(0)
  })

  it('takes only vouchers of one day near the row when asked to, the smallest set first', async () => {
    const legs = [
      leg({ id: 'A1', date: '2026-07-30', debit: 900 }),
      leg({ id: 'A2', date: '2026-07-29', debit: 100 }),
      leg({ id: 'A3', date: '2026-07-28', debit: 500 }),
      leg({ id: 'A4', date: '2026-07-28', debit: 300 }),
      leg({ id: 'A5', date: '2026-07-28', debit: 200 }),
    ]
    const search = async (oneDayWithin: number, more: Leg[] = []) => {
      enqueueScan([...legs, ...more])
      const sets = await detectExplainingVoucherSets(supabase as never, {
        companyId: 'company-1', bankAccountNumber: '1930', transactions: [row('tx-1', '2026-07-30', 1000)], oneDayWithin,
      })
      return sets.get('tx-1')?.vouchers.map((v) => v.journal_entry_id).sort()
    }

    expect(await search(5)).toEqual(['A3', 'A4', 'A5'])
    expect(await search(1)).toBeUndefined()
    expect(await search(5, [leg({ id: 'A6', date: '2026-07-26', debit: 1000 })])).toEqual(['A6'])
  })

  it('searches only what the read leaves unexplained, naming the rows being explained', async () => {
    enqueueScan(
      [
        leg({ id: 'A57', date: '2026-07-31', debit: 62500 }),
        leg({ id: 'A58', date: '2026-07-31', debit: 25750 }),
        leg({ id: 'A59', date: '2026-07-31', debit: 25750 }),
      ],
      // A58 is settled by another row; A59 is "linked" only from a row in
      // this batch (a stale pointer the batch is explaining), which the read
      // does not count because the row is named.
      ['A58'],
    )

    const sets = await run([row('tx-bg', '2026-07-31', 88250)])

    expect(sets.get('tx-bg')!.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A57', 'A59'])
    expect(supabase.rpc.mock.calls[0][1]).toMatchObject({ p_own_transaction_ids: ['tx-bg'] })
  })

  it('never sums storno, correction or opening-balance entries', async () => {
    enqueueScan([
      leg({ id: 'A1', date: '2026-07-31', debit: 500, source_type: 'storno' }),
      leg({ id: 'A2', date: '2026-07-31', debit: 500, source_type: 'correction' }),
      leg({ id: 'A3', date: '2026-07-31', debit: 1000, source_type: 'opening_balance' }),
    ])

    const sets = await run([row('tx', '2026-07-31', 1000)])

    expect(sets.size).toBe(0)
  })

  it('skips rows that cannot be stated in SEK or carry no amount, without scanning for them', async () => {
    const sets = await detectExplainingVoucherSets(supabase as never, {
      companyId: COMPANY,
      bankAccountNumber: '1930',
      transactions: [
        { id: 'tx-eur', date: '2026-07-31', amount: 100, currency: 'EUR' },
        { id: 'tx-zero', date: '2026-07-31', amount: 0, currency: 'SEK' },
        { id: 'tx-bad-date', date: 'not-a-date', amount: 100, currency: 'SEK' },
      ],
    })

    expect(sets.size).toBe(0)
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('fails open (nothing) when the read resolves with an error', async () => {
    enqueue({ data: null, error: { message: 'boom' } })

    const sets = await run([row('tx', '2026-07-31', 1000)])

    expect(sets.size).toBe(0)
    // Any other error is not a missing wrapper: no second read.
    expect(supabase.rpc).toHaveBeenCalledTimes(1)
  })

  it('fails open (nothing) when the read throws', async () => {
    supabase.rpc.mockImplementationOnce(() => {
      throw new Error('db down')
    })

    const sets = await run([row('tx', '2026-07-31', 1000)])

    expect(sets.size).toBe(0)
  })

  it('searches every unexplained leg in one run, past the 1000 rows a set answer holds', async () => {
    // In the read's line order: a thousand legs of an earlier row's window
    // that explain nothing here, then the two that explain the aggregate.
    const legs = [
      ...Array.from({ length: 1000 }, (_, i) => leg({ id: `B${i + 1}`, date: '2026-03-16', debit: 1 })),
      leg({ id: 'A57', date: '2026-07-31', debit: 62500 }),
      leg({ id: 'A58', date: '2026-07-31', debit: 25750 }),
    ].map((l) => ({
      journal_entry_id: l.journal_entry.id,
      entry_date: l.journal_entry.entry_date,
      description: l.journal_entry.description,
      voucher_series: l.journal_entry.voucher_series,
      voucher_number: l.journal_entry.voucher_number,
      status: l.journal_entry.status,
      source_type: l.journal_entry.source_type,
      account_number: l.account_number,
      debit_amount: l.debit_amount,
      credit_amount: l.credit_amount,
    }))
    // PostgREST's max-rows: a set-returning function is cut at 1000 rows
    // without an error; the jsonb wrapper answers every leg in one row.
    const capped = {
      from: vi.fn(),
      rpc: vi.fn((fn: string) =>
        Promise.resolve(
          fn === 'get_unexplained_bank_legs_json'
            ? { data: legs, error: null }
            : { data: legs.slice(0, 1000), error: null },
        ),
      ),
    }

    const sets = await detectExplainingVoucherSets(capped as never, {
      companyId: COMPANY,
      bankAccountNumber: '1930',
      transactions: [row('tx-march', '2026-03-16', -999), row('tx-bg', '2026-07-31', 88250)],
    })

    expect(sets.get('tx-bg')?.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A57', 'A58'])
    expect(capped.rpc).toHaveBeenCalledTimes(1)
  })

  it('reads the set-returning function while the wrapper is not in the database yet', async () => {
    enqueue({ data: null, error: { code: 'PGRST202', message: 'Could not find the function public.get_unexplained_bank_legs_json' } })
    enqueueScan([
      leg({ id: 'A57', date: '2026-07-31', debit: 62500 }),
      leg({ id: 'A58', date: '2026-07-31', debit: 25750 }),
    ])

    const sets = await run([row('tx-bg', '2026-07-31', 88250)])

    expect(sets.get('tx-bg')?.vouchers.map((v) => v.journal_entry_id).sort()).toEqual(['A57', 'A58'])
    expect(supabase.rpc.mock.calls.map(([fn]) => fn)).toEqual(['get_unexplained_bank_legs_json', 'get_unexplained_bank_legs'])
  })

  it('falls back on a schema cache ahead of the database too, and fails open when the fallback fails', async () => {
    enqueue({ data: null, error: { code: '42883', message: 'function public.get_unexplained_bank_legs_json does not exist' } })
    enqueue({ data: null, error: { message: 'statement timeout' } })

    const sets = await run([row('tx-bg', '2026-07-31', 88250)])

    expect(sets.size).toBe(0)
    expect(supabase.rpc.mock.calls.map(([fn]) => fn)).toEqual(['get_unexplained_bank_legs_json', 'get_unexplained_bank_legs'])
  })
})
