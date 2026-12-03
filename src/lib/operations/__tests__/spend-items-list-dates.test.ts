import { describe, expect, it } from 'vitest'
import { spendItemsList } from '../spend'

describe('spend.items-list: the date filters', () => {
  it('refuses a date that is not on the calendar before it reaches the database, as the session route does', () => {
    expect(spendItemsList.input.safeParse({ from: '2026-02-28', to: '2026-03-31' }).success).toBe(true)
    expect(spendItemsList.input.safeParse({ from: '2026-02-30' }).success).toBe(false)
    expect(spendItemsList.input.safeParse({ to: '2026-13-01' }).success).toBe(false)
  })
})
