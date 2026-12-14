import { describe, it, expect } from 'vitest'
import { clickKeepsLastRead, createLastRead, isRecordPath, keepsLastRead, lastReadKey } from '@/lib/lists/last-read'
import { PAGE_SIZE } from '@/lib/supabase/fetch-all'

const rowsStore = () => createLastRead<string[]>((rows) => rows.length)
const INVOICE = '00000000-0000-4000-8000-000000000001'

describe('createLastRead', () => {
  it('gives back what was kept under the same key', () => {
    const lastRead = rowsStore()
    lastRead.set(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'))).toEqual(['inv-1'])
  })

  it("never gives one company's rows to another", () => {
    const lastRead = rowsStore()
    lastRead.set(lastReadKey('company-a', 'invoices', 'all'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-b', 'invoices', 'all'))).toBeNull()
  })

  it("never gives one year's or one kind's rows to another", () => {
    const lastRead = rowsStore()
    lastRead.set(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-a', 'invoices', '2025-01-01..2025-12-31'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', 'invoices', 'all'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', 'quotes', '2026-01-01..2026-12-31'))).toBeNull()
  })

  it('keeps one entry: a read under another key replaces it', () => {
    const lastRead = rowsStore()
    lastRead.set(lastReadKey('company-a', 'all'), ['inv-1'])
    lastRead.set(lastReadKey('company-a', '2026'), ['inv-2'])
    expect(lastRead.get(lastReadKey('company-a', 'all'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', '2026'))).toEqual(['inv-2'])
  })

  it('has nothing before the first read', () => {
    expect(rowsStore().get(lastReadKey('company-a'))).toBeNull()
  })

  it('has nothing once cleared', () => {
    const lastRead = rowsStore()
    lastRead.set(lastReadKey('company-a'), ['inv-1'])
    lastRead.clear()
    expect(lastRead.get(lastReadKey('company-a'))).toBeNull()
  })

  it('keeps a list of one page of its read, and nothing above it', () => {
    const lastRead = rowsStore()
    const onePage = Array.from({ length: PAGE_SIZE }, (_, i) => `inv-${i}`)
    lastRead.set(lastReadKey('company-a'), onePage)
    expect(lastRead.get(lastReadKey('company-a'))).toHaveLength(PAGE_SIZE)
    // A larger list is not kept, and what was kept before it goes too.
    lastRead.set(lastReadKey('company-a'), [...onePage, 'inv-more'])
    expect(lastRead.get(lastReadKey('company-a'))).toBeNull()
  })

  it('keeps the parts of a key apart', () => {
    expect(lastReadKey('a', 'bc')).not.toBe(lastReadKey('ab', 'c'))
  })
})

describe('isRecordPath', () => {
  it('is one record of the list, not the list or its other pages', () => {
    expect(isRecordPath(`/invoices/${INVOICE}`, '/invoices')).toBe(true)
    expect(isRecordPath('/invoices', '/invoices')).toBe(false)
    expect(isRecordPath('/invoices/new', '/invoices')).toBe(false)
    expect(isRecordPath(`/invoices/${INVOICE}/edit`, '/invoices')).toBe(false)
    expect(isRecordPath(`/supplier-invoices/${INVOICE}`, '/invoices')).toBe(false)
  })
})

describe('keepsLastRead', () => {
  const lists = ['/invoices', '/quotes'] as const

  it('keeps it on the way back to the list or to another of its records', () => {
    expect(keepsLastRead('/invoices', lists, '/invoices')).toBe(true)
    expect(keepsLastRead('/quotes', lists, '/invoices')).toBe(true)
    expect(keepsLastRead(`/invoices/${INVOICE}`, lists, '/invoices')).toBe(true)
  })

  it("drops it for the record's editors and every other page", () => {
    expect(keepsLastRead(`/invoices/${INVOICE}/edit`, lists, '/invoices')).toBe(false)
    expect(keepsLastRead(`/invoices/${INVOICE}/credit`, lists, '/invoices')).toBe(false)
    expect(keepsLastRead('/invoices/new', lists, '/invoices')).toBe(false)
    expect(keepsLastRead('/invoices/recurring', lists, '/invoices')).toBe(false)
    expect(keepsLastRead('/transactions', lists, '/invoices')).toBe(false)
    expect(keepsLastRead('/supplier-invoices/payment-files', ['/supplier-invoices'], '/supplier-invoices')).toBe(false)
  })
})

describe('clickKeepsLastRead', () => {
  const origin = 'https://app.example.test'
  const lists = ['/invoices', '/quotes'] as const
  /** A clicked element: what `closest` finds above it. */
  const clicked = (found: { pager?: boolean; href?: string }) => ({
    closest: (selector: string) =>
      selector === '[data-detail-pager]'
        ? (found.pager ? { getAttribute: () => null } : null)
        : found.href !== undefined
          ? { getAttribute: (name: string) => (name === 'href' ? found.href! : null) }
          : null,
  })

  it('keeps it for the pager and for a link back to the list or to another of its records', () => {
    expect(clickKeepsLastRead(clicked({ pager: true }), lists, '/invoices', origin)).toBe(true)
    expect(clickKeepsLastRead(clicked({ href: '/invoices?q=acme&status=draft' }), lists, '/invoices', origin)).toBe(true)
    expect(clickKeepsLastRead(clicked({ href: `/invoices/${INVOICE}` }), lists, '/invoices', origin)).toBe(true)
    expect(clickKeepsLastRead(clicked({ href: `${origin}/quotes` }), lists, '/invoices', origin)).toBe(true)
  })

  it('drops it for every other click: a button, an editor, another page, another site', () => {
    expect(clickKeepsLastRead(clicked({}), lists, '/invoices', origin)).toBe(false)
    expect(clickKeepsLastRead(clicked({ href: `/invoices/${INVOICE}/edit` }), lists, '/invoices', origin)).toBe(false)
    expect(clickKeepsLastRead(clicked({ href: '/transactions' }), lists, '/invoices', origin)).toBe(false)
    expect(clickKeepsLastRead(clicked({ href: 'https://other.example.test/invoices' }), lists, '/invoices', origin)).toBe(false)
    expect(clickKeepsLastRead(null, lists, '/invoices', origin)).toBe(false)
    expect(clickKeepsLastRead({}, lists, '/invoices', origin)).toBe(false)
  })
})
