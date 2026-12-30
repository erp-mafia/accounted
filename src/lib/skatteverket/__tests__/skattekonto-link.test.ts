import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  entrySettlesAmount as entrySettlesAmountOn,
  evaluateSkattekontoLink as evaluateSkattekontoLinkOn,
  groupSettlesEntry as groupSettlesEntryOn,
  linkSkattekontoRow,
  linkSkattekontoRows,
  setSkattekontoRowIgnored,
  skattekontoEntryNet as skattekontoEntryNetOn,
  SkattekontoLinkError,
  unlinkSkattekontoRow,
  unlinkSkattekontoRowsFromEntry,
} from '../skattekonto-link'
import type { SkattekontoLedgerAccount } from '../skattekonto-account'

// The pure helpers take the skattekonto account; the cases below are on 1630
// unless they say otherwise (the 2012 cases at the end).
type Lines = Parameters<typeof entrySettlesAmountOn>[0]
const entrySettlesAmount = (lines: Lines, belopp: number, account: SkattekontoLedgerAccount = '1630') =>
  entrySettlesAmountOn(lines, belopp, account)
const groupSettlesEntry = (lines: Lines, belopps: number[], account: SkattekontoLedgerAccount = '1630') =>
  groupSettlesEntryOn(lines, belopps, account)
const skattekontoEntryNet = (lines: Lines, account: SkattekontoLedgerAccount = '1630') =>
  skattekontoEntryNetOn(lines, account)
const evaluateSkattekontoLink = (
  lines: Lines,
  linked: number[],
  belopps: number[],
  options: { allowRemainder?: boolean; account?: SkattekontoLedgerAccount } = {},
) => evaluateSkattekontoLinkOn(lines, linked, belopps, { ...options, account: options.account ?? '1630' })

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

const COMPANY = 'company-1'
const ROW = 'row-1'
const ENTRY = 'entry-1'

function row(overrides: Record<string, unknown> = {}) {
  return { id: ROW, belopp_skatteverket: 5000, journal_entry_id: null, is_ignored: false, status: 'booked', ...overrides }
}
function entry(lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>, status = 'posted') {
  return { id: ENTRY, status, lines }
}

describe('entrySettlesAmount', () => {
  it('matches a single line on the expected side', () => {
    expect(entrySettlesAmount([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }], 5000)).toEqual({ ok: true, via: 'line' })
    expect(entrySettlesAmount([{ account_number: '1630', debit_amount: 0, credit_amount: 5447 }], -5447)).toEqual({ ok: true, via: 'line' })
  })
  it('falls back to the entry net over several 1630 lines', () => {
    expect(
      entrySettlesAmount(
        [
          { account_number: '1630', debit_amount: 3000, credit_amount: 0 },
          { account_number: '1630', debit_amount: 2000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 5000 },
        ],
        5000,
      ),
    ).toEqual({ ok: true, via: 'entry_total' })
  })
  it('rejects the wrong side, a different amount, and entries without 1630 lines', () => {
    expect(entrySettlesAmount([{ account_number: '1630', debit_amount: 0, credit_amount: 5000 }], 5000).ok).toBe(false)
    expect(entrySettlesAmount([{ account_number: '1630', debit_amount: 4999, credit_amount: 0 }], 5000).ok).toBe(false)
    expect(entrySettlesAmount([{ account_number: '1930', debit_amount: 5000, credit_amount: 0 }], 5000).ok).toBe(false)
  })
})

describe('groupSettlesEntry', () => {
  const l = (debit: number, credit: number, account = '1630') => ({ account_number: account, debit_amount: debit, credit_amount: credit })

  it('delegates a single row to entrySettlesAmount', () => {
    expect(groupSettlesEntry([l(0, 5000)], [-5000])).toEqual({ ok: true, via: 'line' })
  })
  it('settles a combined line by the exact sum, never within a tolerance', () => {
    expect(groupSettlesEntry([l(0, 12225), l(4521, 0, '2710'), l(7704, 0, '2731')], [-4521, -7704])).toEqual({ ok: true, via: 'line' })
    expect(groupSettlesEntry([l(0, 12225)], [-4521, -7703.99]).ok).toBe(false)
    expect(groupSettlesEntry([l(0, 12225)], [4521, 7704]).ok).toBe(false)
  })
  it('maps a net-zero pair onto one line each, only when every 1630 line is covered', () => {
    expect(groupSettlesEntry([l(10000, 0), l(0, 10000)], [10000, -10000])).toEqual({ ok: true, via: 'lines' })
    expect(groupSettlesEntry([l(10000, 0), l(0, 10000), l(0, 50)], [10000, -10000]).ok).toBe(false)
    expect(groupSettlesEntry([l(10000, 0), l(0, 9000)], [10000, -10000]).ok).toBe(false)
  })
  it('maps several rows onto several lines (a combined AGI line plus a payment)', () => {
    expect(groupSettlesEntry([l(12225, 0), l(0, 12225)], [12225, -4521, -7704])).toEqual({ ok: true, via: 'lines' })
  })
  it('settles a net line from rows of both signs, on the side of the net, to the öre (crm#1004)', () => {
    expect(groupSettlesEntry([l(7775, 0), l(0, 20000, '1930')], [20000, -4521, -7704])).toEqual({ ok: true, via: 'line' })
    expect(groupSettlesEntry([l(0, 3234.56)], [-61234.56, 58000])).toEqual({ ok: true, via: 'line' })
    expect(groupSettlesEntry([l(0, 7775)], [20000, -4521, -7704]).ok).toBe(false)
    expect(groupSettlesEntry([l(7775.01, 0)], [20000, -4521, -7704]).ok).toBe(false)
  })
  it('rejects an empty group and rows with an unreadable amount', () => {
    expect(groupSettlesEntry([l(5000, 0)], []).ok).toBe(false)
    expect(groupSettlesEntry([l(5000, 0)], [Number.NaN, 5000]).ok).toBe(false)
  })
})

