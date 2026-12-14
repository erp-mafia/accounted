import { describe, it, expect } from 'vitest'
import { createLastRead, lastReadKey } from '@/lib/lists/last-read'

describe('createLastRead', () => {
  it('gives back what was kept under the same key', () => {
    const lastRead = createLastRead<string[]>()
    lastRead.set(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'))).toEqual(['inv-1'])
  })

  it("never gives one company's rows to another", () => {
    const lastRead = createLastRead<string[]>()
    lastRead.set(lastReadKey('company-a', 'invoices', 'all'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-b', 'invoices', 'all'))).toBeNull()
  })

  it("never gives one year's or one kind's rows to another", () => {
    const lastRead = createLastRead<string[]>()
    lastRead.set(lastReadKey('company-a', 'invoices', '2026-01-01..2026-12-31'), ['inv-1'])
    expect(lastRead.get(lastReadKey('company-a', 'invoices', '2025-01-01..2025-12-31'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', 'invoices', 'all'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', 'quotes', '2026-01-01..2026-12-31'))).toBeNull()
  })

  it('keeps one entry: a read under another key replaces it', () => {
    const lastRead = createLastRead<string[]>()
    lastRead.set(lastReadKey('company-a', 'all'), ['inv-1'])
    lastRead.set(lastReadKey('company-a', '2026'), ['inv-2'])
    expect(lastRead.get(lastReadKey('company-a', 'all'))).toBeNull()
    expect(lastRead.get(lastReadKey('company-a', '2026'))).toEqual(['inv-2'])
  })

  it('has nothing before the first read', () => {
    expect(createLastRead<string[]>().get(lastReadKey('company-a'))).toBeNull()
  })

  it('keeps the parts of a key apart', () => {
    expect(lastReadKey('a', 'bc')).not.toBe(lastReadKey('ab', 'c'))
  })
})
