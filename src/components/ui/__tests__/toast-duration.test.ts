import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  TOAST_DEFAULT_MS,
  TOAST_MAX_MS,
  TOAST_MIN_MS,
  toastDurationMs,
  toastTextLength,
} from '../toast-duration'

describe('toastDurationMs', () => {
  it('lets a short confirmation leave after three seconds', () => {
    expect(toastDurationMs({ title: 'Godkänt' })).toBe(3000)
    expect(toastDurationMs({ title: 'Bokfört', description: 'Verifikat A 12' })).toBe(3000)
    expect(toastDurationMs({ variant: 'success', title: 'Sparat' })).toBe(3000)
    expect(toastDurationMs({ variant: 'default', title: 'Sparat' })).toBe(3000)
  })

  it('gives longer text more time to be read', () => {
    const sixty = 'x'.repeat(60)
    expect(toastDurationMs({ title: sixty })).toBe(4000)
    expect(toastDurationMs({ title: 'x'.repeat(30), description: 'y'.repeat(30) })).toBe(4000)
    expect(toastDurationMs({ title: sixty })).toBeGreaterThan(toastDurationMs({ title: 'x'.repeat(45) }))
  })

  it('never goes under three seconds and never over the time toasts had before', () => {
    for (const length of [0, 1, 40, 41, 79, 80, 81, 500]) {
      const ms = toastDurationMs({ title: 'x'.repeat(length) })
      expect(ms).toBeGreaterThanOrEqual(TOAST_MIN_MS)
      expect(ms).toBeLessThanOrEqual(TOAST_DEFAULT_MS)
    }
    expect(toastDurationMs({})).toBe(TOAST_MIN_MS)
    expect(toastDurationMs({ title: 'x'.repeat(500) })).toBe(TOAST_DEFAULT_MS)
  })

  it('keeps a short error on screen as long as before', () => {
    expect(toastDurationMs({ variant: 'destructive', title: 'Fel' })).toBe(TOAST_DEFAULT_MS)
    // 80 characters is what five seconds holds at this reading speed.
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(80) })).toBe(TOAST_DEFAULT_MS)
  })

  it('keeps an error with a long reason until it can be read', () => {
    // A title, the reason and the support reference: 20 + 100 + 40 characters.
    const ms = toastDurationMs({
      variant: 'destructive',
      title: 'x'.repeat(20),
      description: `${'y'.repeat(100)} · ${'z'.repeat(37)}`,
    })
    expect(ms).toBe(9000)
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(94) })).toBe(5700)
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(200) })).toBeGreaterThan(
      toastDurationMs({ variant: 'destructive', title: 'x'.repeat(120) }),
    )
  })

  it('never shows an error under five seconds or over fifteen', () => {
    for (const length of [0, 1, 40, 80, 81, 279, 280, 281, 5000]) {
      const ms = toastDurationMs({ variant: 'destructive', title: 'x'.repeat(length) })
      expect(ms).toBeGreaterThanOrEqual(TOAST_DEFAULT_MS)
      expect(ms).toBeLessThanOrEqual(TOAST_MAX_MS)
    }
    expect(toastDurationMs({ variant: 'destructive' })).toBe(TOAST_DEFAULT_MS)
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(280) })).toBe(TOAST_MAX_MS)
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(5000) })).toBe(TOAST_MAX_MS)
  })

  it('keeps a short toast with a button (undo, open, retry) on screen as long as before', () => {
    expect(toastDurationMs({ title: 'Borttagen', hasAction: true })).toBe(TOAST_DEFAULT_MS)
  })

  it('gives a toast with a button the same reading time, floor and ceiling as an error', () => {
    for (const length of [0, 80, 94, 200, 280, 5000]) {
      const title = 'x'.repeat(length)
      expect(toastDurationMs({ title, hasAction: true })).toBe(toastDurationMs({ variant: 'destructive', title }))
    }
    expect(toastDurationMs({ title: 'x'.repeat(120), hasAction: true })).toBe(7000)
  })

  it('leaves a plain confirmation at five seconds at most, however long', () => {
    expect(toastDurationMs({ title: 'x'.repeat(280) })).toBe(TOAST_DEFAULT_MS)
    expect(toastDurationMs({ variant: 'success', title: 'x'.repeat(280) })).toBe(TOAST_DEFAULT_MS)
  })

  it('keeps the full time when the text cannot be measured', () => {
    const element = createElement('span', null, 'Klart')
    expect(toastDurationMs({ title: element })).toBe(TOAST_DEFAULT_MS)
    expect(toastDurationMs({ title: 'Klart', description: ['a', element] })).toBe(TOAST_DEFAULT_MS)
  })

  it('keeps five seconds for an error or a toast with a button whose text cannot be measured', () => {
    const element = createElement('span', null, 'x'.repeat(300))
    expect(toastDurationMs({ variant: 'destructive', title: element })).toBe(TOAST_DEFAULT_MS)
    expect(toastDurationMs({ variant: 'destructive', title: 'x'.repeat(300), description: element })).toBe(TOAST_DEFAULT_MS)
    expect(toastDurationMs({ title: element, hasAction: true })).toBe(TOAST_DEFAULT_MS)
  })
})

describe('toastTextLength', () => {
  it('counts strings, numbers and arrays of them', () => {
    expect(toastTextLength('  Sparat  ')).toBe(6)
    expect(toastTextLength(1234)).toBe(4)
    expect(toastTextLength(['Sparat', ' ', 12])).toBe(8)
    expect(toastTextLength(null)).toBe(0)
    expect(toastTextLength(undefined)).toBe(0)
    expect(toastTextLength(false)).toBe(0)
  })

  it('answers null for anything that is not plain text', () => {
    expect(toastTextLength(createElement('b', null, 'x'))).toBeNull()
    expect(toastTextLength({ code: 'X', message: 'y' } as never)).toBeNull()
  })
})

describe('where the duration is set', () => {
  const source = readFileSync(path.resolve(__dirname, '../use-toast.tsx'), 'utf8')

  it('is the toast() helper, and a caller-set duration wins', () => {
    expect(source).toMatch(/duration: props\.duration \?\? toastDurationMs\(/)
  })
})