describe('linkSkattekontoRow', () => {
  beforeEach(() => vi.clearAllMocks())

  it('links an open row to a posted entry with a matching 1630 line and clears the proposal', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: row() })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: null }) // already-linked check
    enqueue({ data: [{ id: ROW }] }) // update … select

    const result = await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)

    expect(result).toEqual({ skattekonto_transaction_id: ROW, journal_entry_id: ENTRY, via: 'line', remainder: 0 })
    expect(findCalls('skattekonto_transactions', 'update')[0][0]).toEqual({
      journal_entry_id: ENTRY,
      suggested_journal_entry_id: null,
      suggested_at: null,
      link_basis: 'user_confirmed',
      link_evidence: null,
    })
    expect(findCalls('skattekonto_transactions', 'is')).toContainEqual(['journal_entry_id', null])
  })

  it.each([
    ['TRANSACTION_NOT_FOUND', null, undefined],
    ['ALREADY_BOOKED', row({ journal_entry_id: 'other' }), undefined],
    ['ROW_IGNORED', row({ is_ignored: true }), undefined],
    ['INVALID_CANDIDATE', row({ status: 'upcoming' }), undefined],
    ['ENTRY_NOT_FOUND', row(), null],
    ['INVALID_CANDIDATE', row(), entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }], 'reversed')],
    ['INVALID_CANDIDATE', row(), entry([{ account_number: '1630', debit_amount: 4000, credit_amount: 0 }])],
  ])('refuses with %s', async (code, rowData, entryData) => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: rowData })
    if (entryData !== undefined) enqueue({ data: entryData })
    await expect(linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)).rejects.toMatchObject({ code })
  })

  it('fails closed when the rows already on the entry cannot be read (accounted#58)', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: row() })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout' } })
    const failed = linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)
    await expect(failed).rejects.toThrow(/redan är kopplade till verifikatet/)
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoLinkError)
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('refuses an entry already linked by another row when the group no longer settles it', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row() })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: [{ id: 'row-9', belopp_skatteverket: 5000 }] })
    await expect(linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)).rejects.toMatchObject({ code: 'ENTRY_ALREADY_LINKED' })
  })

  it('links the second event of a payment + debit voucher already linked to the first (crm#104)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row({ belopp_skatteverket: -10000 }) })
    enqueue({
      data: entry([
        { account_number: '1630', debit_amount: 10000, credit_amount: 0 },
        { account_number: '1630', debit_amount: 0, credit_amount: 10000 },
        { account_number: '1930', debit_amount: 0, credit_amount: 10000 },
        { account_number: '2518', debit_amount: 10000, credit_amount: 0 },
      ]),
    })
    enqueue({ data: [{ id: 'row-payment', belopp_skatteverket: 10000 }] })
    enqueue({ data: [{ id: ROW }] })
    const result = await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)
    expect(result).toEqual({ skattekonto_transaction_id: ROW, journal_entry_id: ENTRY, via: 'lines', remainder: 0 })
  })

  it("a rule never puts back a link someone took off, a person's choice may", async () => {
    const linkAs = async (linkBasis?: { basis: 'rule_amount_date' }) => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: row() })
      enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
      enqueue({ data: null })
      enqueue({ data: [{ id: ROW }] })
      await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY, { account: '1630', linkBasis })
      return findCalls('skattekonto_transactions', 'is')
    }
    expect(await linkAs({ basis: 'rule_amount_date' })).toEqual([['journal_entry_id', null], ['link_removed_at', null]])
    expect(await linkAs()).toEqual([['journal_entry_id', null]])
  })

  it('a rule links only what explains the whole verifikat, a person may link one line of it', async () => {
    const linkAs = async (linkBasis?: { basis: 'rule_amount_date' }) => {
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: row() })
      // 5 000 in and 1 000 out: corrected after the rule read a single 5 000.
      enqueue({
        data: entry([
          { account_number: '1630', debit_amount: 5000, credit_amount: 0 },
          { account_number: '1630', debit_amount: 0, credit_amount: 1000 },
        ]),
      })
      enqueue({ data: null })
      enqueue({ data: [{ id: ROW }] })
      const result = linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY, { account: '1630', linkBasis })
      return { result, updates: () => findCalls('skattekonto_transactions', 'update') }
    }
    const byRule = await linkAs({ basis: 'rule_amount_date' })
    await expect(byRule.result).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
    expect(byRule.updates()).toHaveLength(0)
    const byPerson = await linkAs()
    await expect(byPerson.result).resolves.toMatchObject({ via: 'line', remainder: -1000 })
  })

  it('reports a lost race when the guarded update touches no row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row() })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: null })
    enqueue({ data: [] })
    await expect(linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)).rejects.toMatchObject({ code: 'LINK_RACE' })
  })
})

