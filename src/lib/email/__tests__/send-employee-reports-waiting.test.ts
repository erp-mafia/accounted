import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendEmail = vi.fn()
const isConfigured = vi.fn()
vi.mock('@/lib/email/company-email-service', () => ({
  getCompanyEmailService: vi.fn(async () => ({ sendEmail, isConfigured })),
}))
const getSender = vi.fn()
vi.mock('@/lib/email/brand-sender', () => ({
  getSenderForCompany: (...args: unknown[]) => getSender(...args),
  getBaseUrlForCompany: vi.fn(async () => 'https://app.accounted.se/'),
}))

import { sendEmployeeReportsWaitingMail } from '../send-employee-reports-waiting'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const params = {
  companyId: 'company-1',
  companyName: 'Bolaget AB',
  recipients: ['anna@example.se', 'erik@example.se'],
  waiting: { expenses: 1, absence: 0, workedHours: 0, payInputs: 0 },
  newCount: 1,
  day: '2026-12-15',
  log,
}

describe('sendEmployeeReportsWaitingMail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isConfigured.mockReturnValue(true)
    getSender.mockResolvedValue({ fromName: 'Bolaget AB', fromAddress: 'no-reply@example.se', replyTo: null, brand: { appName: 'Accounted' } })
    sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  })

  it("sends one mail to each address, as the company's sender, keyed so a second run the same morning sends none", async () => {
    expect(await sendEmployeeReportsWaitingMail(params)).toEqual({ sent: 2, failed: 0 })
    expect(getSender).toHaveBeenCalledWith('company-1')
    const mails = sendEmail.mock.calls.map(([mail]) => mail as { to: string; subject: string; text: string; idempotencyKey: string })
    expect(mails.map((mail) => mail.to)).toEqual(['anna@example.se', 'erik@example.se'])
    expect(mails[0].subject).toBe('Bolaget AB: 1 att godkänna')
    // The brand address without its trailing slash.
    expect(mails[0].text).toContain('Öppna Utlägg: https://app.accounted.se/expenses')
    expect(mails.map((mail) => mail.idempotencyKey)).toEqual([
      'employee-reports-waiting:company-1:2026-12-15:anna@example.se',
      'employee-reports-waiting:company-1:2026-12-15:erik@example.se',
    ])
  })

  it('sends nothing to nobody, or where no mail service is configured', async () => {
    expect(await sendEmployeeReportsWaitingMail({ ...params, recipients: [] })).toEqual({ sent: 0, failed: 0 })
    isConfigured.mockReturnValue(false)
    expect(await sendEmployeeReportsWaitingMail(params)).toEqual({ sent: 0, failed: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('never throws: a refused send is counted and the rest still go, and a sender that cannot be read counts them all', async () => {
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    expect(await sendEmployeeReportsWaitingMail(params)).toEqual({ sent: 1, failed: 1 })
    getSender.mockRejectedValueOnce(new Error('boom'))
    expect(await sendEmployeeReportsWaitingMail(params)).toEqual({ sent: 0, failed: 2 })
    expect(log.error).toHaveBeenCalledTimes(2)
  })
})
