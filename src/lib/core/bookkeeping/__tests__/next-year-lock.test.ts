import { describe, expect, it } from 'vitest'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { nextYearLockSentences } from '../next-year-lock'

const NEXT = { id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null }
const LOCKED = { ...NEXT, locked_at: '2026-02-01T00:00:00Z' }
const CLOSED = { ...LOCKED, is_closed: true }

describe('nextYearLockSentences', () => {
  it('says nothing about an open next year', () => {
    expect(nextYearLockSentences(NEXT)).toBeNull()
  })

  it('names a locked year by its dates and says to unlock it, in both languages', () => {
    const { sv, en } = nextYearLockSentences(LOCKED)!

    expect(sv).toContain('Nästa räkenskapsår (2025-01-01 till 2025-12-31) är låst')
    expect(sv).toContain('Lås upp det året under Inställningar → Räkenskapsår')
    expect(en).toContain('The next fiscal year (2025-01-01 to 2025-12-31) is locked')
    expect(en).toContain('Unlock that year under Settings → Fiscal years')
  })

  it('says to reopen a closed year: a closed year cannot be unlocked', () => {
    const { sv, en } = nextYearLockSentences(CLOSED)!

    expect(sv).toContain('är stängt')
    expect(sv).toContain('Öppna det året igen under Inställningar → Räkenskapsår')
    expect(sv).not.toMatch(/lås upp/i)
    expect(en).toContain('is closed')
    expect(en).toContain('Reopen that year')
  })

  it.each([LOCKED, CLOSED])('names Klarmarkera for a year closed in an earlier program', (next) => {
    const { sv, en } = nextYearLockSentences(next)!
    expect(sv).toContain('redan gjort i ett tidigare program: välj Klarmarkera för det här året i stället')
    expect(en).toContain('(Klarmarkera) instead')
  })

  // The API operation and an approved proposal answer through getErrorMessage:
  // the sentence must reach them whole, not as a general "perioden är låst".
  it.each([LOCKED, CLOSED])('reaches the doors that answer with the thrown message', (next) => {
    const thrown = `Bokslutet kan inte verkställas: ${nextYearLockSentences(next)!.sv}`
    expect(getErrorMessage(new Error(thrown), { locale: 'en' })).toBe(thrown)
    expect(getErrorMessage(new Error(thrown), { locale: 'sv' })).toBe(thrown)
  })
})
