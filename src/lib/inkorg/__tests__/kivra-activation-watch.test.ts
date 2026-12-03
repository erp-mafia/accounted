import { describe, it, expect } from 'vitest'
import {
  KIVRA_PENDING_NOTICE_AFTER_MS,
  KIVRA_RETURN_ASK_GAP_MS,
  KIVRA_WATCH_FAST_FOR_MS,
  KIVRA_WATCH_FAST_MS,
  KIVRA_WATCH_MAX_MS,
  KIVRA_WATCH_SLOW_MS,
  kivraJustActivated,
  kivraPendingLongEnough,
  kivraReturnAskDue,
  kivraWatchDelay,
} from '../kivra-activation-watch'

describe('kivraWatchDelay', () => {
  it('reads quickly at first, while the webhook usually lands', () => {
    expect(kivraWatchDelay(0)).toBe(KIVRA_WATCH_FAST_MS)
    expect(kivraWatchDelay(KIVRA_WATCH_FAST_FOR_MS - 1)).toBe(KIVRA_WATCH_FAST_MS)
  })

  it('slows down after the first minutes and stops when the watch is over', () => {
    expect(kivraWatchDelay(KIVRA_WATCH_FAST_FOR_MS)).toBe(KIVRA_WATCH_SLOW_MS)
    expect(kivraWatchDelay(KIVRA_WATCH_MAX_MS - 1)).toBe(KIVRA_WATCH_SLOW_MS)
    expect(kivraWatchDelay(KIVRA_WATCH_MAX_MS)).toBeNull()
  })

  it('treats an unreadable elapsed time as the start', () => {
    expect(kivraWatchDelay(Number.NaN)).toBe(KIVRA_WATCH_FAST_MS)
    expect(kivraWatchDelay(-5)).toBe(KIVRA_WATCH_FAST_MS)
  })
})

describe('kivraReturnAskDue', () => {
  it('asks on the first return, then not again inside the gap', () => {
    expect(kivraReturnAskDue(null, 1_000)).toBe(true)
    expect(kivraReturnAskDue(1_000, 1_000 + KIVRA_RETURN_ASK_GAP_MS - 1)).toBe(false)
    expect(kivraReturnAskDue(1_000, 1_000 + KIVRA_RETURN_ASK_GAP_MS)).toBe(true)
  })
})

describe('kivraJustActivated', () => {
  it('is the turn from waiting to read, and nothing else', () => {
    expect(kivraJustActivated('pending', 'active')).toBe(true)
    expect(kivraJustActivated('active', 'active')).toBe(false)
    expect(kivraJustActivated('off', 'active')).toBe(false)
    expect(kivraJustActivated(null, 'active')).toBe(false)
    expect(kivraJustActivated('pending', 'pending')).toBe(false)
    expect(kivraJustActivated('pending', 'off')).toBe(false)
  })
})

describe('kivraPendingLongEnough', () => {
  const now = new Date('2026-11-29T12:00:00Z')

  it('names a connection that has waited at least the notice threshold', () => {
    const since = new Date(now.getTime() - KIVRA_PENDING_NOTICE_AFTER_MS).toISOString()
    expect(kivraPendingLongEnough(since, now)).toBe(true)
  })

  it('stays quiet while the person may still be at Kivra', () => {
    const since = new Date(now.getTime() - KIVRA_PENDING_NOTICE_AFTER_MS + 1_000).toISOString()
    expect(kivraPendingLongEnough(since, now)).toBe(false)
  })

  it('stays quiet for a missing or unreadable time', () => {
    expect(kivraPendingLongEnough(null, now)).toBe(false)
    expect(kivraPendingLongEnough('not a date', now)).toBe(false)
  })
})
