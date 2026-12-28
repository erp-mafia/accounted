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

import {
  generateEmployeeBackQuestionEmailHtml,
  generateEmployeeBackQuestionEmailSubject,
  generateEmployeeBackQuestionEmailText,
} from '../employee-back-question-templates'
import { sendEmployeeBackQuestionMail } from '../send-employee-back-question'

const data = { companyName: 'Bolaget & Co AB', lastDay: '2026-12-11', pageUrl: 'https://app.accounted.se/anstalld', appName: 'Accounted' }

describe('employee back question mail', () => {
  it('asks whether the person is back, says when the absence ended and what happens without an answer', () => {
    expect(generateEmployeeBackQuestionEmailSubject()).toBe('Är du tillbaka på jobbet i dag?')
    const text = generateEmployeeBackQuestionEmailText(data)
    expect(text).toContain('Din frånvaro hos Bolaget & Co AB gällde till och med fredag 11 december. Är du tillbaka på jobbet i dag?')
    expect(text).toContain('Svarar du inte räknas frånvaron som slut den dagen.')
    expect(text).toContain('Öppna din sida: https://app.accounted.se/anstalld')
  })

  it('never says what kind of absence it was: that stays on the page', () => {
    const text = generateEmployeeBackQuestionEmailText(data) + generateEmployeeBackQuestionEmailHtml(data) + generateEmployeeBackQuestionEmailSubject()
    expect(text).not.toMatch(/sjuk|vab|barn|läkar/i)
  })

  it('escapes the company name in the HTML, and names the employer plainly when the company has no name', () => {
    const html = generateEmployeeBackQuestionEmailHtml({ ...data, companyName: '<b>Bolaget</b>' })
    expect(html).not.toContain('<b>Bolaget</b>')
    expect(html).toContain('href="https://app.accounted.se/anstalld"')
    expect(generateEmployeeBackQuestionEmailText({ ...data, companyName: '' })).toContain('Din frånvaro hos din arbetsgivare gällde')
  })
})

describe('sendEmployeeBackQuestionMail', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const params = { companyId: 'company-1', companyName: 'Bolaget AB', to: 'anna@example.se', requestId: 'req-1', lastDay: '2026-12-11', day: '2026-12-14', log }

  beforeEach(() => {
    vi.clearAllMocks()
    isConfigured.mockReturnValue(true)
    getSender.mockResolvedValue({ fromName: 'Bolaget AB', fromAddress: 'no-reply@example.se', replyTo: null, brand: { appName: 'Accounted' } })
    sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
  })

  it("sends one mail to the login's address, linking to the employee's page, keyed by the report and the day", async () => {
    expect(await sendEmployeeBackQuestionMail(params)).toEqual({ emailSent: true })
    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [mail] = sendEmail.mock.calls[0] as [{ to: string; subject: string; text: string; idempotencyKey: string }]
    expect(mail.to).toBe('anna@example.se')
    expect(mail.subject).toBe('Är du tillbaka på jobbet i dag?')
    expect(mail.text).toContain('Öppna din sida: https://app.accounted.se/anstalld')
    expect(mail.idempotencyKey).toBe('employee-back-question:req-1:2026-12-14')
  })

  it('sends nothing where no mail service is configured, and never throws on a refused send or an unreadable sender', async () => {
    isConfigured.mockReturnValueOnce(false)
    expect(await sendEmployeeBackQuestionMail(params)).toEqual({ emailSent: false })
    expect(sendEmail).not.toHaveBeenCalled()
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rate limited' })
    expect(await sendEmployeeBackQuestionMail(params)).toEqual({ emailSent: false })
    getSender.mockRejectedValueOnce(new Error('boom'))
    expect(await sendEmployeeBackQuestionMail(params)).toEqual({ emailSent: false })
    expect(log.error).toHaveBeenCalledTimes(2)
  })
})
