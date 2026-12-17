import { describe, it, expect } from 'vitest'
import { FOLDER_ORDER, byAddedDay, folderFor, folderHref, folderQuery, foldersFromCounts, isFolderKey } from '../folders'
import { DOC_TYPES } from '@/lib/documents/classify/taxonomy'

describe('folderFor', () => {
  it('puts every type on one shelf, a booked document with no type on its own, and the untyped last', () => {
    expect(folderFor('agreement.loan')).toBe('agreements')
    expect(folderFor('registration.bolagsverket')).toBe('authority')
    expect(folderFor('filing.bolagsverket')).toBe('authority')
    expect(folderFor('decision.skatteverket')).toBe('authority')
    expect(folderFor('minutes.agm')).toBe('corporate')
    expect(folderFor('share_register')).toBe('corporate')
    expect(folderFor('share_subscription_list')).toBe('corporate')
    expect(folderFor('annual_report')).toBe('corporate')
    expect(folderFor('receipt')).toBe('receipts')
    expect(folderFor('supplier_invoice')).toBe('supplier_invoices')
    expect(folderFor('credit_note')).toBe('supplier_invoices')
    expect(folderFor('customer_invoice')).toBe('customer_invoices')
    expect(folderFor('bank_statement')).toBe('bank_statements')
    expect(folderFor('tax_account_statement')).toBe('bank_statements')
    expect(folderFor('payslip')).toBe('payroll')
    expect(folderFor('other')).toBe('other')
    expect(folderFor(null)).toBe('untyped')
    expect(folderFor('')).toBe('untyped')
    expect(folderFor(null, true)).toBe('booked')
    expect(folderFor('receipt', true)).toBe('receipts')
    expect(FOLDER_ORDER.slice(-2)).toEqual(['booked', 'untyped'])
  })
})

describe('folderHref', () => {
  it('gives every folder an address that names it again', () => {
    for (const key of FOLDER_ORDER) {
      const named = new URL(folderHref(key), 'https://example.test').searchParams.get('folder')
      expect(named).toBe(key)
      expect(isFolderKey(named as string)).toBe(true)
    }
  })
})

describe('folderQuery', () => {
  it('asks every folder for exactly its own types, the other folder for everything no folder names, the untyped for no type', () => {
    expect(folderQuery('receipts')).toEqual({ mode: 'in', types: ['receipt'] })
    expect(folderQuery('payroll')).toEqual({ mode: 'in', types: ['payslip'] })
    expect(folderQuery('supplier_invoices').types).toEqual(expect.arrayContaining(['supplier_invoice', 'credit_note']))
    expect(folderQuery('untyped')).toEqual({ mode: 'untyped', types: null })
    expect(folderQuery('booked')).toEqual({ mode: 'booked', types: null })
    const other = folderQuery('other')
    expect(other.mode).toBe('not_in')
    // Every known type lands in exactly one folder: the other folder excludes all the rest and nothing of its own.
    for (const t of DOC_TYPES) expect(other.types?.includes(t)).toBe(folderFor(t) !== 'other')
  })
})

describe('foldersFromCounts', () => {
  it('sums the database counts into folders in order, the mix most common first, empty folders left out', () => {
    const folders = foldersFromCounts([
      { doc_type: 'credit_note', n: 2 },
      { doc_type: 'supplier_invoice', n: 30 },
      { doc_type: 'supplier_invoice', booked: true, n: 4 },
      { doc_type: null, n: 5 },
      { doc_type: null, booked: true, n: 2170 },
      { doc_type: 'receipt', n: 0 },
    ])
    expect(folders.map((f) => [f.key, f.count])).toEqual([
      ['supplier_invoices', 36],
      ['booked', 2170],
      ['untyped', 5],
    ])
    expect(folders[0].types).toEqual([
      { doc_type: 'supplier_invoice', count: 34 },
      { doc_type: 'credit_note', count: 2 },
    ])
    expect(folders[1].types).toEqual([])
    expect(folders[2].types).toEqual([])
  })
})


describe('byAddedDay', () => {
  const row = (id: string, created_at: string) => ({ id, created_at })

  it('groups a folder, newest added first, under the Swedish day each was added', () => {
    const days = byAddedDay([
      row('a', '2026-12-17T08:15:00Z'),
      // 23:30 UTC on the 16th is 00:30 on the 17th in Stockholm.
      row('b', '2026-12-16T23:30:00Z'),
      row('c', '2026-12-16T22:59:00Z'),
      row('d', '2026-12-14T10:00:00+00:00'),
    ])
    expect(days.map((d) => [d.day, d.rows.map((r) => r.id)])).toEqual([
      ['2026-12-17', ['a', 'b']],
      ['2026-12-16', ['c']],
      ['2026-12-14', ['d']],
    ])
  })

  it('keeps a day that runs on into the next page under one heading', () => {
    const first = [row('a', '2026-12-17T09:00:00Z'), row('b', '2026-12-16T15:00:00Z')]
    const next = [row('c', '2026-12-16T11:00:00Z'), row('d', '2026-12-15T11:00:00Z')]
    expect(byAddedDay([...first, ...next]).map((d) => [d.day, d.rows.map((r) => r.id)])).toEqual([
      ['2026-12-17', ['a']],
      ['2026-12-16', ['b', 'c']],
      ['2026-12-15', ['d']],
    ])
  })

  it('has no days for no rows', () => {
    expect(byAddedDay([])).toEqual([])
  })
})