describe('unlinkSkattekontoRow / setSkattekontoRowIgnored', () => {
  it('clears the pointer and reports the previous entry', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: ENTRY } })
    enqueue({ data: null })
    const result = await unlinkSkattekontoRow(supabase as never, COMPANY, ROW)
    expect(result).toEqual({ skattekonto_transaction_id: ROW, previous_journal_entry_id: ENTRY })
    expect(findCalls('skattekonto_transactions', 'update')[0][0]).toEqual({ journal_entry_id: null })
  })

  it('refuses to unlink an unlinked row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: null } })
    await expect(unlinkSkattekontoRow(supabase as never, COMPANY, ROW)).rejects.toBeInstanceOf(SkattekontoLinkError)
  })

  it('refuses to ignore a linked row and is a no-op when already in the requested state', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: ENTRY, is_ignored: false } })
    await expect(setSkattekontoRowIgnored(supabase as never, COMPANY, ROW, true)).rejects.toMatchObject({ code: 'ALREADY_BOOKED' })
    enqueue({ data: { id: ROW, journal_entry_id: null, is_ignored: true } })
    expect(await setSkattekontoRowIgnored(supabase as never, COMPANY, ROW, true)).toEqual({ skattekonto_transaction_id: ROW, is_ignored: true })
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('refuses to ignore or restore a Kronofogden-only row: it is on no work list', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: null, is_ignored: false, status: 'kronofogden' } })
    // A code every ignore door answers with a 4xx (404), never a 500.
    await expect(setSkattekontoRowIgnored(supabase as never, COMPANY, ROW, true)).rejects.toMatchObject({
      code: 'TRANSACTION_NOT_FOUND',
      message: 'Händelsen hör till Kronofogden, inte till Skatteverket, och hanteras inte här.',
    })
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('refuses with ALREADY_BOOKED when a booking lands between the read and the write', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: null, is_ignored: false } })
    enqueue({ data: [] })
    await expect(setSkattekontoRowIgnored(supabase as never, COMPANY, ROW, true)).rejects.toMatchObject({ code: 'ALREADY_BOOKED' })
    expect(findCalls('skattekonto_transactions', 'is')).toContainEqual(['journal_entry_id', null])
  })

  it('ignoring clears the proposal too', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: null, is_ignored: false } })
    enqueue({ data: [{ id: ROW }] })
    await setSkattekontoRowIgnored(supabase as never, COMPANY, ROW, true)
    expect(findCalls('skattekonto_transactions', 'update')[0][0]).toEqual({
      is_ignored: true,
      suggested_journal_entry_id: null,
      suggested_at: null,
    })
  })
})

