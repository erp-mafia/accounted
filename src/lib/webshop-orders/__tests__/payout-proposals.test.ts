import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeDb, failReads } from '@/lib/pos-sales/__tests__/fake-db'
import { createQueuedMockSupabase } from '@/tests/helpers'
import type { ClearingBankRow } from '@/lib/transactions/clearing-proposals'
import { payoutLines } from '../payouts'

const service = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createServiceClient: () => service.current,
}))

import { pairRowsWithPayouts, rowFitsPayout, webshopPayoutProposer } from '../payout-proposals'

const COMPANY = 'company-1'
const PAYOUT_ID = '00000000-0000-4000-8000-00000000aa01'

function payout(over: Record<string, unknown> = {}) {
  return {
    id: PAYOUT_ID,
    company_id: COMPANY,
    platform: 'kustom',
    store_scope: 'M100',
    external_id: 'kustom_M100_payout_PAY123',
    reference: 'PAY123',
    payout_date: '2026-11-19',
    currency: 'SEK',
    amount: 934.37,
    lines: payoutLines([['sale', 1250], ['return', 300], ['fee', 12.5], ['fee_vat', 3.13]]),
    transaction_id: null,
    journal_entry_id: null,
    ...over,
  }
}

function bankRow(over: Partial<ClearingBankRow> = {}): ClearingBankRow {
  return { id: 'tx-1', date: '2026-11-20', amount: 934.37, currency: 'SEK', text: 'KUSTOM AB', merchant_name: null, transaction_method: null, ...over }
}

const noBank = { open: vi.fn(async () => []), cleared: vi.fn(async () => []) }

describe('rowFitsPayout', () => {
  it('fits the same SEK amount from a day before to five days after the payout day', () => {
    const p = { amount: 934.37, currency: 'SEK', payout_date: '2026-11-19' }
    expect(rowFitsPayout({ amount: 934.37, currency: 'SEK', date: '2026-11-18' }, p)).toBe(true)
    expect(rowFitsPayout({ amount: 934.37, currency: null, date: '2026-11-24' }, p)).toBe(true)
    expect(rowFitsPayout({ amount: 934.37, currency: 'SEK', date: '2026-11-25' }, p)).toBe(false)
    expect(rowFitsPayout({ amount: 934.37, currency: 'SEK', date: '2026-11-17' }, p)).toBe(false)
    expect(rowFitsPayout({ amount: 934.36, currency: 'SEK', date: '2026-11-19' }, p)).toBe(false)
    expect(rowFitsPayout({ amount: 934.37, currency: 'EUR', date: '2026-11-19' }, p)).toBe(false)
  })
})

describe('pairRowsWithPayouts', () => {
  const p = (id: string, date: string) => ({ id, amount: 100, currency: 'SEK', payout_date: date })
  const r = (id: string, date: string) => ({ id, amount: 100, currency: 'SEK', date })

  it('pairs each row with its nearest payout, one to one', () => {
    const pairs = pairRowsWithPayouts([r('a', '2026-11-20'), r('b', '2026-11-27')], [p('p1', '2026-11-19'), p('p2', '2026-11-26')])
    expect([...pairs.entries()].map(([row, payout]) => [row, payout.id])).toEqual([
      ['a', 'p1'],
      ['b', 'p2'],
    ])
  })

  it('leaves alone a row two payouts fit equally, and a payout two rows fit equally', () => {
    expect(pairRowsWithPayouts([r('a', '2026-11-20')], [p('p1', '2026-11-19'), p('p2', '2026-11-21')]).size).toBe(0)
    expect(pairRowsWithPayouts([r('a', '2026-11-20'), r('b', '2026-11-20')], [p('p1', '2026-11-19')]).size).toBe(0)
  })

  it('gives a payout to the nearer of two rows', () => {
    const pairs = pairRowsWithPayouts([r('a', '2026-11-20'), r('b', '2026-11-23')], [p('p1', '2026-11-19')])
    expect([...pairs.keys()]).toEqual(['a'])
  })

  it('never gives a payout to a farther row while a nearer one fits it, whichever payout that one leans to', () => {
    // a fits p1 and p2 equally (no pick); b leans to p2, but a is nearer p2.
    const pairs = pairRowsWithPayouts([r('a', '2026-11-20'), r('b', '2026-11-23')], [p('p1', '2026-11-19'), p('p2', '2026-11-21')])
    expect(pairs.get('b')).toBeUndefined()
  })
})

