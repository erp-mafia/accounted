import { describe, expect, it } from 'vitest'
import { bookingDeadline } from '../booking-deadline'

describe('bookingDeadline', () => {
  it.each([
    ['2026-06-29', '2026-08-19'], ['2026-06-30', '2026-08-19'], ['2026-02-10', '2026-04-19'], ['2024-12-31', '2025-02-19'],
    // Over a leap day.
    ['2028-01-31', '2028-03-21'], ['2027-01-31', '2027-03-22'],
  ])('an affärshändelse of %s may be booked until %s', (date, last) => {
    expect(bookingDeadline(date)).toBe(last)
  })
})