describe('linkSkattekontoRows (N:1)', () => {
  const ROW2 = 'row-2'
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('links a group whose sum the verifikat settles, with one guarded update over all rows', async () => {
    enqueue({ data: [row({ belopp_skatteverket: 3000 }), row({ id: ROW2, belopp_skatteverket: 2000 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: [] }) // nothing outside the group linked to the entry
    enqueue({ data: [{ id: ROW }, { id: ROW2 }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW], ENTRY)
    expect(result).toEqual({ journal_entry_id: ENTRY, via: 'line', skattekonto_transaction_ids: [ROW, ROW2], remainder: 0 })
    const updates = findCalls('skattekonto_transactions', 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0][0]).toMatchObject({ journal_entry_id: ENTRY, suggested_journal_entry_id: null })
  })

  it('throws a failed read of the rows as the database error, not "not found", and writes nothing', async () => {
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: '57014' })
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('refuses a group where a row is already linked, ignored or upcoming', async () => {
    enqueue({ data: [row(), row({ id: ROW2, journal_entry_id: 'other' })] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'ALREADY_BOOKED' })
    reset()
    enqueue({ data: [row(), row({ id: ROW2, is_ignored: true })] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'ROW_IGNORED' })
    reset()
    enqueue({ data: [row(), row({ id: ROW2, status: 'upcoming' })] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
  })

  it('refuses when the sum does not settle the verifikat, or a net-zero pair has no line of its own', async () => {
    enqueue({ data: [row({ belopp_skatteverket: 3000 }), row({ id: ROW2, belopp_skatteverket: 2000 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 4999, credit_amount: 0 }]) })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
    reset()
    enqueue({ data: [row({ belopp_skatteverket: 3000 }), row({ id: ROW2, belopp_skatteverket: -3000 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 3000, credit_amount: 0 }]) })
    // The -3 000 row has no credit on 1630 to sit on: the direction, not the sum, is what is wrong.
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'WRONG_DIRECTION' })
  })

  it('links a net-zero pair when each row matches its own 1630 line in the voucher (crm#104)', async () => {
    enqueue({ data: [row({ belopp_skatteverket: 10000 }), row({ id: ROW2, belopp_skatteverket: -10000 })] })
    enqueue({
      data: entry([
        { account_number: '1630', debit_amount: 10000, credit_amount: 0 },
        { account_number: '1930', debit_amount: 0, credit_amount: 10000 },
        { account_number: '1630', debit_amount: 0, credit_amount: 10000 },
        { account_number: '2518', debit_amount: 10000, credit_amount: 0 },
      ]),
    })
    enqueue({ data: [] })
    enqueue({ data: [{ id: ROW }, { id: ROW2 }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)
    expect(result.via).toBe('lines')
  })

  it('links a combined AGI line: two same-day rows against one 1630 credit (crm#128)', async () => {
    enqueue({ data: [row({ belopp_skatteverket: -4521 }), row({ id: ROW2, belopp_skatteverket: -7704 })] })
    enqueue({
      data: entry([
        { account_number: '1630', debit_amount: 0, credit_amount: 12225 },
        { account_number: '2710', debit_amount: 4521, credit_amount: 0 },
        { account_number: '2731', debit_amount: 7704, credit_amount: 0 },
      ]),
    })
    enqueue({ data: [] })
    enqueue({ data: [{ id: ROW }, { id: ROW2 }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)
    expect(result).toEqual({ journal_entry_id: ENTRY, via: 'line', skattekonto_transaction_ids: [ROW, ROW2], remainder: 0 })
  })

  it('lets a group join rows already on the verifikat when all of them together settle it', async () => {
    enqueue({ data: [row({ belopp_skatteverket: -7704 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 0, credit_amount: 12225 }]) })
    enqueue({ data: [{ id: 'row-linked', belopp_skatteverket: -4521 }] })
    enqueue({ data: [{ id: ROW }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW], ENTRY)
    expect(result.via).toBe('line')
  })

  it('refuses a verifikat already linked to a row outside the group', async () => {
    enqueue({ data: [row({ belopp_skatteverket: 3000 }), row({ id: ROW2, belopp_skatteverket: 2000 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: [{ id: 'row-elsewhere' }] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'ENTRY_ALREADY_LINKED' })
  })

  it('rolls a partial hit back and reports LINK_RACE', async () => {
    enqueue({ data: [row({ belopp_skatteverket: 3000 }), row({ id: ROW2, belopp_skatteverket: 2000 })] })
    enqueue({ data: entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]) })
    enqueue({ data: [] })
    enqueue({ data: [{ id: ROW }] }) // only one of two rows was still free
    enqueue({ data: null }) // the revert
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'LINK_RACE' })
    const updates = findCalls('skattekonto_transactions', 'update')
    expect(updates).toHaveLength(2)
    expect(updates[1][0]).toEqual({ journal_entry_id: null })
  })

  it('refuses a missing row and an empty selection', async () => {
    enqueue({ data: [row()] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY)).rejects.toMatchObject({ code: 'TRANSACTION_NOT_FOUND' })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [], ENTRY)).rejects.toBeInstanceOf(SkattekontoLinkError)
  })
})

// crm#1043: one summarised year-end verifikat books the whole year on 1630,
// one line per counter account, including events from before the fetched
// history. No group of the rows we hold can settle it.
describe('linking with a remainder (a summarised verifikat, crm#1043)', () => {
  const l = (debit: number, credit: number, account = '1630') => ({ account_number: account, debit_amount: debit, credit_amount: credit })
  // Payments in 300 000, charges out 262 500.75: net +37 499.25 on 1630.
  const summarised = [l(300000, 0), l(0, 180000.5), l(0, 82500.25), l(0, 300000, '1930'), l(180000.5, 0, '2510'), l(82500.25, 0, '2650')]

  it('skattekontoEntryNet: the signed 1630 net, and whether the entry moves 1630 at all', () => {
    expect(skattekontoEntryNet(summarised)).toEqual({ net: 37499.25, hasLine: true })
    expect(skattekontoEntryNet([l(5000, 0, '1930'), l(0, 5000, '2510')])).toEqual({ net: 0, hasLine: false })
    expect(skattekontoEntryNet([l(100, 0), l(0, 100)])).toEqual({ net: 0, hasLine: true })
    expect(skattekontoEntryNet(null)).toEqual({ net: 0, hasLine: false })
  })

  it('an exact group is judged exactly as before, with remainder 0, whatever allowRemainder says', () => {
    for (const allowRemainder of [false, true]) {
      expect(evaluateSkattekontoLink([l(0, 12225)], [], [-4521, -7704], { allowRemainder })).toEqual({
        ok: true,
        via: 'line',
        remainder: 0,
        reason: null,
      })
    }
    expect(evaluateSkattekontoLink([l(0, 12225)], [-4521], [-7704])).toMatchObject({ ok: true, via: 'line', remainder: 0 })
  })

  it('rows that do not settle the verifikat are refused by default and linked as partial only on allowRemainder', () => {
    const rows = [100000, -60000.5, -20000]
    expect(evaluateSkattekontoLink(summarised, [], rows)).toEqual({
      ok: false,
      via: null,
      remainder: 17499.75,
      reason: 'not_settled',
    })
    expect(evaluateSkattekontoLink(summarised, [], rows, { allowRemainder: true })).toEqual({
      ok: true,
      via: 'partial',
      remainder: 17499.75,
      reason: null,
    })
  })

  it('the remainder is the 1630 net minus EVERY linked row: either sign, and larger than the net when the unfetched part had the other sign', () => {
    // Net +1 000. Rows we hold sum to +5 000: the unfetched part was -4 000.
    expect(evaluateSkattekontoLink([l(1000, 0)], [], [3000, 2000], { allowRemainder: true })).toMatchObject({ via: 'partial', remainder: -4000 })
    // Net -2 000 over both sides, rows +3 000: remainder -5 000, larger than the net.
    expect(evaluateSkattekontoLink([l(1000, 0), l(0, 3000)], [], [3000], { allowRemainder: true })).toMatchObject({ via: 'partial', remainder: -5000 })
    // Rows already on the verifikat count too.
    expect(evaluateSkattekontoLink(summarised, [100000], [-60000.5], { allowRemainder: true })).toMatchObject({ remainder: -2500.25 })
  })

  // crm#1846: an event of -N against a verifikat that only debits 1630 with N
  // was refused as "no matching line", and linked on allowRemainder with a
  // "remainder" of 2N (3N for two such events): more than the verifikat holds.
  it('a row against a verifikat that books nothing on its side of 1630 is the wrong direction, with or without allowRemainder', () => {
    const debitOnly = [l(10000, 0), l(0, 10000, '1930')]
    for (const allowRemainder of [false, true]) {
      expect(evaluateSkattekontoLink(debitOnly, [], [-10000], { allowRemainder })).toEqual({
        ok: false,
        via: null,
        remainder: 20000,
        reason: 'wrong_direction',
        missingSide: 'credit',
      })
      expect(evaluateSkattekontoLink(debitOnly, [], [-10000, -10000], { allowRemainder })).toMatchObject({
        ok: false,
        reason: 'wrong_direction',
      })
      // The mirror: money into the skattekonto against a credit-only verifikat.
      expect(evaluateSkattekontoLink([l(0, 2000)], [], [3000], { allowRemainder })).toMatchObject({
        ok: false,
        reason: 'wrong_direction',
        missingSide: 'debit',
      })
      // One wrong-way row refuses the group: the link is all or nothing.
      expect(evaluateSkattekontoLink([l(0, 2000)], [], [-500, 300], { allowRemainder })).toMatchObject({
        ok: false,
        reason: 'wrong_direction',
        missingSide: 'debit',
      })
    }
    // The right way round is untouched: exact, and partial on the flag.
    expect(evaluateSkattekontoLink(debitOnly, [], [10000])).toMatchObject({ ok: true, via: 'line', remainder: 0 })
    expect(evaluateSkattekontoLink(debitOnly, [], [4000], { allowRemainder: true })).toMatchObject({ ok: true, via: 'partial', remainder: 6000 })
    // A verifikat with lines on both sides takes rows of both signs.
    expect(evaluateSkattekontoLink(summarised, [], [-20000, 5000], { allowRemainder: true })).toMatchObject({ ok: true, via: 'partial' })
  })

  it('the wrong-direction refusal says so, names both amounts and does not offer allow_remainder as a way through', async () => {
    const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
    for (const allowRemainder of [false, true]) {
      reset()
      enqueue({ data: row({ belopp_skatteverket: -10000 }) })
      enqueue({ data: entry([l(10000, 0), l(0, 10000, '1930')]) })
      enqueue({ data: [] })
      const err = await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY, { allowRemainder }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(SkattekontoLinkError)
      expect((err as SkattekontoLinkError).code).toBe('WRONG_DIRECTION')
      const message = (err as SkattekontoLinkError).message
      expect(message).toContain('Riktningen stämmer inte')
      expect(message).toContain('verifikatet bokför bara debet på 1630')
      expect(message).toContain('allow_remainder ändrar inte det')
      expect(message).not.toContain('står då kvar')
      expect(message).not.toContain('saknar en matchande rad')
      expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
    }
  })

  it('a verifikat held by other rows names them and what to do, and offers allow_remainder only while something is left on it', async () => {
    const { supabase, enqueue, reset } = createQueuedMockSupabase()
    // Fully explained by two rows already on it: nothing left to link against.
    enqueue({ data: [row({ belopp_skatteverket: -4521 }), row({ id: ROW2, belopp_skatteverket: -7704 })] })
    enqueue({ data: entry([l(0, 12225)]) })
    enqueue({ data: [{ id: 'held-1', belopp_skatteverket: -4521 }, { id: 'held-2', belopp_skatteverket: -7704 }] })
    const full = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2], ENTRY).catch((e: unknown) => e)
    expect(full).toBeInstanceOf(SkattekontoLinkError)
    expect((full as SkattekontoLinkError).code).toBe('ENTRY_ALREADY_LINKED')
    expect((full as SkattekontoLinkError).linkedRowIds).toEqual(['held-1', 'held-2'])
    expect((full as SkattekontoLinkError).message).toContain('held-1, held-2')
    expect((full as SkattekontoLinkError).message).toContain('2 händelser är kopplade')
    expect((full as SkattekontoLinkError).message).toContain('Inget står kvar på verifikatet')
    expect((full as SkattekontoLinkError).message).toContain('reconcile_unmatch')
    expect((full as SkattekontoLinkError).message).not.toContain('allow_remainder')

    // A summarised verifikat with one row on it: the remainder link is still offered.
    reset()
    enqueue({ data: [row({ id: ROW3, belopp_skatteverket: -20000 })] })
    enqueue({ data: entry(summarised) })
    enqueue({ data: [{ id: 'held-1', belopp_skatteverket: 100000 }] })
    const partly = await linkSkattekontoRows(supabase as never, COMPANY, [ROW3], ENTRY).catch((e: unknown) => e)
    expect((partly as SkattekontoLinkError).code).toBe('ENTRY_ALREADY_LINKED')
    expect((partly as SkattekontoLinkError).message).toContain('1 händelse är kopplad')
    expect((partly as SkattekontoLinkError).message).toContain('allow_remainder')
  })

  it('a single matched line of a verifikat with more lines on 1630 still links without the flag, and reports the rest as its remainder', () => {
    expect(evaluateSkattekontoLink(summarised, [], [300000])).toEqual({ ok: true, via: 'line', remainder: -262500.75, reason: null })
  })

  it('never links to a verifikat without a 1630 line, an empty selection or an unreadable amount, flag or not', () => {
    const noLine = [l(5000, 0, '1930'), l(0, 5000, '2510')]
    expect(evaluateSkattekontoLink(noLine, [], [5000], { allowRemainder: true })).toMatchObject({ ok: false, reason: 'no_account_line' })
    expect(evaluateSkattekontoLink(summarised, [], [], { allowRemainder: true })).toMatchObject({ ok: false, reason: 'not_settled' })
    expect(evaluateSkattekontoLink(summarised, [], [Number.NaN], { allowRemainder: true })).toMatchObject({ ok: false, reason: 'not_settled' })
    expect(evaluateSkattekontoLink(summarised, [Number.NaN], [5000], { allowRemainder: true })).toMatchObject({ ok: false, reason: 'not_settled' })
  })

  const ROW2 = 'row-2'
  const ROW3 = 'row-3'
  const group = [
    row({ belopp_skatteverket: 100000 }),
    row({ id: ROW2, belopp_skatteverket: -60000.5 }),
    row({ id: ROW3, belopp_skatteverket: -20000 }),
  ]

  it('linkSkattekontoRows refuses the group without the flag, naming both sums, the remainder and the way to link anyway', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: group })
    enqueue({ data: entry(summarised) })
    enqueue({ data: [] })
    const err = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW3], ENTRY).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SkattekontoLinkError)
    expect((err as SkattekontoLinkError).code).toBe('INVALID_CANDIDATE')
    expect((err as SkattekontoLinkError).message).toContain('motsvarar inte summan av de valda händelserna')
    expect((err as SkattekontoLinkError).message).toContain('allow_remainder')
    expect((err as SkattekontoLinkError).message).toContain('I bokföringen, saknas hos Skatteverket')
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('linkSkattekontoRows links the group on allowRemainder with ONE guarded update and returns what stays on the verifikat', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: group })
    enqueue({ data: entry(summarised) })
    enqueue({ data: [] })
    enqueue({ data: [{ id: ROW }, { id: ROW2 }, { id: ROW3 }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW3], ENTRY, { allowRemainder: true })
    expect(result).toEqual({
      journal_entry_id: ENTRY,
      via: 'partial',
      skattekonto_transaction_ids: [ROW, ROW2, ROW3],
      remainder: 17499.75,
    })
    const updates = findCalls('skattekonto_transactions', 'update')
    expect(updates).toHaveLength(1)
    // The link is the FK on the rows and nothing else: no ledger table is written.
    expect(updates[0][0]).toEqual({
      journal_entry_id: ENTRY,
      suggested_journal_entry_id: null,
      suggested_at: null,
      link_basis: 'user_confirmed',
      link_evidence: null,
    })
    expect(findCalls('journal_entries', 'update')).toEqual([])
    expect(findCalls('journal_entry_lines', 'update')).toEqual([])
  })

  it('more rows may join a verifikat already linked with a remainder: the remainder counts the rows before them', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [row({ id: ROW3, belopp_skatteverket: -20000 })] })
    enqueue({ data: entry(summarised) })
    enqueue({ data: [{ id: ROW, belopp_skatteverket: 100000 }, { id: ROW2, belopp_skatteverket: -60000.5 }] })
    enqueue({ data: [{ id: ROW3 }] })
    const result = await linkSkattekontoRows(supabase as never, COMPANY, [ROW3], ENTRY, { allowRemainder: true })
    expect(result).toMatchObject({ via: 'partial', remainder: 17499.75 })
  })

  it('without the flag a verifikat that other rows are linked to still answers ENTRY_ALREADY_LINKED', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [row({ id: ROW3, belopp_skatteverket: -20000 })] })
    enqueue({ data: entry(summarised) })
    enqueue({ data: [{ id: ROW, belopp_skatteverket: 100000 }] })
    await expect(linkSkattekontoRows(supabase as never, COMPANY, [ROW3], ENTRY)).rejects.toMatchObject({ code: 'ENTRY_ALREADY_LINKED' })
  })

  it('guard rails hold with the flag: a verifikat without a 1630 line, a draft, a reversed one', async () => {
    const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
    enqueue({ data: group })
    enqueue({ data: entry([l(5000, 0, '1930'), l(0, 5000, '2510')]) })
    enqueue({ data: [] })
    await expect(
      linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW3], ENTRY, { allowRemainder: true }),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE', message: expect.stringContaining('ingen rad på 1630') })
    reset()
    enqueue({ data: group })
    enqueue({ data: entry(summarised, 'draft') })
    enqueue({ data: [] })
    await expect(
      linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW3], ENTRY, { allowRemainder: true }),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE', message: expect.stringContaining('bokfört verifikat') })
    reset()
    enqueue({ data: group })
    enqueue({ data: entry(summarised, 'reversed') })
    await expect(
      linkSkattekontoRows(supabase as never, COMPANY, [ROW, ROW2, ROW3], ENTRY, { allowRemainder: true }),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('linkSkattekontoRow (one row): refused without the flag, partial with it, and an exact row still reports remainder 0', async () => {
    const { supabase, enqueue, reset } = createQueuedMockSupabase()
    enqueue({ data: row({ belopp_skatteverket: -20000 }) })
    enqueue({ data: entry(summarised) })
    enqueue({ data: null })
    await expect(linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)).rejects.toMatchObject({
      code: 'INVALID_CANDIDATE',
      message: expect.stringContaining('allow_remainder'),
    })
    reset()
    enqueue({ data: row({ belopp_skatteverket: -20000 }) })
    enqueue({ data: entry(summarised) })
    enqueue({ data: null })
    enqueue({ data: [{ id: ROW }] })
    expect(await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY, { allowRemainder: true })).toEqual({
      skattekonto_transaction_id: ROW,
      journal_entry_id: ENTRY,
      via: 'partial',
      remainder: 57499.25,
    })
    reset()
    enqueue({ data: row() })
    enqueue({ data: entry([l(5000, 0)]) })
    enqueue({ data: null })
    enqueue({ data: [{ id: ROW }] })
    expect(await linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY, { allowRemainder: true })).toMatchObject({ via: 'line', remainder: 0 })
  })

  it('unlinking is the same pointer clear for a remainder link: nothing else to restore', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { id: ROW, journal_entry_id: ENTRY } })
    enqueue({ data: null })
    expect(await unlinkSkattekontoRow(supabase as never, COMPANY, ROW)).toEqual({
      skattekonto_transaction_id: ROW,
      previous_journal_entry_id: ENTRY,
    })
    expect(findCalls('skattekonto_transactions', 'update')[0][0]).toEqual({ journal_entry_id: null })
  })
})

