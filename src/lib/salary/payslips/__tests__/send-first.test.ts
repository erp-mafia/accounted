import { describe, expect, it } from 'vitest'
import { payslipsComeFirst } from '../send-first'

const NONE = { sent: 0, failed: 0, skipped: 0 }
const base = { status: 'approved', deliveries: NONE, canSendEmail: true, employeeCount: 3 }

describe('payslipsComeFirst', () => {
  it('an approved run whose payslips have not gone out sends them first', () => {
    expect(payslipsComeFirst(base)).toBe(true)
    expect(payslipsComeFirst({ ...base, deliveries: undefined })).toBe(true)
  })

  it('once a send has been made the pay is next, whatever came of it', () => {
    expect(payslipsComeFirst({ ...base, deliveries: { sent: 3, failed: 0, skipped: 0 } })).toBe(false)
    expect(payslipsComeFirst({ ...base, deliveries: { sent: 2, failed: 1, skipped: 0 } })).toBe(false)
    // Nobody had an address: a resend changes nothing, so the pay is next.
    expect(payslipsComeFirst({ ...base, deliveries: { sent: 0, failed: 0, skipped: 3 } })).toBe(false)
    expect(payslipsComeFirst({ ...base, deliveries: { sent: 0, failed: 3, skipped: 0 } })).toBe(false)
  })

  it('without email to send, or nobody on the run, the pay is next', () => {
    expect(payslipsComeFirst({ ...base, canSendEmail: false })).toBe(false)
    expect(payslipsComeFirst({ ...base, employeeCount: 0 })).toBe(false)
  })

  it('only an approved run: before approval there is nothing to send, after payment the pay is done', () => {
    for (const status of ['draft', 'review', 'paid', 'booked', 'corrected']) {
      expect(payslipsComeFirst({ ...base, status })).toBe(false)
    }
  })
})
