import { describe, expect, it } from 'vitest'
import { MOVED_LINE_MIN_DAYS, movedHereLineDue } from '../inkorg-moved'

const now = new Date('2026-12-20T12:00:00Z')
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString()

describe("the Inkorg's line about the pages it took in", () => {
  it('shows to someone who has been here a while and has not closed it', () => {
    expect(movedHereLineDue({ joinedAt: daysAgo(90), seenAt: null, now })).toBe(true)
    expect(movedHereLineDue({ joinedAt: daysAgo(MOVED_LINE_MIN_DAYS), seenAt: null, now })).toBe(true)
  })

  it('never shows again once closed', () => {
    expect(movedHereLineDue({ joinedAt: daysAgo(90), seenAt: daysAgo(1), now })).toBe(false)
  })

  it('leaves out a newcomer, who never saw the old pages, and anyone whose start is unknown', () => {
    expect(movedHereLineDue({ joinedAt: daysAgo(MOVED_LINE_MIN_DAYS - 1), seenAt: null, now })).toBe(false)
    expect(movedHereLineDue({ joinedAt: null, seenAt: null, now })).toBe(false)
    expect(movedHereLineDue({ joinedAt: 'not a date', seenAt: null, now })).toBe(false)
  })
})