describe('an enskild firma that runs the skattekonto on 2012 (PH 175)', () => {
  beforeEach(() => vi.clearAllMocks())

  const on = (account: string, debit: number, credit: number) => ({
    account_number: account,
    debit_amount: debit,
    credit_amount: credit,
  })

  it('settles on the company account only: a 1630 line is no skattekonto line there', () => {
    expect(entrySettlesAmount([on('2012', 3000, 0), on('1930', 0, 3000)], 3000, '2012')).toEqual({ ok: true, via: 'line' })
    expect(entrySettlesAmount([on('1630', 3000, 0), on('1930', 0, 3000)], 3000, '2012').ok).toBe(false)
    expect(entrySettlesAmount([on('2012', 3000, 0), on('1930', 0, 3000)], 3000, '1630').ok).toBe(false)
    expect(skattekontoEntryNet([on('2013', 2500, 0), on('2012', 0, 2500)], '2012')).toEqual({ net: -2500, hasLine: true })
    expect(groupSettlesEntry([on('2012', 0, 4521), on('2012', 0, 7704)], [-4521, -7704], '2012')).toEqual({
      ok: true,
      via: 'entry_total',
    })
  })

  it('names the account in the refusal and links on 2012 when the setting says so', async () => {
    const { resolveSkattekontoAccount } = await import('@/lib/skatteverket/skattekonto-account')
    vi.mocked(resolveSkattekontoAccount).mockResolvedValueOnce('2012')
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row({ belopp_skatteverket: -2500 }) })
    enqueue({ data: entry([on('1630', 0, 2500), on('2013', 2500, 0)]) })
    enqueue({ data: null })
    await expect(linkSkattekontoRow(supabase as never, COMPANY, ROW, ENTRY)).rejects.toMatchObject({
      code: 'INVALID_CANDIDATE',
      message: expect.stringContaining('ingen rad på 2012'),
    })

    const second = createQueuedMockSupabase()
    second.enqueue({ data: row({ belopp_skatteverket: -2500 }) })
    second.enqueue({ data: entry([on('2012', 0, 2500), on('2013', 2500, 0)]) })
    second.enqueue({ data: null })
    second.enqueue({ data: [{ id: ROW }] })
    expect(
      await linkSkattekontoRow(second.supabase as never, COMPANY, ROW, ENTRY, { account: '2012' }),
    ).toMatchObject({ via: 'line', remainder: 0 })
  })
})

