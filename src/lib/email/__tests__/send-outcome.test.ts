import { describe, expect, it, vi } from 'vitest'
import { getEmailService } from '../service'
import { sendOutcome } from '../send-outcome'

// Nothing registers a service: the core build, with no email extension.
vi.mock('@/lib/initialized', () => ({ whenInitialized: async () => {} }))

describe('sendOutcome', () => {
  it('reads only outcomeUnknown false as a refusal: a service that cannot tell is unknown', () => {
    expect(sendOutcome({ success: true })).toBe('sent')
    expect(sendOutcome({ success: false, outcomeUnknown: false })).toBe('refused')
    expect(sendOutcome({ success: false, outcomeUnknown: true })).toBe('unknown')
    expect(sendOutcome({ success: false })).toBe('unknown')
  })

  it('reads a send without an email service as refused: nothing went out', async () => {
    const service = await getEmailService()
    expect(service.isConfigured()).toBe(false)
    const result = await service.sendEmail({ to: 'a@example.com', subject: 's', html: 'h', text: 't' })
    expect(sendOutcome(result)).toBe('refused')
  })
})