describe('webshopPayoutProposer.propose', () => {
  it('proposes the payout\'s verifikat on its bank row, never booked without a review', async () => {
    const db = createFakeDb({
      webshop_payouts: [payout()],
      webshop_store_settings: [],
      company_settings: [{ company_id: COMPANY, vat_registered: true }],
    })
    const out = await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)
    const proposal = out.get('tx-1')
    expect(proposal).toBeDefined()
    expect(proposal).toMatchObject({
      template_id: `clearing:webshop-payout:${PAYOUT_ID}`,
      source: 'clearing',
      requires_review: true,
      booking: { kind: 'account', account: '1686', clearing_ref: { proposer: 'webshop-payouts', ref: PAYOUT_ID } },
      clearing: {
        channel: 'webshop',
        provider: 'Kustom',
        reference: 'PAY123',
        account: '1686',
        expected_amount: 934.37,
        fees: 12.5,
        fee_vat: 3.13,
        clearing_amount: 950,
      },
    })
    expect(proposal!.description_sv).toContain('Utbetalning från Kustom PAY123 2026-11-19')
  })

  it('proposes nothing when the VAT registration cannot be read, instead of planning VAT on the fees', async () => {
    const db = createFakeDb({
      webshop_payouts: [payout()],
      webshop_store_settings: [],
      company_settings: [{ company_id: COMPANY, vat_registered: false }],
    })
    failReads(db, 'company_settings')
    await expect(webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)).rejects.toThrow(/VAT registration/)
  })

  it('books against the store\'s own clearing account for the payment method', async () => {
    const db = createFakeDb({
      webshop_payouts: [payout()],
      webshop_store_settings: [{ company_id: COMPANY, platform: 'kustom', store_scope: 'M100', payment_method_account_map: { kustom: { mode: 'book', account: '1687' } } }],
      company_settings: [{ company_id: COMPANY, vat_registered: true }],
    })
    const out = await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)
    expect(out.get('tx-1')?.booking).toMatchObject({ account: '1687' })
  })

  describe('the account chosen on the payment feed connection', () => {
    const qliro = () => payout({ platform: 'qliro', external_id: 'qliro_M100_payout_PAY123', lines: payoutLines([['sale', 1250], ['return', 315.63]]) })
    const connection = (over: Record<string, unknown> = {}) => ({
      company_id: COMPANY,
      provider: 'qliro',
      merchant_ref: 'M100',
      settings: { payouts_account: '1681' },
      created_at: '2026-11-01T08:00:00.000Z',
      ...over,
    })
    const accountFor = async (connections: Array<Record<string, unknown>>, stores: Array<Record<string, unknown>> = []) => {
      const db = createFakeDb({ webshop_payouts: [qliro()], webshop_store_settings: stores, payment_feed_connections: connections, company_settings: [] })
      const row = bankRow({ text: 'QLIRO AB' })
      const proposal = (await webshopPayoutProposer.propose(db.client as never, COMPANY, [row], noBank)).get('tx-1')
      const lines = await webshopPayoutProposer.booking!.lines(db.client as never, COMPANY, row as never, PAYOUT_ID, { vatRegistered: true })
      const booked = lines.ok ? lines.lines.map((l) => l.account_number) : lines.code
      const proposed = (proposal?.booking as { account?: string } | undefined)?.account
      // What is proposed is what is booked.
      expect(booked).toEqual([proposed])
      return proposed
    }

    it('is what the payout is proposed and booked against', async () => {
      expect(await accountFor([connection()])).toBe('1681')
    })

    it("falls back to the default without a choice, and never takes another company's, provider's or merchant's", async () => {
      expect(await accountFor([])).toBe('1686')
      expect(await accountFor([connection({ settings: {} })])).toBe('1686')
      expect(
        await accountFor([connection({ company_id: 'company-2' }), connection({ provider: 'svea' }), connection({ merchant_ref: 'M200' })]),
      ).toBe('1686')
    })

    it('reads a stored value payouts cannot clear as no choice', async () => {
      expect(await accountFor([connection({ settings: { payouts_account: '1930' } })])).toBe('1686')
      expect(await accountFor([connection({ settings: { payouts_account: '3001' } })])).toBe('1686')
    })

    it("gives way to the store's own mapping, where the orders are booked", async () => {
      const store = { company_id: COMPANY, platform: 'qliro', store_scope: 'M100', payment_method_account_map: { qliro: { mode: 'book', account: '1687' } } }
      expect(await accountFor([connection()], [store])).toBe('1687')
      expect(await accountFor([connection()], [{ ...store, payment_method_account_map: {} }])).toBe('1681')
    })

    it("takes the newest connection's choice when the merchant was connected again", async () => {
      expect(
        await accountFor([
          connection({ settings: { payouts_account: '1689' }, created_at: '2026-10-01T08:00:00.000Z' }),
          connection(),
        ]),
      ).toBe('1681')
    })
  })

  it('proposes nothing for a booked payout, one another row claimed, or a cash ledger', async () => {
    const booked = createFakeDb({
      webshop_payouts: [payout({ transaction_id: 'tx-old', journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, status: 'posted' }],
      company_settings: [],
    })
    expect((await webshopPayoutProposer.propose(booked.client as never, COMPANY, [bankRow()], noBank)).size).toBe(0)
    const claimed = createFakeDb({ webshop_payouts: [payout({ transaction_id: 'tx-other' })], company_settings: [] })
    expect((await webshopPayoutProposer.propose(claimed.client as never, COMPANY, [bankRow()], noBank)).size).toBe(0)
    const cash = createFakeDb({
      webshop_payouts: [payout()],
      webshop_store_settings: [{ company_id: COMPANY, platform: 'kustom', store_scope: 'M100', payment_method_account_map: { kustom: { mode: 'book', account: '1930' } } }],
      company_settings: [],
    })
    expect((await webshopPayoutProposer.propose(cash.client as never, COMPANY, [bankRow()], noBank)).size).toBe(0)
  })

  it.each([
    ['invoiced: the orders are receivables, not on a clearing account', 'invoice'],
    ['Bokförs inte här: the sales are booked some other way, on an account the store does not name', 'not_booked'],
  ])('proposes nothing for a store whose payment method is %s', async (_name, mode) => {
    const db = createFakeDb({
      webshop_payouts: [payout()],
      webshop_store_settings: [{ company_id: COMPANY, platform: 'kustom', store_scope: 'M100', payment_method_account_map: { kustom: { mode } } }],
      company_settings: [],
    })
    expect((await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)).size).toBe(0)
  })

  it('proposes nothing on an asked row while a nearer open row the request left out fits the payout', async () => {
    const db = createFakeDb({ webshop_payouts: [payout()], webshop_store_settings: [], company_settings: [] })
    const nearer = bankRow({ id: 'tx-near', date: '2026-11-19' })
    const bank = { open: vi.fn(async () => [nearer]), cleared: vi.fn(async () => []) }
    const out = await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow({ date: '2026-11-22' })], bank)
    expect(out.size).toBe(0)
    expect(bank.open).toHaveBeenCalledWith('2026-11-18', '2026-11-24')
  })

  it('keeps a claimed payout to its row and pairs the next row with another payout that fits', async () => {
    const db = createFakeDb({
      webshop_payouts: [
        payout({ transaction_id: 'tx-other' }),
        payout({ id: 'payout-2', external_id: 'kustom_M100_PAY124', reference: 'PAY124', payout_date: '2026-11-17' }),
      ],
      webshop_store_settings: [],
      company_settings: [],
    })
    const out = await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)
    expect(out.get('tx-1')?.template_id).toBe('clearing:webshop-payout:payout-2')
  })

  it('proposes a payout again once its verifikat is reversed', async () => {
    const db = createFakeDb({
      webshop_payouts: [payout({ transaction_id: 'tx-old', journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, status: 'reversed' }],
      webshop_store_settings: [],
      company_settings: [],
    })
    const out = await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)
    expect(out.get('tx-1')?.booking).toMatchObject({ clearing_ref: { ref: PAYOUT_ID } })
  })

  it('is less sure of a row whose text names neither the provider nor the payout', async () => {
    const seed = () => createFakeDb({ webshop_payouts: [payout()], webshop_store_settings: [], company_settings: [] })
    const named = await webshopPayoutProposer.propose(seed().client as never, COMPANY, [bankRow({ text: 'INSÄTTNING PAY123' })], noBank)
    expect(named.get('tx-1')?.confidence).toBe(0.95)
    const bare = await webshopPayoutProposer.propose(seed().client as never, COMPANY, [bankRow({ text: 'INSÄTTNING' })], noBank)
    expect(bare.get('tx-1')?.confidence).toBe(0.7)
  })

  it('reads only the payouts for a company that has none', async () => {
    const db = createFakeDb({ webshop_payouts: [] })
    const from = vi.spyOn(db.client, 'from')
    expect((await webshopPayoutProposer.propose(db.client as never, COMPANY, [bankRow()], noBank)).size).toBe(0)
    expect(from.mock.calls.map(([t]) => t)).toEqual(['webshop_payouts'])
  })

  it('reads every page of the window\'s payouts: the row\'s payout past the first thousand is still found', async () => {
    // A thousand payouts of other amounts fill the first page; the row's own is on the second.
    const others = Array.from({ length: 1000 }, (_, i) => payout({ id: `other-${i}`, external_id: `kustom_M100_payout_O${i}`, amount: 100 + i }))
    const db = createFakeDb({ webshop_payouts: [...others, payout({ id: 'payout-last' })], webshop_store_settings: [], company_settings: [] })
    // The fake ignores range: here a read is cut to its page, and to PostgREST's 1 000 rows without one.
    const client = {
      from: (table: string) => {
        const query = db.client.from(table) as Record<string, unknown>
        if (table !== 'webshop_payouts') return query
        let page: [number, number] = [0, 999]
        const then = query.then as (resolve: (value: unknown) => void, reject?: (err: unknown) => void) => void
        query.range = (start: number, end: number) => {
          page = [start, end]
          return query
        }
        query.then = (resolve: (value: unknown) => void, reject?: (err: unknown) => void) =>
          then((result) => {
            const r = result as { data: unknown[]; error: unknown }
            resolve({ ...r, data: r.data.slice(page[0], page[1] + 1) })
          }, reject)
        return query
      },
    }
    const out = await webshopPayoutProposer.propose(client as never, COMPANY, [bankRow()], noBank)
    expect(out.get('tx-1')?.template_id).toBe('clearing:webshop-payout:payout-last')
  })
})

