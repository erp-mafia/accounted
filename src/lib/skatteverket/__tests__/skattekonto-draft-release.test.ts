/**
 * A draft that no longer books its skattekonto rows lets them go before it
 * is posted (skattekonto-draft-release.ts): the rows are unlinked with the
 * module's own unlink and the draft stops naming the row it was made for, so
 * the row can be booked again. A draft that still books them keeps them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { releaseSkattekontoRowsTheDraftNoLongerBooks } from '../skattekonto-draft-release'

const COMPANY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENTRY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ROW = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ROW_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

const { supabase: mock, enqueue, reset, findCalls } = createQueuedMockSupabase()
const supabase = mock as unknown as SupabaseClient

const line = (account_number: string, debit_amount: number, credit_amount: number) => ({
  account_number,
  debit_amount,
  credit_amount,
})

function draft(lines: ReturnType<typeof line>[], over: Record<string, unknown> = {}) {
  return { status: 'draft', source_type: 'tax_account', source_id: ROW, lines, ...over }
}

/** The reads before any decision: linked rows, the draft, the company's skattekonto account. */
function reads(rows: Array<{ id: string; amount: number }>, entry: unknown, account = '1630') {
  enqueue({ data: rows.map((r) => ({ id: r.id, journal_entry_id: ENTRY, belopp_skatteverket: r.amount })) })
  enqueue({ data: entry })
  enqueue({ data: account })
}

/** unlinkSkattekontoRowsFromEntry: one guarded update, answering the rows it released. */
function unlinkWrite(rowIds: string[]) {
  enqueue({ data: rowIds.map((id) => ({ id })) })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('releaseSkattekontoRowsTheDraftNoLongerBooks', () => {
  it('reads nothing more when no skattekonto row is linked to the draft', async () => {
    enqueue({ data: [] })
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
    expect(mock.from).toHaveBeenCalledTimes(1)
    expect(mock.from).toHaveBeenCalledWith('skattekonto_transactions')
  })

  it('keeps the link of the draft Bokför made, unedited (a moms debit: D 2650 / C 1630)', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('1630', 0, 5000)]))
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
    expect(findCalls('journal_entries', 'update')).toEqual([])
  })

  it('releases the row of a draft edited off the skattekonto (D 2650 / C 2018), and the draft stops naming it', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2018', 0, 5000)]))
    enqueue({ data: [{ id: ENTRY }] }) // detachDraftFromSource
    unlinkWrite([ROW])

    const released = await releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)

    expect(released).toEqual({
      skattekonto_transaction_ids: [ROW],
      message:
        'Verifikatet bokför inte längre skattekontohändelsen på konto 1630, så kopplingen till den togs bort. Händelsen ligger åter under Att bokföra.',
    })
    // The draft no longer carries the row's id: the one-live-verifikat-per-row
    // index would otherwise refuse the row's next Bokför for good.
    expect(findCalls('journal_entries', 'update')).toEqual([[{ source_id: null }]])
    const detachFilters = findCalls('journal_entries', 'eq')
    expect(detachFilters).toEqual(
      expect.arrayContaining([
        ['id', ENTRY],
        ['company_id', COMPANY],
        ['status', 'draft'],
        ['source_id', ROW],
      ]),
    )
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([[{ journal_entry_id: null }]])
    // Guarded on this verifikat: a row linked elsewhere meanwhile is left alone.
    expect(findCalls('skattekonto_transactions', 'eq')).toContainEqual(['journal_entry_id', ENTRY])
    expect(findCalls('skattekonto_transactions', 'in')).toContainEqual(['id', [ROW]])
  })

  it('releases an inbetalning whose draft was rewritten to D 2893 / C 1930', async () => {
    reads([{ id: ROW, amount: 20000 }], draft([line('2893', 20000, 0), line('1930', 0, 20000)]))
    enqueue({ data: [{ id: ENTRY }] })
    unlinkWrite([ROW])
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toMatchObject({
      skattekonto_transaction_ids: [ROW],
    })
  })

  it('releases a row whose draft still touches 1630 but by another amount', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 4000, 0), line('1630', 0, 4000)]))
    enqueue({ data: [{ id: ENTRY }] })
    unlinkWrite([ROW])
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toMatchObject({
      skattekonto_transaction_ids: [ROW],
    })
  })

  it('keeps a 1:N link whose rows together settle the draft (avdragen skatt + arbetsgivaravgift)', async () => {
    reads(
      [
        { id: ROW, amount: -3000 },
        { id: ROW_2, amount: -2000 },
      ],
      draft([line('2710', 3000, 0), line('2731', 2000, 0), line('1630', 0, 5000)], { source_type: 'manual', source_id: null }),
    )
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('releases every row of a 1:N link the edited draft no longer settles, and leaves a typed draft its source', async () => {
    reads(
      [
        { id: ROW, amount: -3000 },
        { id: ROW_2, amount: -2000 },
      ],
      draft([line('2710', 3000, 0), line('2731', 2000, 0), line('1930', 0, 5000)], { source_type: 'manual', source_id: null }),
    )
    unlinkWrite([ROW, ROW_2])
    const released = await releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)
    expect(released?.skattekonto_transaction_ids).toEqual([ROW, ROW_2])
    expect(released?.message).toBe(
      'Verifikatet bokför inte längre de 2 skattekontohändelserna på konto 1630, så kopplingarna till dem togs bort. Händelserna ligger åter under Att bokföra.',
    )
    expect(findCalls('journal_entries', 'update')).toEqual([])
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(1)
  })

  it('keeps the link of a VAT refund whose öre gap went to 3740 (D 1630 / C 1650 / C 3740)', async () => {
    reads([{ id: ROW, amount: 1000.4 }], draft([line('1630', 1000.4, 0), line('1650', 0, 1000), line('3740', 0, 0.4)]))
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('reads the skattekonto account of the company: an enskild firma on 2012', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2012', 0, 5000)]), '2012')
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
  })

  it('leaves a verifikat that is no longer a draft to the engine', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2018', 0, 5000)], { status: 'posted' }))
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('counts a row someone else unlinked meanwhile as released by them, not by this posting', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2018', 0, 5000)]))
    enqueue({ data: [{ id: ENTRY }] })
    unlinkWrite([]) // the guarded update matches no row
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).resolves.toBeNull()
  })

  it('refuses when the linked rows cannot be read: a failed read is never "nothing linked"', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).rejects.toThrow()
  })

  it('refuses, releasing nothing, when the group unlink fails', async () => {
    reads(
      [
        { id: ROW, amount: -3000 },
        { id: ROW_2, amount: -2000 },
      ],
      draft([line('2710', 3000, 0), line('2731', 2000, 0), line('1930', 0, 5000)], { source_type: 'manual', source_id: null }),
    )
    enqueue({ error: { message: 'boom' } })
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).rejects.toThrow('Kunde inte koppla bort')
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(1)
  })

  it('refuses, with the rows still linked, when the draft cannot be detached from the row', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2018', 0, 5000)]))
    enqueue({ error: { message: 'locked', code: 'P0001' } })
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).rejects.toThrow()
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })

  it('refuses, with the rows still linked, when the draft changed under it (the detach matched no row)', async () => {
    reads([{ id: ROW, amount: -5000 }], draft([line('2650', 5000, 0), line('2018', 0, 5000)]))
    enqueue({ data: [] })
    await expect(releaseSkattekontoRowsTheDraftNoLongerBooks(supabase, COMPANY, ENTRY)).rejects.toThrow('ändrades')
    expect(findCalls('skattekonto_transactions', 'update')).toEqual([])
  })
})
