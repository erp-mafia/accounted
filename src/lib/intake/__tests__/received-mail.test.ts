/**
 * The key rules every mail door files under (lib/intake/received-mail.ts):
 * only a door other than the intake address carries a prefix, only its own,
 * and a key is already in the form the arrival stores it in.
 */
import { describe, expect, it } from 'vitest'
import { arrivalSourceRef } from '@/lib/intake/arrivals'
import { receivedMailKey, receivedMailKeyProblem } from '@/lib/intake/received-mail'

describe('receivedMailKey', () => {
  it("puts the door's own id of the mail under the door's prefix", () => {
    expect(receivedMailKey('mailbox', 'msg-1')).toBe('mailbox:msg-1')
    expect(receivedMailKey('upload', 'f'.repeat(64))).toBe(`upload:${'f'.repeat(64)}`)
  })
})

describe('receivedMailKeyProblem', () => {
  it("takes the intake address's Resend ids as they are stored", () => {
    expect(receivedMailKeyProblem('intake_email', '4ef9a417-02e9-4d39-ad75-9611e0fcc33c')).toBeNull()
  })

  it("takes another door's key under its own prefix", () => {
    expect(receivedMailKeyProblem('mailbox', receivedMailKey('mailbox', 'msg-1'))).toBeNull()
    expect(receivedMailKeyProblem('upload', receivedMailKey('upload', 'abc'))).toBeNull()
  })

  it.each([
    ['intake_email', 'mailbox:msg-1'],
    ['mailbox', 'msg-1'],
    ['mailbox', 'upload:msg-1'],
    ['mailbox', 'mailbox:'],
    ['upload', ''],
    ['mailbox', ' mailbox:msg-1'],
    ['mailbox', 'mailbox:msg\u00001'],
    ['mailbox', `mailbox:${'x'.repeat(600)}`],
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
