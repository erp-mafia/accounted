import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const LIST = fs.readFileSync(path.resolve(__dirname, '../JournalEntryList.tsx'), 'utf8')

/**
 * "Alla" puts every verifikat of the year on the page. Opening one sets state
 * in the list several times over, and each of those drew every row again: with
 * a year's worth of rows the page stood still for seconds. The rows are
 * memoized, which holds only while the list hands them props that keep their
 * identity. The repo does not render components in tests, so the source shape
 * is pinned.
 */
describe('a verifikat row is drawn again only when it changes', () => {
  const start = LIST.indexOf('<VerifikatRow\n')
  const usage = LIST.slice(start, LIST.indexOf('/>', start))

  it('is a memoized component, used once for the rows', () => {
    expect(LIST).toContain('const VerifikatRow = memo(function VerifikatRow({')
    expect(start).toBeGreaterThan(-1)
    expect(LIST.indexOf('<VerifikatRow\n', start + 1)).toBe(-1)
  })

  it('takes no prop that is new on every render', () => {
    // An inline function, object or array is a new value each time and would draw every row again.
    expect(usage).not.toContain('=>')
    expect(usage).not.toContain('={{')
    expect(usage).not.toContain('={[')
    // The whole collections change for every row when one row does: a row gets its own value.
    for (const whole of ['selectedIds', 'attachmentCounts', 'invoiceReferenced', 'noDocRequired', 'rattelseFlags', 'firstDocument', 'reversedBy']) {
      expect(usage).not.toContain(`={${whole}}`)
    }
  })

  it('reaches the newest handlers through one object kept for the lifetime of the list', () => {
    expect(usage).toContain('actions={rowActions}')
    expect(LIST).toContain('const [rowActions] = useState<VerifikatRowActions>(() => ({')
    expect(LIST).toContain('rowActionsRef.current = {')
  })
})
