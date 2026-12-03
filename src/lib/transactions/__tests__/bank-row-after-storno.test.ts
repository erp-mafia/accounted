import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createTestLogger } from '@/lib/logger'

vi.mock('@/lib/bookkeeping/engine', () => ({
  releaseBankRowsOfReversedEntry: vi.fn(),
}))

import { releaseBankRowsOfReversedEntry } from '@/lib/bookkeeping/engine'
import { bankRowReleasedAfterStorno } from '../bank-row-after-storno'

const release = vi.mocked(releaseBankRowsOfReversedEntry)

/**
 * One bank row: its pointer and its voucher links as the reads see them,
 * which a release can clear.
 */
function rowOn(entry: string | null, readError?: { message: string; code: string }, linkedTo: string[] = []) {
  const row = { journal_entry_id: entry, links: [...linkedTo] }
  const mock = createTableMockSupabase({
    transactions: () => (readError ? { error: readError } : { data: { journal_entry_id: row.journal_entry_id } }),
    transaction_voucher_links: (chain) => {
      const entryFilter = chain.find((c) => c.method === 'eq' && c.args[0] === 'journal_entry_id')?.args[1]
      return { data: row.links.filter((linked) => linked === entryFilter).map((linked) => ({ id: `link-${linked}` })) }
    },
  })
  return { row, mock }
}

function errorLines(): string[] {
  return vi.mocked(console.error).mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
}

describe('bankRowReleasedAfterStorno', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('is true for a row the storno released, read by id within the company, and releases nothing more', async () => {
    const { mock } = rowOn(null)

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(true)
    expect(release).not.toHaveBeenCalled()
    expect(mock.findCalls('transactions', 'eq')).toEqual([['id', 'tx-1'], ['company_id', 'company-1']])
    expect(mock.payloads('transactions', 'update')).toEqual([])
  })

  it('is true for a row that points at another verifikat by now, and leaves it there', async () => {
    const { row, mock } = rowOn('je-2')

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(true)
    expect(release).not.toHaveBeenCalled()
    expect(row.journal_entry_id).toBe('je-2')
  })

  it('gives a row still on the reversed verifikat the engine\'s release once more', async () => {
    const { row, mock } = rowOn('je-1')
    release.mockImplementation(async () => {
      row.journal_entry_id = null
    })

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(true)
    expect(release).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledWith(mock.supabase, 'company-1', 'je-1')
    expect(errorLines()).toEqual([])
  })

  it('is false, and logs the ids, when the row is still on the reversed verifikat after that', async () => {
    const { mock } = rowOn('je-1')
    release.mockResolvedValue(undefined)

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    const lines = errorLines().filter((line) => line.includes('not confirmed back'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('tx-1')
    expect(lines[0]).toContain('je-1')
  })

  it('logs through the logger the door hands in', async () => {
    const { mock } = rowOn('je-1')
    release.mockResolvedValue(undefined)
    const records: Array<Record<string, unknown>> = []
    const doorLog = createTestLogger('api/transaction.uncategorize', records as never, { requestId: 'req_1' })

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1', doorLog)).resolves.toBe(false)
    expect(records).toEqual([
      expect.objectContaining({ level: 'error', requestId: 'req_1', transactionId: 'tx-1', journalEntryId: 'je-1' }),
    ])
  })

  it('is false, never a throw, when the row cannot be read, with the read failure logged', async () => {
    const { mock } = rowOn('je-1', { message: 'canceling statement due to statement timeout', code: '57014' })

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
    // One line for the failure, carrying the read's own error.
    expect(errorLines().filter((line) => line.includes('not confirmed back'))).toHaveLength(1)
    expect(errorLines().some((line) => line.includes('canceling statement due to statement timeout'))).toBe(true)
  })

  it('counts a voucher link to the reversed verifikat as still on it, and releases it once more', async () => {
    // A bulk booking anchors the row through transaction_voucher_links; the
    // pointer can be empty while the link still names the verifikat.
    const { row, mock } = rowOn(null, undefined, ['je-1'])
    release.mockImplementation(async () => {
      row.links = []
    })

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(true)
    expect(release).toHaveBeenCalledTimes(1)
    expect(mock.findCalls('transaction_voucher_links', 'eq')).toContainEqual(['transaction_id', 'tx-1'])
  })

  it('is false when a voucher link to the reversed verifikat outlives the release', async () => {
    const { mock } = rowOn(null, undefined, ['je-1'])
    release.mockResolvedValue(undefined)

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(false)
  })

  it('leaves a voucher link to another verifikat alone', async () => {
    const { mock } = rowOn(null, undefined, ['je-9'])

    await expect(bankRowReleasedAfterStorno(mock.supabase as never, 'company-1', 'tx-1', 'je-1')).resolves.toBe(true)
    expect(release).not.toHaveBeenCalled()
  })
})
