import { describe, expect, it } from 'vitest'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { payslipSendSummary } from '../send-summary'

describe('payslipSendSummary', () => {
  it('every payslip sent: titled as sent, as before', () => {
    expect(payslipSendSummary({ sent: 3, skipped: 0 })).toEqual({
      title: 'toast_payslips_sent',
      detail: 'toast_payslips_sent_detail',
      values: { sent: 3, skipped: 0, failed: 0 },
      reasons: [],
      destructive: false,
    })
  })

  it('nothing sent and every send failed: titled as not sent, with the failed count and every reason', () => {
    expect(payslipSendSummary({ sent: 0, skipped: 0, errors: ['A B: refused', 'C D: refused'] })).toEqual({
      title: 'toast_payslips_send_failed',
      detail: 'toast_payslips_sent_detail_failed',
      values: { sent: 0, skipped: 0, failed: 2 },
      reasons: ['A B: refused', 'C D: refused'],
      destructive: true,
    })
  })

  it('some sent and some failed: titled as sent with errors, with the failed count and the reason', () => {
    expect(payslipSendSummary({ sent: 2, skipped: 1, errors: ['A B: refused'] })).toEqual({
      title: 'toast_payslips_sent_with_errors',
      detail: 'toast_payslips_sent_detail_failed',
      values: { sent: 2, skipped: 1, failed: 1 },
      reasons: ['A B: refused'],
      destructive: true,
    })
  })

  it.each([
    ['alone', { sent: 0, skipped: 0, unconfirmed: 1, errors: ['A B: kan ha kommit fram'] }, 0],
    ['next to sent and failed ones', { sent: 2, skipped: 1, unconfirmed: 1, errors: ['A B: kan ha kommit fram', 'C D: refused'] }, 1],
  ])('an email that may have arrived is never titled or counted as failed: %s', (_, answer, failed) => {
    expect(payslipSendSummary(answer)).toEqual({
      title: 'toast_payslips_send_unclear',
      detail: 'toast_payslips_sent_detail_unclear',
      values: { sent: answer.sent, skipped: answer.skipped, failed, unconfirmed: 1 },
      reasons: answer.errors,
      destructive: true,
    })
  })

  it('nobody had an address: nothing went out, so it is not titled as sent', () => {
    expect(payslipSendSummary({ sent: 0, skipped: 3 })).toEqual({
      title: 'toast_payslips_send_failed',
      detail: 'toast_payslips_sent_detail',
      values: { sent: 0, skipped: 3, failed: 0 },
      reasons: [],
      destructive: true,
    })
  })

  it('an empty error list is no failure', () => {
    const summary = payslipSendSummary({ sent: 1, skipped: 0, errors: [] })
    expect(summary.title).toBe('toast_payslips_sent')
    expect(summary.detail).toBe('toast_payslips_sent_detail')
    expect(summary.destructive).toBe(false)
  })

  it('every key it can pick exists in both languages, and the failed detail names the count', () => {
    const answers = [
      { sent: 1, skipped: 0 },
      { sent: 1, skipped: 0, errors: ['x'] },
      { sent: 0, skipped: 0, errors: ['x'] },
      { sent: 0, skipped: 0, unconfirmed: 1, errors: ['x'] },
    ]
    for (const messages of [sv, en]) {
      const run = messages.salary_run as Record<string, string>
      for (const answer of answers) {
        const summary = payslipSendSummary(answer)
        expect(run[summary.title]).toBeTruthy()
        expect(run[summary.detail]).toBeTruthy()
      }
      expect(run.toast_payslips_sent_detail_failed).toContain('{failed}')
    }
  })
})
