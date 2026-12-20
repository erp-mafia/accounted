import { describe, expect, it } from 'vitest'
import { sendOutcome } from '../send-outcome'

describe('sendOutcome', () => {
  it('reads only outcomeUnknown false as a refusal: a service that cannot tell is unknown', () => {
    expect(sendOutcome({ success: true })).toBe('sent')
    expect(sendOutcome({ success: false, outcomeUnknown: false })).toBe('refused')
    expect(sendOutcome({ success: false, outcomeUnknown: true })).toBe('unknown')
    expect(sendOutcome({ success: false })).toBe('unknown')
  })
})
