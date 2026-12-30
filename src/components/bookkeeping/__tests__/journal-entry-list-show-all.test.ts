import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const SRC = fs.readFileSync(path.resolve(__dirname, '../JournalEntryList.tsx'), 'utf8')

/**
 * "Alla" reads the whole ledger in chunks, which on a large one is some tens
 * of requests after each other. The repo does not render components in tests,
 * so pin the source shape; collect-pages.test.ts tests what it does.
 */
describe('JournalEntryList "Alla"', () => {
  it('stops asking for chunks once a newer load has taken its place', () => {
    expect(SRC).toContain('const isCurrent = () => fetchGenRef.current === gen')
    expect(SRC).toContain('collectPages(fetchChunk, { want: Number.POSITIVE_INFINITY, stillWanted: isCurrent })')
  })

  // A load that was told to stop returns the chunks it got: part of the ledger,
  // which must never be shown as all of it.
  it('shows nothing of a load that was replaced', () => {
    expect(SRC).toMatch(/: await fetchChunk\(page \* pageSize, pageSize\)\n\s+if \(!isCurrent\(\)\) return\n/)
  })

  it('stops asking for chunks once the list is left', () => {
    expect(SRC).toContain('useEffect(() => () => {\n    fetchGenRef.current += 1\n  }, [])')
  })
})
