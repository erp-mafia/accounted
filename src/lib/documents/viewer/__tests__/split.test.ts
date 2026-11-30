import { describe, expect, it } from 'vitest'
import {
  DOCUMENT_SPLIT_DEFAULT,
  DOCUMENT_SPLIT_MAX,
  DOCUMENT_SPLIT_MIN,
  DOCUMENT_SPLIT_STEP,
  clampSplit,
  measuredSplit,
  splitAtPointer,
  splitPercent,
  stepSplit,
  storedSplit,
} from '../split'

describe('clampSplit', () => {
  it('keeps the share between 30 and 70 percent', () => {
    expect(clampSplit(0.1)).toBe(DOCUMENT_SPLIT_MIN)
    expect(clampSplit(0.9)).toBe(DOCUMENT_SPLIT_MAX)
    expect(clampSplit(0.55)).toBe(0.55)
  })

  it('rounds to a tenth of a percent', () => {
    expect(clampSplit(0.45678)).toBe(0.457)
  })

  it('reads anything unreadable as the default', () => {
    expect(clampSplit(Number.NaN)).toBe(DOCUMENT_SPLIT_DEFAULT)
    expect(clampSplit(Number.POSITIVE_INFINITY)).toBe(DOCUMENT_SPLIT_DEFAULT)
  })
})

describe('splitAtPointer', () => {
  // A 1032-wide grid with a 32 gap shares 1000 between the columns.
  it('puts the middle of the gap under the pointer', () => {
    expect(splitAtPointer(516, 1032, 32)).toBe(0.5)
    expect(splitAtPointer(616, 1032, 32)).toBe(0.6)
  })

  it('clamps a pointer past either bound', () => {
    expect(splitAtPointer(0, 1032, 32)).toBe(DOCUMENT_SPLIT_MIN)
    expect(splitAtPointer(1032, 1032, 32)).toBe(DOCUMENT_SPLIT_MAX)
  })

  it('lands where the pointer is, near the old default too', () => {
    expect(splitAtPointer(426, 1032, 32)).toBe(0.41)
  })

  it('answers the default for a container without width', () => {
    expect(splitAtPointer(10, 20, 32)).toBe(DOCUMENT_SPLIT_DEFAULT)
  })
})

describe('measuredSplit', () => {
  // The automatic layout on a 1440 laptop: 924 wide, 32 gap, the form 560.
  it('reads the share the document column has on screen', () => {
    expect(measuredSplit(332, 924, 32)).toBe(0.372)
  })

  it('stays within the bounds and answers the default for a container without width', () => {
    expect(measuredSplit(900, 1032, 32)).toBe(DOCUMENT_SPLIT_MAX)
    expect(measuredSplit(100, 20, 32)).toBe(DOCUMENT_SPLIT_DEFAULT)
  })
})

describe('stepSplit', () => {
  it('moves one step per press, within the bounds', () => {
    expect(stepSplit(0.5, 1)).toBe(0.5 + DOCUMENT_SPLIT_STEP)
    expect(stepSplit(0.5, -1)).toBe(0.5 - DOCUMENT_SPLIT_STEP)
    expect(stepSplit(DOCUMENT_SPLIT_MAX, 1)).toBe(DOCUMENT_SPLIT_MAX)
    expect(stepSplit(DOCUMENT_SPLIT_MIN, -1)).toBe(DOCUMENT_SPLIT_MIN)
  })
})

describe('storedSplit', () => {
  it('reads a stored share', () => {
    expect(storedSplit(0.55)).toBe(0.55)
  })

  it('ignores nothing, other types and shares out of bounds', () => {
    expect(storedSplit(undefined)).toBeNull()
    expect(storedSplit('0.5')).toBeNull()
    expect(storedSplit(0.9)).toBeNull()
    expect(storedSplit(Number.NaN)).toBeNull()
  })
})

describe('splitPercent', () => {
  it('names the share as a whole percent', () => {
    expect(splitPercent(0.4)).toBe(40)
    expect(splitPercent(0.457)).toBe(46)
  })
})
