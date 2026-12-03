import { describe, expect, it } from 'vitest'
import { spendItemBook, spendItemsBook } from '../spend'

const A = '7c1e4b2a-0000-4000-8000-000000000001'
const B = '8d2f4b2a-0000-4000-8000-000000000002'
const SHA_A = 'a'.repeat(64)
const LINES_A = 'b'.repeat(64)

describe('spend.items-book: staging', () => {
  it('pins each previewed expense to the version the approver saw, and only those', () => {
    const input = { item_ids: [A, B] }
    // B was not ready at the preview: it is not in its entries.
    const preview = {
      item_ids: [A],
      skipped: [B],
      total_debit: 125,
      entries: [{ item_id: A, total_debit: 125, raw_sha256: SHA_A, lines_sha256: LINES_A }],
    }
    const pinned = spendItemsBook.mcp?.stage?.pinParams?.(input, preview)
    // The lines it saw too: an account or VAT setting changed before the approval books other lines.
    expect(pinned).toEqual({ item_ids: [A, B], expected_raw_sha256: { [A]: SHA_A }, expected_lines_sha256: { [A]: LINES_A } })
    expect(spendItemsBook.input.safeParse(pinned).success).toBe(true)
  })
})

describe('spend.item-book: staging', () => {
  it('pins the expense version and the lines the approver saw', () => {
    const input = { item_id: A, acknowledge_review: true }
    const pinned = spendItemBook.mcp?.stage?.pinParams?.(input, { item_id: A, raw_sha256: SHA_A, lines_sha256: LINES_A })
    expect(pinned).toEqual({ item_id: A, acknowledge_review: true, expected_raw_sha256: SHA_A, expected_lines_sha256: LINES_A })
    expect(spendItemBook.input.safeParse(pinned).success).toBe(true)
    // A preview without them pins nothing new.
    expect(spendItemBook.mcp?.stage?.pinParams?.(input, { item_id: A })).toEqual(input)
  })
})
