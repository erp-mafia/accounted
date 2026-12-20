import { describe, expect, it } from 'vitest'
import {
  bulkSendErrorCode,
  bulkSendOutcome,
  bulkSendRequest,
  orderBulkSendSteps,
  resendableCount,
  withResends,
  type BulkSendStep,
} from '../bulk-send-steps'

describe('bulkSendRequest: each way through the route the invoice editor sends it by', () => {
  it('sends a draft without its booking review shown, on every way', () => {
    expect(bulkSendRequest({ id: 'inv-1', action: 'issue', way: 'email' })).toEqual({
      url: '/api/invoices/inv-1/send',
      body: { review_shown: false },
    })
    // The e-faktura and mailbox routes take issued invoices too: draft_only
    // refuses one issued elsewhere meanwhile instead of delivering it again.
    expect(bulkSendRequest({ id: 'inv-1', action: 'issue', way: 'peppol' })).toEqual({
      url: '/api/invoices/inv-1/peppol/send',
      body: { review_shown: false, draft_only: true },
    })
    expect(bulkSendRequest({ id: 'inv-1', action: 'issue', way: 'billo' })).toEqual({
      url: '/api/invoices/inv-1/digital-mailbox/send',
      body: { provider: 'billo', review_shown: false, draft_only: true },
    })
  })
})

describe('bulkSendRequest: an issued invoice goes as it stands', () => {
  it('emails a copy through the invoice page\'s resend, and sends the other ways without a review flag', () => {
    expect(bulkSendRequest({ id: 'inv-1', action: 'deliver', way: 'email' })).toEqual({ url: '/api/invoices/inv-1/resend', body: {} })
    expect(bulkSendRequest({ id: 'inv-1', action: 'deliver', way: 'peppol' })).toEqual({
      url: '/api/invoices/inv-1/peppol/send',
      body: {},
    })
    expect(bulkSendRequest({ id: 'inv-1', action: 'deliver', way: 'kivra' })).toEqual({
      url: '/api/invoices/inv-1/digital-mailbox/send',
      body: { provider: 'kivra' },
    })
  })
})

describe('withResends', () => {
  const steps: BulkSendStep[] = [
    { id: 'a', action: 'skip', reason: 'already_sent', way: 'email', lastSentOn: '2026-11-03', resendable: true },
    { id: 'b', action: 'skip', reason: 'already_sent', way: 'peppol', lastSentOn: null, resendable: false },
    { id: 'c', action: 'deliver', way: 'email' },
  ]

  it('sends a copy again only to the emailed invoices the person chose to, and only when asked', () => {
    expect(resendableCount(steps)).toBe(1)
    expect(withResends(steps, false)).toEqual(steps)
    expect(withResends(steps, true)).toEqual([{ id: 'a', action: 'deliver', way: 'email' }, steps[1], steps[2]])
  })
})

describe('orderBulkSendSteps', () => {
  it('sends the drafts before the issued invoices', () => {
    const steps: BulkSendStep[] = [
      { id: 'x', action: 'deliver', way: 'email' },
      { id: 'y', action: 'issue', way: 'email' },
    ]
    const dates: Record<string, string> = { x: '2026-01-01', y: '2026-12-01' }
    expect(orderBulkSendSteps(steps, (id) => dates[id]).map((step) => step.id)).toEqual(['y', 'x'])
  })

  it('sends the drafts by invoice date, ties by id, and leaves the skipped ones out', () => {
    const steps: BulkSendStep[] = [
      { id: 'c', action: 'issue', way: 'email' },
      { id: 'skip', action: 'skip', reason: 'no_way', way: null },
      { id: 'b', action: 'issue', way: 'peppol' },
      { id: 'a', action: 'issue', way: 'email' },
    ]
    const dates: Record<string, string> = { a: '2026-11-02', b: '2026-11-01', c: '2026-11-02', skip: '2026-10-01' }
    expect(orderBulkSendSteps(steps, (id) => dates[id]).map((step) => step.id)).toEqual(['b', 'a', 'c'])
  })
})

describe('bulkSendOutcome', () => {
  it('reads a send that went out, and one that went out with a failed follow-up step', () => {
    expect(bulkSendOutcome(true, 200, { success: true })).toEqual({ state: 'sent', followUpFailed: false })
    expect(bulkSendOutcome(true, 200, { success: true, partial: true })).toEqual({ state: 'sent', followUpFailed: true })
    // The e-faktura says it inside its issuance.
    expect(
      bulkSendOutcome(true, 201, { data: { issuance: { ok: true, partial_failures: [{ step: 'pdf_archive' }] } } }),
    ).toEqual({ state: 'sent', followUpFailed: true })
    expect(bulkSendOutcome(true, 201, { data: { issuance: { ok: true, partial_failures: [] } } })).toEqual({
      state: 'sent',
      followUpFailed: false,
    })
  })

  it('keeps a refusal with its status and body for the message', () => {
    const body = { error: { code: 'INVOICE_SEND_NO_CUSTOMER_EMAIL', message: 'x' } }
    expect(bulkSendOutcome(false, 422, body)).toEqual({ state: 'failed', status: 422, body })
    expect(bulkSendErrorCode(body)).toBe('INVOICE_SEND_NO_CUSTOMER_EMAIL')
    expect(bulkSendErrorCode(null)).toBeNull()
  })

  it('tells a mail that may have arrived from one that was not sent', () => {
    const body = { error: { code: 'INVOICE_SEND_UNCONFIRMED', message: 'x' } }
    expect(bulkSendOutcome(false, 502, body)).toEqual({ state: 'unclear', status: 502, body })
  })
})
