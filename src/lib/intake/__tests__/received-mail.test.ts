/**
 * The key rules every mail door files under (lib/intake/received-mail.ts):
 * a door's own id of a mail is already in the form the arrival stores it in,
 * and where doors share a column it goes under the door's prefix; the
 * intake address's ids carry none.
 */
import { describe, expect, it } from 'vitest'
import { arrivalSourceRef } from '@/lib/intake/arrivals'
import { receivedMailHistoryId, receivedMailKey, receivedMailKeyParts, receivedMailKeyProblem } from '@/lib/intake/received-mail'

describe('receivedMailKey', () => {
  it("puts another door's own id of the mail under the door's prefix", () => {
    expect(receivedMailKey('mailbox', 'msg-1')).toBe('mailbox:msg-1')
    expect(receivedMailKey('upload', 'f'.repeat(64))).toBe(`upload:${'f'.repeat(64)}`)
  })

  it("keeps the intake address's Resend id as it has always been stored", () => {
    expect(receivedMailKey('intake_email', '4ef9a417-02e9-4d39-ad75-9611e0fcc33c')).toBe('4ef9a417-02e9-4d39-ad75-9611e0fcc33c')
  })
})

describe('receivedMailKeyProblem', () => {
  it("takes the intake address's Resend ids as they are stored", () => {
    expect(receivedMailKeyProblem('intake_email', '4ef9a417-02e9-4d39-ad75-9611e0fcc33c')).toBeNull()
  })

  it("takes another door's own id of the mail as it is", () => {
    expect(receivedMailKeyProblem('mailbox', '18c2f4e5a9b0d7e1')).toBeNull()
    expect(receivedMailKeyProblem('upload', 'f'.repeat(64))).toBeNull()
  })

  it.each([
    ['intake_email', 'mailbox:msg-1'],
    ['upload', ''],
    ['mailbox', ' msg-1'],
    ['mailbox', 'msg\u00001'],
    ['mailbox', 'x'.repeat(600)],
  ] as const)('refuses %s under %j', (door, key) => {
    expect(receivedMailKeyProblem(door, key)).toEqual(expect.any(String))
  })
})

describe('arrivalSourceRef', () => {
  it('is the form an arrival stores a reference in: trimmed, without NUL, at most 512 characters', () => {
    expect(arrivalSourceRef(' mailbox:a\u0000b ')).toBe('mailbox:ab')
    expect(arrivalSourceRef('x'.repeat(600))).toHaveLength(512)
    expect(arrivalSourceRef('   ')).toBeNull()
    expect(arrivalSourceRef(null)).toBeNull()
  })
})

describe('receivedMailKeyParts', () => {
  it('reads a key back into its door and the arrival id', () => {
    expect(receivedMailKeyParts(receivedMailKey('mailbox', 'msg-1'))).toEqual({ door: 'mailbox', ref: 'msg-1' })
    expect(receivedMailKeyParts(receivedMailKey('upload', 'sha:abc'))).toEqual({ door: 'upload', ref: 'sha:abc' })
    expect(receivedMailKeyParts(receivedMailKey('intake_email', 'resend-1'))).toEqual({ door: 'intake_email', ref: 'resend-1' })
  })

  it('reads a key with no known door prefix as the intake address', () => {
    expect(receivedMailKeyParts('whatsapp:x')).toEqual({ door: 'intake_email', ref: 'whatsapp:x' })
  })
})

describe('receivedMailHistoryId', () => {
  it("is the intake address's own id, the uuid Resend gave it", () => {
    const id = '4ef9a417-02e9-4d39-ad75-9611e0fcc33c'
    expect(receivedMailHistoryId(receivedMailKey('intake_email', id))).toBe(id)
  })

  // Pinned: a changed id separates a mail from the events it already has.
  it("is a uuid of another door's key, the same every time and the door's own", () => {
    expect(receivedMailHistoryId(receivedMailKey('mailbox', '18c2f4e5a9b0d7e1'))).toBe('90b92f0b-9082-8b44-ad21-28a700ac2883')
    expect(receivedMailHistoryId(receivedMailKey('upload', '18c2f4e5a9b0d7e1'))).toBe('1ed9d0bb-6676-8667-858e-e4eec1146158')
  })
})
