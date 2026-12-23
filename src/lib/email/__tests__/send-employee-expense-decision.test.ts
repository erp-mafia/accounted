import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn()
const isConfigured = vi.fn()
vi.mock('@/lib/email/company-email-service', () => ({
  getCompanyEmailService: vi.fn(async () => ({ sendEmail, isConfigured })),
}))
const getSender = vi.fn()
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: (...args: unknown[]) => getSender(...args),
}))
vi.mock('@/lib/domains/trusted-app-origin', () => ({
  getCanonicalAppOrigin: () => 'https://app.accounted.se',
}))

import { sendEmployeeExpenseDecisionMail } from '../send-employee-expense-decision'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const params = {
  companyId: 'company-1',
  to: 'anna@example.se',
  companyName: 'Bolaget AB',
  decision: 'approved' as const,
  what: 'Taxi Stockholm',
  amount: 459,
  note: null,
  log: log as never,
}

describe('sendEmployeeExpenseDecisionMail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isConfigured.mockReturnValue(true)
    getSender.mockResolvedValue({ fromName: 'Bolaget AB', fromAddress: 'no-reply@example.se', replyTo: null, brand: { appName: 'Accounted' } })
    sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  })

  it('sends one mail to the employee\'s own address, as the company\'s sender, linking to the employee\'s page', async () => {
    expect(await sendEmployeeExpenseDecisionMail(params)).toEqual({ emailSent: true })
    expect(getSender).toHaveBeenCalledWith('company-1')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [mail] = sendEmail.mock.calls[0] as [{ to: string; subject: string; text: string; fromName?: string; replyTo?: string }]
    expect(mail.to).toBe('anna@example.se')
    expect(mail.subject).toBe('Bolaget AB har godkänt ditt utlägg')
    expect(mail.text).toContain('Öppna din sida: https://app.accounted.se/anstalld')
    expect(mail.fromName).toBe('Bolaget AB')
    expect(mail.replyTo).toBeUndefined()
  })

  it('sends nothing where no mail service is configured, and says so in the log', async () => {
    isConfigured.mockReturnValue(false)
    expect(await sendEmployeeExpenseDecisionMail(params)).toEqual({ emailSent: false })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalled()
  })

  it('never throws: a refused send and a sender that cannot be read are logged', async () => {
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    expect(await sendEmployeeExpenseDecisionMail(params)).toEqual({ emailSent: false })
    getSender.mockRejectedValueOnce(new Error('boom'))
    expect(await sendEmployeeExpenseDecisionMail(params)).toEqual({ emailSent: false })
    expect(log.error).toHaveBeenCalledTimes(2)
  })
})
