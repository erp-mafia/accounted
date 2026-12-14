import { describe, it, expect } from 'vitest'
import {
  listSortKeys,
  listViewHref,
  listViewQuery,
  readListSearch,
  readListSort,
} from '@/lib/navigation/list-view-query'
import { listReturnHref } from '@/lib/navigation/list-context'
import { INVOICE_LIST_SORT_COLUMNS } from '@/lib/invoices/invoice-list-sort'
import { SUPPLIER_INVOICE_LIST_SORT_COLUMNS } from '@/lib/supplier-invoices/supplier-invoice-list-sort'

const params = (query: string) => new URLSearchParams(query)

describe('readListSearch', () => {
  it('reads ?q= trimmed', () => {
    expect(readListSearch(params('q=%20acme%20'))).toBe('acme')
  })

  it('is empty without one', () => {
    expect(readListSearch(params(''))).toBe('')
    expect(readListSearch(params('status=draft'))).toBe('')
  })
})

describe('readListSort', () => {
  it('reads a known column and its direction', () => {
    expect(readListSort(params('sort=amount&dir=desc'), INVOICE_LIST_SORT_COLUMNS)).toEqual({
      column: 'amount',
      direction: 'desc',
    })
  })

  it('is ascending without a direction', () => {
    expect(readListSort(params('sort=due'), SUPPLIER_INVOICE_LIST_SORT_COLUMNS)).toEqual({
      column: 'due',
      direction: 'asc',
    })
  })

  it('leaves an unknown column or direction at the list default', () => {
    expect(readListSort(params(''), INVOICE_LIST_SORT_COLUMNS)).toBeNull()
    expect(readListSort(params('sort=hacked&dir=asc'), INVOICE_LIST_SORT_COLUMNS)).toBeNull()
    // A supplier-list column is no column of the customer invoice list.
    expect(readListSort(params('sort=remaining'), INVOICE_LIST_SORT_COLUMNS)).toBeNull()
    expect(readListSort(params('sort=amount&dir=sideways'), INVOICE_LIST_SORT_COLUMNS)).toBeNull()
  })
})

describe('listSortKeys', () => {
  it('writes the column and direction, nothing in the default order', () => {
    expect(listSortKeys({ column: 'status', direction: 'desc' })).toEqual({ sort: 'status', dir: 'desc' })
    expect(listSortKeys(null)).toEqual({ sort: null, dir: null })
  })
})

describe('listViewQuery', () => {
  it('writes the view keys and keeps every other parameter', () => {
    const query = listViewQuery('new=1&inbox_item_id=x', { tab: 'to_pay', q: 'acme', sort: null })
    expect(params(query).get('new')).toBe('1')
    expect(params(query).get('inbox_item_id')).toBe('x')
    expect(params(query).get('tab')).toBe('to_pay')
    expect(params(query).get('q')).toBe('acme')
    expect(params(query).has('sort')).toBe(false)
  })

  it('takes a key out at its default, a legacy spelling included', () => {
    expect(listViewQuery('tab=draft&status=draft&q=acme', { status: null, tab: null, q: '' })).toBe('')
  })

  it('writes the search trimmed, and a blank search as none', () => {
    expect(listViewQuery('', { q: '  acme ' })).toBe('q=acme')
    expect(listViewQuery('q=acme', { q: '   ' })).toBe('')
  })

  it('round-trips through the readers', () => {
    const query = listViewQuery('', { q: 'Åkesson & Co', ...listSortKeys({ column: 'customer', direction: 'desc' }) })
    expect(readListSearch(params(query))).toBe('Åkesson & Co')
    expect(readListSort(params(query), INVOICE_LIST_SORT_COLUMNS)).toEqual({ column: 'customer', direction: 'desc' })
  })
})

describe('listViewHref', () => {
  it('is the plain path for an untouched view', () => {
    expect(listViewHref('/invoices', '')).toBe('/invoices')
    expect(listViewHref('/invoices', 'q=acme')).toBe('/invoices?q=acme')
  })

  it("is what the record's link back accepts for its own list", () => {
    const href = listViewHref('/supplier-invoices', listViewQuery('', { tab: 'all', q: 'acme' }))
    expect(listReturnHref({ ids: ['inv-1'], href }, 'inv-1', '/supplier-invoices')).toBe(href)
    // Another list's address never leads back from this record.
    expect(listReturnHref({ ids: ['inv-1'], href: '/quotes?q=acme' }, 'inv-1', '/invoices')).toBe('/invoices')
  })
})
