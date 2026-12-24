import { describe, expect, it } from 'vitest'
import { MAX_ROWS_PER_REQUEST } from '@/lib/lists/collect-pages'
import { MAX_LISTED_ROW_VOUCHERS } from '@/lib/reconciliation/limits'
import { listedRowVouchers } from '../listed-row-vouchers'

const ids = (count: number) => Array.from({ length: count }, (_, i) => `entry-${i + 1}`)

describe('listedRowVouchers', () => {
  it('names every verifikat up to the cap, with nothing more to show', () => {
    const linked = ids(MAX_LISTED_ROW_VOUCHERS)
    expect(listedRowVouchers(linked, false)).toEqual({ entryIds: linked, more: null })
  })

  it('names the first ones past the cap, and all of them when asked', () => {
    const linked = ids(MAX_LISTED_ROW_VOUCHERS + 1)
    expect(listedRowVouchers(linked, false)).toEqual({ entryIds: linked.slice(0, MAX_LISTED_ROW_VOUCHERS), more: 'here' })
    expect(listedRowVouchers(linked, true)).toEqual({ entryIds: linked, more: null })
  })

  it('says there may be more when the row filled the list one answer holds', () => {
    const linked = ids(MAX_ROWS_PER_REQUEST)
    expect(listedRowVouchers(linked, true)).toEqual({ entryIds: linked, more: 'not_read' })
  })
})
