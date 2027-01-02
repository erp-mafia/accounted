import { describe, expect, it } from 'vitest'
import { addSortKey } from '@/components/bookkeeping/JournalEntryList'

const asc = 'asc' as const

describe('adding a sort column with shift-click', () => {
  it('appends the column last', () => {
    expect(addSortKey([{ column: 'date', direction: 'desc' }], 'voucher')).toEqual([
      { column: 'date', direction: 'desc' },
      { column: 'voucher', direction: asc },
    ])
  })

  it('lets Skapad replace Belopp, and Belopp replace Skapad', () => {
    expect(addSortKey([{ column: 'total', direction: 'desc' }], 'created')).toEqual([{ column: 'created', direction: asc }])
    expect(addSortKey([{ column: 'created', direction: 'desc' }], 'total')).toEqual([{ column: 'total', direction: asc }])
  })

  it('refuses a fourth key, counted after the replaced one is gone', () => {
    const three = [
      { column: 'date' as const, direction: asc },
      { column: 'voucher' as const, direction: asc },
      { column: 'total' as const, direction: asc },
    ]
    expect(addSortKey(three, 'description')).toBeNull()
    expect(addSortKey(three, 'created')?.map((k) => k.column)).toEqual(['date', 'voucher', 'created'])
  })
})
