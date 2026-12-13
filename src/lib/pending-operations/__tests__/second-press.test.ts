import { describe, expect, it } from 'vitest'
import {
  SECOND_PRESS_HELD,
  SECOND_PRESS_IDLE,
  SECOND_PRESS_MIN_MS,
  SECOND_PRESS_WINDOW_MS,
  isArmed,
  pressSecond,
} from '../second-press'

describe('second press', () => {
  it('arms on the first press and approves on the second', () => {
    const first = pressSecond(SECOND_PRESS_IDLE, 1000)
    expect(first.approve).toBe(false)
    expect(isArmed(first.state, 1000)).toBe(true)

    const second = pressSecond(first.state, 1000 + SECOND_PRESS_MIN_MS)
    expect(second.approve).toBe(true)
    expect(second.state).toEqual(SECOND_PRESS_IDLE)
  })

  it('ignores a second press that comes too soon, so a double click cannot approve', () => {
    const first = pressSecond(SECOND_PRESS_IDLE, 1000)
    const tooSoon = pressSecond(first.state, 1000 + SECOND_PRESS_MIN_MS - 1)
    expect(tooSoon.approve).toBe(false)
    // Still armed from the first press: the next deliberate press approves.
    expect(tooSoon.state).toEqual(first.state)
    expect(pressSecond(tooSoon.state, 1000 + SECOND_PRESS_MIN_MS).approve).toBe(true)
  })

  it('lets the arming lapse, so a much later press arms again instead of approving', () => {
    const first = pressSecond(SECOND_PRESS_IDLE, 1000)
    const late = 1000 + SECOND_PRESS_WINDOW_MS + 1
    expect(isArmed(first.state, late)).toBe(false)
    const again = pressSecond(first.state, late)
    expect(again.approve).toBe(false)
    expect(again.state).toEqual({ armedAt: late })
  })

  it('holds a bulk arming while its summary is read, and still ignores a double click', () => {
    const first = pressSecond(SECOND_PRESS_IDLE, 1000, SECOND_PRESS_HELD)
    expect(first.approve).toBe(false)
    expect(pressSecond(first.state, 1000 + SECOND_PRESS_MIN_MS - 1, SECOND_PRESS_HELD).approve).toBe(false)
    // Minutes later the same arming is still the one the press answers.
    const later = 1000 + 10 * 60_000
    expect(isArmed(first.state, later, SECOND_PRESS_HELD)).toBe(true)
    expect(pressSecond(first.state, later, SECOND_PRESS_HELD)).toEqual({ state: SECOND_PRESS_IDLE, approve: true })
  })
})
