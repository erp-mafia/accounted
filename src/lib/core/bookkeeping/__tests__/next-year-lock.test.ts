import { describe, expect, it } from 'vitest'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { nextYearRefusal } from '../next-year-lock'

const NEXT = { id: 'fp-2', period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null }
const LOCKED = { ...NEXT, locked_at: '2026-02-01T00:00:00Z' }
const CLOSED = { ...LOCKED, is_closed: true }
const HELD = { ...NEXT, import_hold: 'imp-1' }

describe('nextYearRefusal', () => {
  it('says nothing about an open next year', () => {
    expect(nextYearRefusal(NEXT)).toBeNull()
  })

  it('names a locked year by its dates and says to unlock it, in both languages', () => {
    const { sv, en } = nextYearRefusal(LOCKED)!

    expect(sv).toContain('Nästa räkenskapsår (2025-01-01 till 2025-12-31) är låst')
    expect(sv).toContain('Lås upp det året under Inställningar → Räkenskapsår')
    expect(en).toContain('The next fiscal year (2025-01-01 to 2025-12-31) is locked')
    expect(en).toContain('Unlock that year under Settings → Fiscal years')
  })

  it('says to reopen a closed year: a closed year cannot be unlocked', () => {
    const { sv, en } = nextYearRefusal(CLOSED)!

    expect(sv).toContain('är stängt')
    expect(sv).toContain('Öppna det året igen under Inställningar → Räkenskapsår')
    expect(sv).not.toMatch(/lås upp/i)
    expect(en).toContain('is closed')
    expect(en).toContain('Reopen that year')
  })

  it.each([LOCKED, CLOSED])('names Klarmarkera for a year closed in an earlier program', (next) => {
    const { sv, en } = nextYearRefusal(next)!
    expect(sv).toContain('redan gjort i ett tidigare program: välj Klarmarkera för det här året i stället')
    expect(en).toContain('(Klarmarkera) instead')
  })

  it('says to wait for, resume or undo an SIE import that still holds the year', () => {
    const { blocker, errorCode, sv, en } = nextYearRefusal(HELD)!

    expect(blocker).toBe('NEXT_PERIOD_IMPORT_UNFINISHED')
    expect(errorCode).toBe('PERIOD_HAS_UNFINISHED_SIE_IMPORT')
    expect(sv).toContain('En SIE-import för nästa räkenskapsår (2025-01-01 till 2025-12-31) är inte klar')
    expect(sv).toMatch(/Vänta tills importen är klar, eller öppna den .* Fortsätt eller Ångra import/)
    expect(sv).not.toMatch(/lås|Klarmarkera/i)
    expect(en).toMatch(/is not finished.*Wait until the import is done, or open it .* resume or undo it/)
  })

  // The API operation and an approved proposal answer through getErrorMessage:
  // the sentence must reach them whole, not as a general "perioden är låst".
  it.each([LOCKED, CLOSED, HELD])('reaches the doors that answer with the thrown message', (next) => {
    const thrown = `Bokslutet kan inte verkställas: ${nextYearRefusal(next)!.sv}`
    expect(getErrorMessage(new Error(thrown), { locale: 'en' })).toBe(thrown)
    expect(getErrorMessage(new Error(thrown), { locale: 'sv' })).toBe(thrown)
  })
})
