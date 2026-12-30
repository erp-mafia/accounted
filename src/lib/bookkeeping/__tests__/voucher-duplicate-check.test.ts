import { describe, expect, it, beforeEach, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
const partnerBehindDraft = vi.hoisted(() => vi.fn())
vi.mock('../partner-draft', () => ({ partnerBehindDraft }))

import { detectVoucherDuplicates } from '../voucher-duplicate-check'
import { runVoucherWarningsGuard } from '../voucher-warnings-guard'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const db = supabase as unknown as SupabaseClient
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() } as never

/** The agent's re-post of 2026-09-25: the same purchase, 2641 where the first run had 2640. */
const REPOST = {
  entry_date: '2026-08-27',
  description: 'Förbrukningsvaror',
  lines: [
    { account_number: '5460', debit_amount: 1600, credit_amount: 0 },
    { account_number: '2641', debit_amount: 400, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 2000 },
  ],
}
const FIRST_RUN = {
  id: 'je-424',
  voucher_series: 'V',
  voucher_number: 424,
  description: 'Förbrukningsvaror',
  lines: [
    { debit_amount: 1600, credit_amount: 0 },
    { debit_amount: 400, credit_amount: 0 },
    { debit_amount: 0, credit_amount: 2000 },
  ],
}

beforeEach(() => {
  partnerBehindDraft.mockReset()
  partnerBehindDraft.mockResolvedValue(null)
})

describe('detectVoucherDuplicates', () => {
  beforeEach(() => reset())

  it('finds a posted voucher with the same date, text and amounts, whatever accounts it used', async () => {
    enqueue({ data: [FIRST_RUN] }) // same-day vouchers
    enqueue({ data: [] }) // cash accounts

    const warnings = await detectVoucherDuplicates(db, 'company-1', REPOST)

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({ code: 'POSSIBLE_DUPLICATE_VOUCHER', details: { journal_entry_id: 'je-424', voucher: 'V424' } })
  })

  it('never finds the draft being committed as its own twin, nor a voucher with other amounts or text', async () => {
    enqueue({ data: [FIRST_RUN] })
    enqueue({ data: [] })
    expect(await detectVoucherDuplicates(db, 'company-1', REPOST, { excludeJournalEntryId: 'je-424' })).toEqual([])

    enqueue({ data: [{ ...FIRST_RUN, description: 'Kontorsmaterial' }, { ...FIRST_RUN, id: 'je-2', lines: FIRST_RUN.lines.slice(1) }] })
    enqueue({ data: [] })
    expect(await detectVoucherDuplicates(db, 'company-1', REPOST)).toEqual([])
  })

  it('finds a booked bank row of the same account that already books the money', async () => {
    enqueue({ data: [] }) // same-day vouchers
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] }) // cash accounts
    enqueue({ data: [{ id: 'tx-1', date: '2026-08-28', amount: -2000, description: 'Kortköp' }] }) // rows of that amount
    enqueue({ data: [{ transaction_id: 'tx-1', journal_entry_id: 'je-9' }] }) // live anchors
    enqueue({ data: { id: 'je-9', voucher_series: 'A', voucher_number: 12 } }) // the anchored verifikat

    const warnings = await detectVoucherDuplicates(db, 'company-1', REPOST)

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      code: 'BANK_MOVEMENT_ALREADY_BOOKED',
      details: { transaction_id: 'tx-1', journal_entry_id: 'je-9', voucher: 'A12', account: '1930', amount: -2000 },
    })
    // The rows are read booked or not, page by page; the anchors decide.
    expect(findCalls('transactions', 'not')).toEqual([])
    expect(findCalls('transactions', 'limit')).toEqual([])
    expect(findCalls('transactions', 'range')).toEqual([[0, 999]])
    expect(findCalls('bank_row_anchors', 'select')).toEqual([['transaction_id, journal_entry_id']])
    expect(findCalls('bank_row_anchors', 'in')).toEqual([['transaction_id', ['tx-1']]])
    expect(findCalls('journal_entries', 'eq')).toContainEqual(['id', 'je-9'])
  })

  it('finds the booked row among many of the same amount, wherever it comes', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: `tx-${i}`, date: '2026-08-28' }))
    enqueue({ data: [] }) // same-day vouchers
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] }) // cash accounts
    enqueue({ data: rows })
    enqueue({ data: [] }) // rows 0 to 99: none booked
    enqueue({ data: [{ transaction_id: 'tx-170', journal_entry_id: 'je-9' }] }) // rows 100 to 199
    enqueue({ data: { id: 'je-9', voucher_series: 'A', voucher_number: 12 } })

    const warnings = await detectVoucherDuplicates(db, 'company-1', REPOST)

    // The mock answers every row whatever was asked for: no limit may cut the read short.
    expect(findCalls('transactions', 'limit')).toEqual([])
    expect(warnings).toMatchObject([{ code: 'BANK_MOVEMENT_ALREADY_BOOKED', details: { transaction_id: 'tx-170', voucher: 'A12' } }])
    // The rows are asked about a slice at a time, up to the answer.
    const asked = findCalls('bank_row_anchors', 'in') as Array<[string, string[]]>
    expect(asked.flatMap(([, ids]) => ids)).toEqual(rows.slice(0, 200).map((row) => row.id))
  })

  it('fails, and never says "not booked", past the rows one check reads', async () => {
    enqueue({ data: [] }) // same-day vouchers
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] }) // cash accounts
    for (let page = 0; page < 5; page++) {
      enqueue({ data: Array.from({ length: 1000 }, (_, i) => ({ id: `tx-${page}-${i}`, date: '2026-08-28' })) })
    }
    for (let slice = 0; slice < 50; slice++) enqueue({ data: [] }) // no anchors

    await expect(detectVoucherDuplicates(db, 'company-1', REPOST)).rejects.toThrow('more of the same amounts than one check reads')
  })

  it('asks once for lines of one account and amount, and reads one share of rows for the whole voucher', async () => {
    const line = (credit_amount: number) => ({ account_number: '1930', debit_amount: 0, credit_amount })
    enqueue({ data: [] }) // same-day vouchers
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] }) // cash accounts
    enqueue({ data: [{ id: 'tx-1', date: '2026-08-28' }] }) // rows of 100
    enqueue({ data: [] }) // no anchors
    for (let page = 0; page < 5; page++) {
      enqueue({ data: Array.from({ length: 1000 }, (_, i) => ({ id: `tx-${page}-${i}`, date: '2026-08-28' })) }) // rows of 200
    }
    for (let slice = 0; slice < 50; slice++) enqueue({ data: [] }) // no anchors

    const voucher = { ...REPOST, lines: [line(100), line(100), line(200), line(300)] }
    await expect(detectVoucherDuplicates(db, 'company-1', voucher)).rejects.toThrow('more of the same amounts than one check reads')
    // 100 once, then 200 up to the share that was left; 300 is never asked for.
    expect(new Set((findCalls('transactions', 'eq') as Array<[string, unknown]>).filter(([column]) => column === 'amount').map(([, amount]) => amount))).toEqual(new Set([-100, -200]))
  })

  it('keeps the warning it has when the bank rows cannot be read', async () => {
    enqueue({ data: [FIRST_RUN] }) // same-day vouchers
    enqueue({ error: { message: 'boom' } }) // cash accounts
    expect((await detectVoucherDuplicates(db, 'company-1', REPOST)).map((w) => w.code)).toEqual(['POSSIBLE_DUPLICATE_VOUCHER'])
  })

  it('leaves a bank row alone when no live verifikat anchors it', async () => {
    enqueue({ data: [] }) // same-day vouchers
    enqueue({ data: [{ id: 'ca-1', ledger_account: '1930' }] }) // cash accounts
    enqueue({ data: [{ id: 'tx-1', date: '2026-08-28', amount: -2000, description: 'Kortköp' }] }) // rows of that amount
    enqueue({ data: [] }) // no anchors

    expect(await detectVoucherDuplicates(db, 'company-1', REPOST)).toEqual([])
  })

  it('leaves a bank line alone when no bank account feeds that ledger account', async () => {
    enqueue({ data: [] })
    enqueue({ data: [] })
    expect(await detectVoucherDuplicates(db, 'company-1', REPOST)).toEqual([])
  })
})