describe('webshopPayoutProposer.booking', () => {
  const booking = webshopPayoutProposer.booking!

  it('states the lines beside the bank leg for the row it fits', async () => {
    const db = createFakeDb({ webshop_payouts: [payout()], webshop_store_settings: [] })
    const outcome = await booking.lines(db.client as never, COMPANY, { id: 'tx-1', date: '2026-11-20', amount: 934.37, currency: 'SEK' }, PAYOUT_ID, { vatRegistered: true })
    expect(outcome).toEqual({
      ok: true,
      description: 'Utbetalning Kustom PAY123 2026-11-19',
      lines: [
        // The fee line is the cost line: it takes the booking's dimensions.
        { account_number: '6570', debit_amount: 12.5, credit_amount: 0, description: 'Avgifter Kustom', business_line: true },
        { account_number: '2641', debit_amount: 3.13, credit_amount: 0, description: 'Moms på avgifter Kustom' },
        { account_number: '1686', debit_amount: 0, credit_amount: 950, description: 'Utbetalning Kustom PAY123 2026-11-19' },
      ],
    })
  })

  it('refuses an unknown payout, a taken one, and a row that does not fit it', async () => {
    const row = { id: 'tx-1', date: '2026-11-20', amount: 934.37, currency: 'SEK' }
    const empty = createFakeDb({ webshop_payouts: [] })
    expect(await booking.lines(empty.client as never, COMPANY, row, PAYOUT_ID, { vatRegistered: true })).toMatchObject({ ok: false, code: 'WEBSHOP_PAYOUT_NOT_FOUND' })
    const taken = createFakeDb({
      webshop_payouts: [payout({ transaction_id: 'tx-old', journal_entry_id: 'je-1' })],
      journal_entries: [{ id: 'je-1', company_id: COMPANY, status: 'posted' }],
    })
    expect(await booking.lines(taken.client as never, COMPANY, row, PAYOUT_ID, { vatRegistered: true })).toMatchObject({ ok: false, code: 'CLEARING_RECORD_TAKEN' })
    const other = createFakeDb({ webshop_payouts: [payout({ transaction_id: 'tx-other' })] })
    expect(await booking.lines(other.client as never, COMPANY, row, PAYOUT_ID, { vatRegistered: true })).toMatchObject({ ok: false, code: 'CLEARING_RECORD_TAKEN' })
    const db = createFakeDb({ webshop_payouts: [payout()] })
    expect(await booking.lines(db.client as never, COMPANY, { ...row, amount: 900 }, PAYOUT_ID, { vatRegistered: true })).toMatchObject({ ok: false, code: 'WEBSHOP_PAYOUT_ROW_MISMATCH' })
  })

  describe('claim, release and settle', () => {
    beforeEach(() => {
      vi.clearAllMocks()
    })

    const reader = (row: Record<string, unknown> = payout(), entries: Record<string, unknown>[] = []) =>
      createFakeDb({ webshop_payouts: [row], journal_entries: entries }).client as never

    it('claims an open payout for the row, as the service role, scoped to the company', async () => {
      const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: [{ id: PAYOUT_ID }] })
      expect(await booking.claim(reader(), COMPANY, PAYOUT_ID, 'tx-1')).toBe(true)
      expect(findCall('webshop_payouts', 'update')).toEqual([{ transaction_id: 'tx-1' }])
      expect(findCalls('webshop_payouts', 'eq')).toEqual([
        ['company_id', COMPANY],
        ['id', PAYOUT_ID],
      ])
      expect(findCalls('webshop_payouts', 'is')).toEqual([['journal_entry_id', null]])
      expect(findCall('webshop_payouts', 'or')).toEqual(['transaction_id.is.null,transaction_id.eq.tx-1'])

      enqueue({ data: [] })
      expect(await booking.claim(reader(), COMPANY, PAYOUT_ID, 'tx-2')).toBe(false)
    })

    it('reopens a payout whose verifikat was reversed before claiming it', async () => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: null }) // the reset
      enqueue({ data: [{ id: PAYOUT_ID }] }) // the claim
      const stored = payout({ transaction_id: 'tx-old', journal_entry_id: 'je-1' })
      expect(await booking.claim(reader(stored, [{ id: 'je-1', company_id: COMPANY, status: 'reversed' }]), COMPANY, PAYOUT_ID, 'tx-1')).toBe(true)
      expect(findCalls('webshop_payouts', 'update')).toEqual([[{ journal_entry_id: null, transaction_id: null }], [{ transaction_id: 'tx-1' }]])
      expect(findCalls('webshop_payouts', 'eq')).toContainEqual(['journal_entry_id', 'je-1'])
    })

    it('releases only its own claim on a payout not yet booked', async () => {
      const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: null })
      await booking.release({} as never, COMPANY, PAYOUT_ID, 'tx-1')
      expect(findCall('webshop_payouts', 'update')).toEqual([{ transaction_id: null }])
      expect(findCalls('webshop_payouts', 'eq')).toContainEqual(['transaction_id', 'tx-1'])
      expect(findCalls('webshop_payouts', 'is')).toEqual([['journal_entry_id', null]])
    })

    it('settles the claimed payout on its verifikat and hands back its specification to file', async () => {
      const { supabase, enqueue, findCall } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: [payout({ transaction_id: 'tx-1', journal_entry_id: 'je-1' })] })
      const user = createQueuedMockSupabase()
      user.enqueue({ data: { company_name: 'Testbolaget AB', org_number: '556677-8899' } })
      user.enqueue({
        data: [
          { account_number: '1930', debit_amount: 934.37, credit_amount: 0 },
          { account_number: '6570', debit_amount: 12.5, credit_amount: 0 },
          { account_number: '2641', debit_amount: 3.13, credit_amount: 0 },
          { account_number: '1686', debit_amount: 0, credit_amount: 950 },
        ],
      })
      const underlag = await booking.settle(user.supabase as never, COMPANY, 'user-1', PAYOUT_ID, 'tx-1', 'je-1')
      expect(findCall('webshop_payouts', 'update')).toEqual([{ transaction_id: 'tx-1', journal_entry_id: 'je-1' }])
      expect(findCall('webshop_payouts', 'or')).toEqual(['transaction_id.is.null,transaction_id.eq.tx-1'])
      expect(underlag).toMatchObject({ name: 'Utbetalning_Kustom_2026-11-19.pdf', type: 'application/pdf', idempotencyKey: `webshop-payout:${PAYOUT_ID}` })
      // A real PDF.
      expect(new TextDecoder().decode(underlag!.bytes.slice(0, 5))).toBe('%PDF-')
    })

    it('never throws: a payout that did not settle is logged and the verifikat stands', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: [] })
      await expect(booking.settle({} as never, COMPANY, 'user-1', PAYOUT_ID, 'tx-1', 'je-1')).resolves.toBeNull()
    })

    it('files no specification when the verifikat\'s lines cannot be read', async () => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      service.current = supabase
      enqueue({ data: [payout({ transaction_id: 'tx-1', journal_entry_id: 'je-1' })] })
      const user = createQueuedMockSupabase()
      user.enqueue({ data: { company_name: 'Testbolaget AB', org_number: '556677-8899' } })
      user.enqueue({ data: null, error: { message: 'timeout' } })
      await expect(booking.settle(user.supabase as never, COMPANY, 'user-1', PAYOUT_ID, 'tx-1', 'je-1')).resolves.toBeNull()
    })
  })
})
