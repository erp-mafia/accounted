import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { attachSummary, isHeldElsewhereRefusal } from '../UnderlagImportWizard'

// A file whose bytes are already underlag on another verifikat is refused by
// the attach route on purpose. The result step counts it apart from the
// failures, so a folder holding another year's files does not read as a
// broken run, and its row still carries the message naming the verifikat.
describe('underlag result: files already underlag elsewhere', () => {
  it('reads the attach route refusal by its code', () => {
    expect(isHeldElsewhereRefusal({ error: { code: 'UNDERLAG_ALREADY_ELSEWHERE', message: '...' } })).toBe(true)
    expect(isHeldElsewhereRefusal({ error: { code: 'UNDERLAG_REF_MISMATCH' } })).toBe(false)
    expect(isHeldElsewhereRefusal(null)).toBe(false)
    expect(isHeldElsewhereRefusal('Internal Server Error')).toBe(false)
  })

  it('counts attached, already elsewhere and failed apart', () => {
    expect(
      attachSummary([
        { ok: true },
        { ok: true },
        { ok: false, elsewhere: true },
        { ok: false, elsewhere: false },
        { ok: false },
      ]),
    ).toEqual({ linked: 2, elsewhere: 1, companyChanged: 0, failed: 2 })
    expect(attachSummary([])).toEqual({ linked: 0, elsewhere: 0, companyChanged: 0, failed: 0 })
  })

  it('says it in both locales', () => {
    expect(sv.import.underlag_done_elsewhere).toContain('{count, plural,')
    expect(en.import.underlag_done_elsewhere).toContain('{count, plural,')
  })
})