describe('detectVoucherDuplicates: a draft a partner connection wrote', () => {
  beforeEach(() => reset())

  /** A card issuer's purchase: the merchant's name its own way, on the company's card account. */
  const CARD_PURCHASE = {
    entry_date: '2026-12-12',
    description: 'KONTORSBUTIKEN.SE (Kortbolaget AB12CD)',
    lines: [
      { account_number: '5410', debit_amount: 800, credit_amount: 0 },
      { account_number: '2641', debit_amount: 200, credit_amount: 0 },
      { account_number: '2890', debit_amount: 0, credit_amount: 1000 },
    ],
  }
  /** The same purchase, booked by hand two days later, without the VAT. */
  const BY_HAND = {
    id: 'je-hand',
    voucher_series: 'A',
    voucher_number: 90,
    entry_date: '2026-12-14',
    committed_actor_type: 'user',
    committed_actor_label: 'person@example.com',
    journal_entry_lines: [{ account_number: '2890', debit_amount: 0, credit_amount: 1000 }],
  }
  const DRAFT = { excludeJournalEntryId: 'je-draft' }

  /** Same-day vouchers first, then the twins (a card account reads no cash accounts). */
  function enqueueTwins(twins: unknown[]) {
    enqueue({ data: [] })
    enqueue({ data: twins })
  }

  it('finds the purchase a person already booked, whatever its text, date and VAT lines', async () => {
    partnerBehindDraft.mockResolvedValue('Kortbolaget')
    enqueueTwins([BY_HAND])

    const warnings = await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE, DRAFT)

    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      code: 'POSSIBLE_DUPLICATE_VOUCHER',
      details: { journal_entry_id: 'je-hand', voucher: 'A90', entry_date: '2026-12-14', amount: -1000, account: '2890', partner: 'Kortbolaget' },
    })
    expect(warnings[0].message_sv).toContain('A90')
    expect(partnerBehindDraft).toHaveBeenCalledWith('company-1', 'je-draft')
    // Posted, no storno, never itself, three days either way, same side of the same account.
    expect(findCalls('journal_entries', 'eq')).toEqual(
      expect.arrayContaining([
        ['company_id', 'company-1'],
        ['status', 'posted'],
        ['journal_entry_lines.account_number', '2890'],
        ['journal_entry_lines.debit_amount', 0],
        ['journal_entry_lines.credit_amount', 1000],
      ]),
    )
    expect(findCalls('journal_entries', 'is')).toEqual([['reverses_id', null]])
    expect(findCalls('journal_entries', 'neq')).toEqual([['id', 'je-draft']])
    expect(findCalls('journal_entries', 'gte')).toEqual([['entry_date', '2026-12-09']])
    expect(findCalls('journal_entries', 'lte')).toEqual([['entry_date', '2026-12-15']])
  })

  it("never counts the partner's own verifikat: two equal purchases in one export are two purchases", async () => {
    partnerBehindDraft.mockResolvedValue('Kortbolaget')
    enqueueTwins([{ ...BY_HAND, committed_actor_type: 'mcp_oauth', committed_actor_label: 'Kortbolaget' }])
    expect(await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE, DRAFT)).toEqual([])
  })

  it('leaves a draft nobody but a person or an agent wrote alone', async () => {
    enqueueTwins([BY_HAND])
    expect(await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE, DRAFT)).toEqual([])
    expect(findCalls('journal_entries', 'neq')).toEqual([])
  })

  it('asks who wrote the draft only when there is one, and only when it moves money', async () => {
    enqueue({ data: [] })
    await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE)
    enqueue({ data: [] })
    await detectVoucherDuplicates(db, 'company-1', { ...CARD_PURCHASE, lines: CARD_PURCHASE.lines.slice(0, 2) }, DRAFT)
    expect(partnerBehindDraft).not.toHaveBeenCalled()
  })

  it('names one verifikat once when the text matches too', async () => {
    partnerBehindDraft.mockResolvedValue('Kortbolaget')
    enqueue({ data: [{ ...BY_HAND, description: CARD_PURCHASE.description, lines: CARD_PURCHASE.lines }] })
    enqueue({ data: [BY_HAND] })
    const warnings = await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE, DRAFT)
    expect(warnings).toHaveLength(1)
    expect(warnings[0].details).not.toHaveProperty('partner')
  })

  it('keeps the other checks when the author cannot be read', async () => {
    partnerBehindDraft.mockRejectedValue(new Error('boom'))
    enqueue({ data: [{ ...BY_HAND, description: CARD_PURCHASE.description, lines: CARD_PURCHASE.lines }] })
    const warnings = await detectVoucherDuplicates(db, 'company-1', CARD_PURCHASE, DRAFT)
    expect(warnings.map((w) => w.code)).toEqual(['POSSIBLE_DUPLICATE_VOUCHER'])
  })
})

