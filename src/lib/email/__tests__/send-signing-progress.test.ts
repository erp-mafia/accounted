import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => service }))
const identity = vi.hoisted(() => ({ resolveSigningMailIdentity: vi.fn() }))
vi.mock('@/lib/email/signing-mail-sender', () => identity)

import { sendSigningProgressMail } from '../send-signing-progress'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
const data = {
  companyName: 'Exempel AB',
  title: 'Hyresavtal kontor',
  signerName: 'Bo Berg',
  signers: [
    { name: 'Anna Andersson', role: 'VD', status: 'signed' as const, signedAt: '2026-12-09T09:14:00.000Z' },
    { name: 'Bo Berg', role: null, status: 'pending' as const, signedAt: null },
  ],
  expiresAt: '2026-12-23T09:00:00.000Z',
  reason: null as string | null,
  requestsUrl: 'https://app.accounted.se/arkiv/signeringar',
}
const send = (kind: 'signed' | 'declined', extra: Partial<typeof data> = {}) =>
  sendSigningProgressMail({ kind, companyId: 'company-1', to: 'karin@byra.se', data: { ...data, ...extra }, log: log as never })

beforeEach(() => {
  vi.clearAllMocks()
  service.isConfigured.mockReturnValue(true)
  service.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  identity.resolveSigningMailIdentity.mockResolvedValue({ from: null, fromName: 'Exempel AB via Accounted', fromAddress: null, replyTo: null, platformName: 'Accounted', logo: null })
})

describe('sendSigningProgressMail', () => {
  it('mails "one signed" from the signing identity, to the sender only', async () => {
    expect(await send('signed', { signerName: 'Anna Andersson' })).toEqual({ emailSent: true })
    const mail = service.sendEmail.mock.calls[0]![0]
    expect(mail).toMatchObject({ to: 'karin@byra.se', subject: 'Anna Andersson har signerat: Hyresavtal kontor', fromName: 'Exempel AB via Accounted' })
    expect(mail.html).toContain('Väntar på Bo Berg')
    expect(mail.text).toContain('Visa signeringen: https://app.accounted.se/arkiv/signeringar')
    expect(identity.resolveSigningMailIdentity).toHaveBeenCalledWith('company-1', 'Exempel AB')
    expect(log.info).toHaveBeenCalledWith('signing progress mail sent', { template: 'signing_signer_signed', messageId: 'm-1' })
  })

  it('mails "declined" with the reason, and a brand\'s own reply-to', async () => {
    identity.resolveSigningMailIdentity.mockResolvedValue({ from: null, fromName: 'Byrån', fromAddress: 'no-reply@byran.se', replyTo: 'hej@byran.se', platformName: 'Byrån', logo: null })
    expect(await send('declined', { reason: 'Fel belopp' })).toEqual({ emailSent: true })
    const mail = service.sendEmail.mock.calls[0]![0]
    expect(mail).toMatchObject({ subject: 'Bo Berg avböjde att signera: Hyresavtal kontor', fromAddress: 'no-reply@byran.se', replyTo: 'hej@byran.se' })
    expect(mail.text).toContain('Bo Berg skrev: ”Fel belopp”')
  })

  it('stays the platform\'s own notice when the company has its own sending domain', async () => {
    identity.resolveSigningMailIdentity.mockResolvedValue({ from: { name: 'Exempel AB', address: 'faktura@exempel.example' }, fromName: 'Exempel AB via Accounted', fromAddress: null, replyTo: null, platformName: 'Accounted', logo: null })
    await send('signed')
    const mail = service.sendEmail.mock.calls[0]![0]
    expect(mail.from).toBeUndefined()
    expect(mail.fromName).toBe('Exempel AB via Accounted')
  })

  it('sends nothing when mail is not configured, and says so', async () => {
    service.isConfigured.mockReturnValue(false)
    expect(await send('signed')).toEqual({ emailSent: false })
    expect(service.sendEmail).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledWith('email service not configured: signing progress mail skipped', { template: 'signing_signer_signed' })
  })

  it('answers emailSent false and logs a failed send, never the address', async () => {
    service.sendEmail.mockResolvedValue({ success: false, error: 'rejected' })
    expect(await send('declined')).toEqual({ emailSent: false })
    expect(log.error).toHaveBeenCalledWith('signing progress mail send failed', expect.any(Error), { template: 'signing_signer_declined' })
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('karin@byra.se')
  })
})
