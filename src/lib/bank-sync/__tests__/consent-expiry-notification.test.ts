import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendEmailResult } from '@/lib/email/service'

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn(), update: vi.fn(), resolveMemberEmail: vi.fn() }))

vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }),
}))
vi.mock('@/lib/branding/service', () => ({ getBranding: () => ({ supportEmail: 'support@example.se', appName: 'Accounted' }) }))
vi.mock('@/lib/notifications/member-email', () => ({ resolveMemberEmail: mocks.resolveMemberEmail }))

import { sendConsentExpiryNotification } from '../consent-expiry-notification'

function makeSupabase() {
  return {
    from: (table: string) => {
      if (table === 'company_settings') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { company_name: 'Nordvik Bygg AB' } }) }) }) }
      }
      return {
        update: (values: unknown) => {
          mocks.update(table, values)
          return { eq: async () => ({ error: null }) }
        },
      }
    },
  } as never
}

const connection = { id: 'conn-1', user_id: 'user-1', company_id: 'co-1', bank_name: 'SEB', last_expiry_notification_at: null }

async function sendWith(result: SendEmailResult) {
  mocks.sendEmail.mockResolvedValue(result)
  await sendConsentExpiryNotification(makeSupabase(), connection, 3, false, 'https://app.test')
}

describe('sendConsentExpiryNotification: the send result decides whether the mail counts as sent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('BANK_CONSENT_EXPIRY_EMAILS', 'true')
    mocks.resolveMemberEmail.mockResolvedValue('agare@example.se')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('records the notification when the provider took the mail', async () => {
    await sendWith({ success: true, provider: 'resend', messageId: 'm-1' })
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
    expect(mocks.update).toHaveBeenCalledWith('bank_connections', { last_expiry_notification_at: expect.any(String) })
  })

  it('does not record a refused mail as sent: nothing went out, so the next run tries again', async () => {
    await sendWith({ success: false, provider: 'resend', error: 'invalid from', outcomeUnknown: false })
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1)
    expect(mocks.update).not.toHaveBeenCalled()
  })

  it('records a mail with no clear answer: it may have arrived, so no run sends it again inside the cooldown', async () => {
    await sendWith({ success: false, provider: 'resend', error: 'timeout', outcomeUnknown: true })
    expect(mocks.update).toHaveBeenCalledWith('bank_connections', { last_expiry_notification_at: expect.any(String) })
  })

  it('reads an absent flag as unknown, not as a refusal', async () => {
    await sendWith({ success: false, error: 'no answer' })
    expect(mocks.update).toHaveBeenCalledWith('bank_connections', { last_expiry_notification_at: expect.any(String) })
  })

  it("mails the person who connected the bank only while they get the company's mail", async () => {
    await sendWith({ success: true, provider: 'resend', messageId: 'm-1' })
    expect(mocks.resolveMemberEmail).toHaveBeenCalledWith(expect.anything(), 'co-1', 'user-1')
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'agare@example.se' }))

    mocks.sendEmail.mockClear()
    mocks.update.mockClear()
    mocks.resolveMemberEmail.mockResolvedValue(null)
    await sendWith({ success: true, provider: 'resend', messageId: 'm-2' })
    expect(mocks.sendEmail).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
  })
})