describe('runVoucherWarningsGuard', () => {
  beforeEach(() => reset())

  it('refuses until every warning is acknowledged, then lets the booking through with them', async () => {
    enqueue({ data: [FIRST_RUN] })
    enqueue({ data: [] })
    const refused = await runVoucherWarningsGuard(db, 'company-1', REPOST, log, { acknowledged: [] })
    expect(refused).toMatchObject({ ok: false, code: 'VOUCHER_NEEDS_CONFIRMATION' })

    enqueue({ data: [FIRST_RUN] })
    enqueue({ data: [] })
    const passed = await runVoucherWarningsGuard(db, 'company-1', REPOST, log, { acknowledged: ['POSSIBLE_DUPLICATE_VOUCHER'] })
    expect(passed.ok).toBe(true)
    expect(passed.ok && passed.acknowledged.map((w) => w.code)).toEqual(['POSSIBLE_DUPLICATE_VOUCHER'])
  })

  it('skips the duplicate half when the door judges duplicates itself', async () => {
    const result = await runVoucherWarningsGuard(db, 'company-1', REPOST, log, { checkDuplicates: false })
    expect(result).toEqual({ ok: true, acknowledged: [] })
  })

  it('fails open when the duplicate lookup errors', async () => {
    enqueue({ error: { message: 'boom' } })
    enqueue({ data: [] })
    const result = await runVoucherWarningsGuard(db, 'company-1', REPOST, log)
    expect(result).toEqual({ ok: true, acknowledged: [] })
  })
})
