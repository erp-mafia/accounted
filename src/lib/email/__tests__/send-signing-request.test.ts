import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ isConfigured: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => service }))
const identity = vi.hoisted(() => ({ resolveSigningMailIdentity: vi.fn() }))
vi.mock('@/lib/email/signing-mail-sender', () => identity)

import { sendSigningRequestMail } from '../send-signing-request'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() }
const params = {
  companyId: 'company-1',
  companyName: 'Arcim Technology AB',
  requester: 'Anna Andersson',
  title: 'Testavtal',
  email: 'emil@example.se',
  url: 'https://app.accounted.se/signera/tok_en',
  expiresAt: '2026-11-05T08:18:00.000Z',
  message: null,
  pageCount: 3,
  signerCount: 2,
  log: log as never,
}

beforeEach(() => {
  vi.clearAllMocks()
  service.isConfigured.mockReturnValue(true)
  service.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  identity.resolveSigningMailIdentity.mockResolvedValue({
    from: null,
    fromName: 'Arcim Technology AB via Accounted',
    fromAddress: null,
    replyTo: null,
    platformName: 'Accounted',
    logo: { src: 'https://storage.example.test/logos/c/logo-1.png', width: 47, height: 48 },
  })
})

describe('sendSigningRequestMail', () => {
  it('mails the link as "<company> via <platform>" with the logo and the document card', async () => {
    expect(await sendSigningRequestMail(params)).toEqual({ emailSent: true })
    expect(identity.resolveSigningMailIdentity).toHaveBeenCalledWith('company-1', 'Arcim Technology AB')
    const [sent] = service.sendEmail.mock.calls[0]!
    expect(sent).toMatchObject({ to: 'emil@example.se', subject: 'Signera: Testavtal', fromName: 'Arcim Technology AB via Accounted' })
    expect(sent.from).toBeUndefined()
    expect(sent.fromAddress).toBeUndefined()
    expect(sent.html).toContain('Anna Andersson på Arcim Technology AB ber dig signera ett dokument')
    expect(sent.html).toContain('3 sidor &middot; 2 undertecknare &middot; gäller till 5 november kl. 09:18')
    expect(sent.html).toContain('<img src="https://storage.example.test/logos/c/logo-1.png" width="47" height="48"')
    expect(sent.text).toContain('Läs och signera: https://app.accounted.se/signera/tok_en')
    // The URL carries the token and the address is the signer's: neither is logged.
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('tok_en')
    expect(JSON.stringify(log.info.mock.calls)).not.toContain('@')
  })

  it('marks a reminder in the subject and the heading', async () => {
    await sendSigningRequestMail({ ...params, reminder: true, pageCount: undefined })
    const [sent] = service.sendEmail.mock.calls[0]!
    expect(sent.subject).toBe('Signera: Testavtal (påminnelse)')
    expect(sent.html).toContain('väntar på din underskrift')
    expect(sent.html).toContain('>2 undertecknare &middot; gäller till')
  })

  it.each([false, true])('sends from the company\'s own domain, and a reply goes to the person who sent it, not to a brand (reminder: %s)', async (reminder) => {
    identity.resolveSigningMailIdentity.mockResolvedValue({
      from: { name: 'Bolaget AB', address: 'faktura@bolaget.example' },
      fromName: 'Byrån Ekonomi',
      fromAddress: 'noreply@byran.example',
      replyTo: 'kontakt@byran.example',
      platformName: 'Byrån Ekonomi',
      logo: null,
    })
    await sendSigningRequestMail({ ...params, reminder, replyTo: 'anna@bolaget.example' })
    expect(service.sendEmail.mock.calls[0]![0]).toMatchObject({
      from: { name: 'Bolaget AB', address: 'faktura@bolaget.example' },
      replyTo: 'anna@bolaget.example',
    })
  })

  it('does not use the own domain when there is no one to reply to: the mail goes as without it', async () => {
    identity.resolveSigningMailIdentity.mockResolvedValue({
      from: { name: 'Bolaget AB', address: 'faktura@bolaget.example' },
      fromName: 'Byrån Ekonomi',
      fromAddress: 'noreply@byran.example',
      replyTo: 'kontakt@byran.example',
      platformName: 'Byrån Ekonomi',
      logo: null,
    })
    await sendSigningRequestMail({ ...params, replyTo: null })
    const [sent] = service.sendEmail.mock.calls[0]!
    expect(sent.from).toBeUndefined()
    expect(sent).toMatchObject({ fromAddress: 'noreply@byran.example', replyTo: 'kontakt@byran.example' })
  })

  it('keeps a brand\'s own reply-to when the company has no domain of its own', async () => {
    identity.resolveSigningMailIdentity.mockResolvedValue({ from: null, fromName: 'Byrån Ekonomi', fromAddress: 'noreply@byran.example', replyTo: 'kontakt@byran.example', platformName: 'Byrån Ekonomi', logo: null })
    await sendSigningRequestMail({ ...params, replyTo: 'anna@bolaget.example' })
    expect(service.sendEmail.mock.calls[0]![0]).toMatchObject({ fromAddress: 'noreply@byran.example', replyTo: 'kontakt@byran.example' })
  })

  it('answers emailSent false, and never throws, when the mail does not go out', async () => {
    service.sendEmail.mockResolvedValue({ success: false, error: 'bounced' })
    expect(await sendSigningRequestMail(params)).toEqual({ emailSent: false })
    service.isConfigured.mockReturnValue(false)
    expect(await sendSigningRequestMail(params)).toEqual({ emailSent: false })
    expect(identity.resolveSigningMailIdentity).toHaveBeenCalledTimes(1)
  })
})
