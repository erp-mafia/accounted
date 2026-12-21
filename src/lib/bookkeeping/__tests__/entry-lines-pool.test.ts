import { describe, it, expect } from 'vitest'
import { fetchLinesByEntryIds } from '../entry-lines'

/**
 * The lines of many verifikat are read in chunks of 100 entry ids, ten
 * chunks in flight, a new one starting as each finishes: every line once,
 * sorted by id, whichever chunk answers first.
 */

function fakeLines(entryIds: string[]) {
  let inFlight = 0
  let maxInFlight = 0
  const chunks: string[][] = []
  const from = (table: string) => {
    expect(table).toBe('journal_entry_lines')
    let ids: string[] = []
    const builder = {
      select: () => builder,
      in: (_col: string, values: string[]) => {
        ids = values
        return builder
      },
      order: () => builder,
      range: async () => {
        const index = chunks.length
        chunks.push(ids)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        // Later chunks answer first.
        await new Promise((resolve) => setTimeout(resolve, Math.max(1, 40 - index)))
        inFlight -= 1
        // Two lines per entry, ids that sort across chunks.
        return { data: ids.flatMap((id) => [{ id: `l-${id}-1`, journal_entry_id: id }, { id: `l-${id}-2`, journal_entry_id: id }]), error: null }
      },
    }
    return builder
  }
  return { supabase: { from } as never, chunks, maxInFlight: () => maxInFlight, entryIds }
}

const entryIds = Array.from({ length: 2_350 }, (_, i) => `e${String((i * 7919) % 10_000).padStart(4, '0')}`)

describe('fetchLinesByEntryIds', () => {
  it('reads every entry once in chunks of 100 and returns the lines sorted by id', async () => {
    const fake = fakeLines(entryIds)
    const lines = await fetchLinesByEntryIds<{ id: string; journal_entry_id: string }>(fake.supabase, entryIds, 'id, journal_entry_id')
    expect(fake.chunks).toHaveLength(24)
    expect(fake.chunks.flat()).toEqual(entryIds)
    expect(lines).toHaveLength(4_700)
    const ids = lines.map((l) => l.id)
    expect(ids).toEqual([...ids].sort())
  })

  it('keeps ten chunks in flight', async () => {
    const fake = fakeLines(entryIds)
    await fetchLinesByEntryIds(fake.supabase, entryIds, 'id, journal_entry_id')
    expect(fake.maxInFlight()).toBe(10)
  })
})
