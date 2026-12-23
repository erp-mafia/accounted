import { describe, expect, it } from 'vitest'
import { createdAtBounds } from '../created-date-filter'

describe('createdAtBounds', () => {
  it('bounds the Swedish calendar days, winter and summer', () => {
    expect(createdAtBounds('2026-12-01', '2026-12-21')).toEqual({
      from: '2026-11-30T23:00:00.000Z',
      before: '2026-12-21T23:00:00.000Z',
    })
    expect(createdAtBounds('2026-07-01', '2026-07-01')).toEqual({
      from: '2026-06-30T22:00:00.000Z',
      before: '2026-07-01T22:00:00.000Z',
    })
  })

  it('leaves an open end open', () => {
    expect(createdAtBounds('2026-12-01', '')).toEqual({ from: '2026-11-30T23:00:00.000Z', before: null })
    expect(createdAtBounds(null, '2026-03-28')).toEqual({ from: null, before: '2026-03-28T23:00:00.000Z' })
  })
})
