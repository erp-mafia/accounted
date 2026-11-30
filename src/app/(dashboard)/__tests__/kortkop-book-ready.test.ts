/**
 * /kortkop, "Bokför klara". The button counts the ready expenses the page
 * read, and a click books exactly those, each pinned to the version read
 * (expected_raw_sha256): an expense re-exported since is refused as
 * SPEND_ITEM_CHANGED by the shared batch rules (lib/spend/book-item.ts),
 * and one that arrived since waits for the next click. Components are not
 * rendered in this suite (vitest runs in `node`), so the wiring is pinned on
 * the page source.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const page = fs.readFileSync(path.resolve(__dirname, '../kortkop/page.tsx'), 'utf8')

function slice(from: string, to: string): string {
  const start = page.indexOf(from)
  expect(start).toBeGreaterThan(-1)
  const end = page.indexOf(to, start + from.length)
  expect(end).toBeGreaterThan(start)
  return page.slice(start, end)
}

describe('/kortkop, Bokför klara', () => {
  it('keeps each ready expense with the version the list read', () => {
    const read = slice('async function fetchReady(): Promise<ReadyExpense[]> {', '\n}\n')
    expect(read).toContain('ready.push({ id: item.id, raw_sha256: item.raw_sha256 })')
    expect(page).toContain('const readyTotal = ready.length')
  })

  it('books the expenses the page read, not a fresh read at the click', () => {
    const book = slice('async function bookReady() {', '\n  }\n')
    expect(book).not.toContain('fetchReady(')
    expect(book).toContain('const batch = ready.slice(i, i + BOOK_BATCH_MAX)')
  })

  it('pins every expense in a batch to its version', () => {
    const book = slice('async function bookReady() {', '\n  }\n')
    expect(book).toContain('item_ids: batch.map((expense) => expense.id)')
    expect(book).toContain('expected_raw_sha256: Object.fromEntries(batch.map((expense) => [expense.id, expense.raw_sha256]))')
  })
})