// A read that fails (a statement timeout) is no answer about the row or the
// verifikat: every door throws the database error and writes nothing, never
// TRANSACTION_NOT_FOUND / ENTRY_NOT_FOUND. An approval of an ignore used to be
// rejected as if the row were gone, and the unlink door then went looking for
// a settlement under the row's id.
describe('a failed read is not "not found"', () => {
  const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }

  it.each([
    ['linkSkattekontoRow, the row', (s: never) => linkSkattekontoRow(s, COMPANY, ROW, ENTRY), [] as unknown[]],
    ['linkSkattekontoRow, the verifikat', (s: never) => linkSkattekontoRow(s, COMPANY, ROW, ENTRY), [row()]],
    ['linkSkattekontoRow, the rows already on the verifikat', (s: never) => linkSkattekontoRow(s, COMPANY, ROW, ENTRY), [row(), entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }])]],
    ['linkSkattekontoRows, the verifikat', (s: never) => linkSkattekontoRows(s, COMPANY, [ROW, 'row-2'], ENTRY), [[row({ belopp_skatteverket: 3000 }), row({ id: 'row-2', belopp_skatteverket: 2000 })]]],
    ['unlinkSkattekontoRow, the row', (s: never) => unlinkSkattekontoRow(s, COMPANY, ROW), []],
    ['setSkattekontoRowIgnored, the row', (s: never) => setSkattekontoRowIgnored(s, COMPANY, ROW, true), []],
  ])('%s: throws the read error and writes nothing', async (_name, run, before) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    for (const data of before) enqueue({ data })
    enqueue({ data: null, error: timeout })
    const failed = run(supabase as never)
    await expect(failed).rejects.toMatchObject({ code: '57014' })
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoLinkError)
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  // The write that follows the reads: thrown as a refusal (LINK_RACE), it was
  // answered in the database's own words by every door.
  it.each([
    ['linkSkattekontoRow', (s: never) => linkSkattekontoRow(s, COMPANY, ROW, ENTRY), [row(), entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]), []] as unknown[]],
    ['linkSkattekontoRows', (s: never) => linkSkattekontoRows(s, COMPANY, [ROW, 'row-2'], ENTRY), [[row({ belopp_skatteverket: 3000 }), row({ id: 'row-2', belopp_skatteverket: 2000 })], entry([{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }]), []]],
    ['unlinkSkattekontoRow', (s: never) => unlinkSkattekontoRow(s, COMPANY, ROW), [row({ journal_entry_id: ENTRY })]],
    ['unlinkSkattekontoRowsFromEntry', (s: never) => unlinkSkattekontoRowsFromEntry(s, COMPANY, ENTRY, [ROW]), []],
    ['setSkattekontoRowIgnored', (s: never) => setSkattekontoRowIgnored(s, COMPANY, ROW, true), [row()]],
  ])('%s: a failed write is thrown as the database error too', async (_name, run, before) => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    for (const data of before) enqueue({ data })
    enqueue({ data: null, error: timeout })
    const failed = run(supabase as never)
    await expect(failed).rejects.toMatchObject({ code: '57014' })
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoLinkError)
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(1)
  })

  it('an id that is no uuid still answers not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } })
    await expect(setSkattekontoRowIgnored(supabase as never, COMPANY, 'nope', true)).rejects.toMatchObject({ code: 'TRANSACTION_NOT_FOUND' })
  })
})
