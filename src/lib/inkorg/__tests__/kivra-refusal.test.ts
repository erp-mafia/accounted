import { describe, expect, it, vi } from 'vitest'
import { KIVRA_ROLES_WAITS_MS, connectOnceRolesAreRead, kivraBankIdNotice, kivraRefusalNotice } from '../kivra-refusal'

const UNREAD = { ok: false as const, code: 'DIGITAL_MAILBOX_SIGNATORY_BANKID_REQUIRED', message: 'Logga in med BankID.' }
const NOT_SIGNATORY = { ok: false as const, code: 'DIGITAL_MAILBOX_NOT_SIGNATORY', message: 'Be en firmatecknare.' }
const CONNECTED = { ok: true as const, data: 'connected' }

describe('kivraRefusalNotice', () => {
  it('asks for BankID when the right to sign is not proven', () => {
    expect(kivraRefusalNotice(UNREAD, { canBankId: true, afterBankId: false })).toEqual({ kind: 'bankid', why: 'needed' })
  })

  it('says the register is late, not BankID again, when the person has just used it', () => {
    expect(kivraRefusalNotice(UNREAD, { canBankId: true, afterBankId: true })).toEqual({ kind: 'register_late' })
  })

  it('keeps the server sentence where the deployment has no BankID', () => {
    expect(kivraRefusalNotice(UNREAD, { canBankId: false, afterBankId: false })).toEqual({ kind: 'refused', message: UNREAD.message })
  })

  it.each([NOT_SIGNATORY, { code: 'DIGITAL_MAILBOX_ORG_NUMBER_SHARED', message: 'Samma nummer.' }, { code: null, message: 'Fel.' }])(
    'keeps the server sentence for every other refusal ($code)',
    (refusal) => {
      for (const afterBankId of [false, true]) {
        expect(kivraRefusalNotice(refusal, { canBankId: true, afterBankId })).toEqual({ kind: 'refused', message: refusal.message })
      }
    },
  )
})

describe('kivraBankIdNotice', () => {
  it('goes on to connect when BankID went through', () => {
    expect(kivraBankIdNotice(undefined)).toEqual({ kind: 'checking' })
  })

  it('names a BankID that belongs to another account', () => {
    expect(kivraBankIdNotice('already_linked')).toEqual({ kind: 'other_account' })
  })

  it.each([
    ['session_invalid', 'failed'],
    ['Failed to link BankID', 'failed'],
    ['service_unavailable', 'unavailable'],
    ['other_bankid_linked', 'other_bankid'],
  ])('offers BankID again after %s, and says why', (error, why) => {
    expect(kivraBankIdNotice(error)).toEqual({ kind: 'bankid', why })
  })
})

describe('connectOnceRolesAreRead', () => {
  const onScreen = () => false

  it('answers at once when the roles are there', async () => {
    const connect = vi.fn().mockResolvedValue(CONNECTED)
    const wait = vi.fn().mockResolvedValue(undefined)
    await expect(connectOnceRolesAreRead(connect, onScreen, wait)).resolves.toBe(CONNECTED)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
  })

  it('connects again while the roles have not arrived', async () => {
    const connect = vi.fn().mockResolvedValueOnce(UNREAD).mockResolvedValueOnce(UNREAD).mockResolvedValue(CONNECTED)
    const wait = vi.fn().mockResolvedValue(undefined)
    await expect(connectOnceRolesAreRead(connect, onScreen, wait)).resolves.toBe(CONNECTED)
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual(KIVRA_ROLES_WAITS_MS.slice(0, 2))
  })

  it('stops at the first real answer, also a no', async () => {
    const connect = vi.fn().mockResolvedValueOnce(UNREAD).mockResolvedValue(NOT_SIGNATORY)
    await expect(connectOnceRolesAreRead(connect, onScreen, async () => {})).resolves.toBe(NOT_SIGNATORY)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('gives up after the last pause', async () => {
    const connect = vi.fn().mockResolvedValue(UNREAD)
    await expect(connectOnceRolesAreRead(connect, onScreen, async () => {})).resolves.toBe(UNREAD)
    expect(connect).toHaveBeenCalledTimes(KIVRA_ROLES_WAITS_MS.length + 1)
  })

  it('asks nothing more once the row is gone', async () => {
    const connect = vi.fn().mockResolvedValue(UNREAD)
    let gone = false
    const answer = connectOnceRolesAreRead(connect, () => gone, async () => {
      gone = true
    })
    await expect(answer).resolves.toBe(UNREAD)
    expect(connect).toHaveBeenCalledTimes(1)
  })
})
