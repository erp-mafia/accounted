import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The account pickers read the chart from the shared cache
 * (lib/reference-data), which asks the server at most once a minute. An
 * account added on the Kontoplan page could not be picked in Nytt verifikat
 * until that minute was over. The repo does not render components in tests, so
 * the wiring is pinned in the source.
 */
const MANAGER = fs.readFileSync(path.resolve(__dirname, '../ChartOfAccountsManager.tsx'), 'utf8')

describe('a change made on the Kontoplan page', () => {
  it('refreshes the list every account picker reads', () => {
    const start = MANAGER.indexOf('const refreshAll = useCallback(async () => {')
    expect(start).toBeGreaterThan(-1)
    expect(MANAGER.slice(start, MANAGER.indexOf('\n  }, [', start))).toContain("invalidateReferenceData('ref:accounts')")
  })

  it('goes through that refresh from every write on the page', () => {
    // Each request this page itself sends that changes the chart.
    const writes = [...MANAGER.matchAll(/method: '(?:POST|PUT|PATCH|DELETE)'/g)].map((write) => write.index)
    expect(writes).toHaveLength(4)
    for (const write of writes) {
      const rest = MANAGER.slice(write)
      expect(rest.slice(0, rest.indexOf('} finally {'))).toContain('await refreshAll()')
    }
    // And each dialog that changes it.
    for (const door of ['onCreated={refreshAll}', 'onPruned={refreshAll}', 'onSaved={refreshAll}']) expect(MANAGER).toContain(door)
  })
})
