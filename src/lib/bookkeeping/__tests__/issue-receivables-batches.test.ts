import { describe, it, expect } from 'vitest'
import { fetchIssueBookedFacts } from '../ledger-carried-sek'

/**
 * The issue receivables of a company with thousands of documents are read in
 * batches of 200 ids, several at once: the same rows in the same order as one
 * batch after another, never more than six calls in flight, and a failed
 * batch still fails the read.
 */

type Row = { invoice_id: string; sek: number; currency: string; total: number; deduction_total: number }

function fakeRpc(options: { failBatch?: number } = {}) {
  let inFlight = 0
  let maxInFlight = 0
  const batches: string[][] = []
  const rpc = async (name: string, args: { p_invoice_ids: string[] }) => {
    expect(name).toBe('invoice_issue_receivable_sek')
    const index = batches.length
    batches.push(args.p_invoice_ids)
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    // Later batches answer first, so an order that follows the answers would show.
    await new Promise((resolve) => setTimeout(resolve, 30 - index * 3))
    inFlight -= 1
    if (index === options.failBatch) return { data: null, error: { message: 'boom', code: '57014' } }
    // Every document booked at 1 000 for a total of 999,75: 0,25 of öre each.
    const rows: Row[] = args.p_invoice_ids.map((id) => ({ invoice_id: id, sek: 1000, currency: 'SEK', total: 999.75, deduction_total: 0 }))
    return { data: rows, error: null }
  }
  return { supabase: { rpc } as never, batches, maxInFlight: () => maxInFlight }
}

const ids = Array.from({ length: 1_900 }, (_, i) => `inv-${String(i).padStart(4, '0')}`)

describe('fetchIssueBookedFacts batches', () => {
  it('reads every id once, in batches of 200, with the rows in id order of the batches', async () => {
    const fake = fakeRpc()
    const facts = await fetchIssueBookedFacts(fake.supabase, 'company-1', ids)
    expect(fake.batches.map((b) => b.length)).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 100])
    expect(fake.batches.flat()).toEqual(ids)
    expect([...facts.keys()]).toEqual(ids)
    expect(facts.get('inv-0000')?.ore).toBe(0.25)
  })

  it('keeps at most six calls in flight, and more than one', async () => {
    const fake = fakeRpc()
    await fetchIssueBookedFacts(fake.supabase, 'company-1', ids)
    expect(fake.maxInFlight()).toBe(6)
  })

  it('a failed batch fails the read', async () => {
    const fake = fakeRpc({ failBatch: 3 })
    await expect(fetchIssueBookedFacts(fake.supabase, 'company-1', ids)).rejects.toThrow()
  })

  it('reads the same id once', async () => {
    const fake = fakeRpc()
    await fetchIssueBookedFacts(fake.supabase, 'company-1', ['inv-1', 'inv-1', 'inv-2'])
    expect(fake.batches).toEqual([['inv-1', 'inv-2']])
  })
})
