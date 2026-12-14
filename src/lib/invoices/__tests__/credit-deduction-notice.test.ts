import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  creditDeductionNotice,
  creditDeductionState,
  readCreditDeductionNotice,
  readCreditDeductionState,
} from '../credit-deduction-notice'

const item = (status: string, decided_amount: number | string | null = null) => ({ status, decided_amount })

describe('creditDeductionState', () => {
  it('is decided once Skatteverket paid on the invoice, in full or in part', () => {
    expect(creditDeductionState([item('paid', 3750)])).toBe('decided')
    expect(creditDeductionState([item('rejected'), item('partially_paid', '1200.00')])).toBe('decided')
  })

  it('counts a partly paid begäran whose godkänt belopp for the invoice is not recorded as decided', () => {
    expect(creditDeductionState([item('partially_paid', null)])).toBe('decided')
  })

  it('asks nothing for a partly paid begäran that refused the invoice (godkänt belopp 0)', () => {
    expect(creditDeductionState([item('partially_paid', 0)])).toBeNull()
    expect(creditDeductionState([item('partially_paid', '0.00')])).toBeNull()
  })

  it('tells an uploaded begäran from one whose file is not marked as uploaded', () => {
    expect(creditDeductionState([item('submitted')])).toBe('submitted')
    expect(creditDeductionState([item('cancelled'), item('generated')])).toBe('generated')
    expect(creditDeductionState([item('generated'), item('submitted')])).toBe('submitted')
  })

  it('asks nothing when no begäran carries the invoice, or only a rejected or cancelled one', () => {
    expect(creditDeductionState([])).toBeNull()
    expect(creditDeductionState([item('rejected'), item('cancelled')])).toBeNull()
  })
})

describe('creditDeductionNotice', () => {
  it('names the duty to notify (lag 2009:194 13 §) and SKV 4533 for a decided payout', () => {
    const notice = creditDeductionNotice('decided')
    expect(notice?.code).toBe('ROT_RUT_PAYOUT_DECIDED')
    expect(notice?.message).toContain('snarast underrätta Skatteverket')
    expect(notice?.message).toContain('lag 2009:194 13 §')
    expect(notice?.message).toContain('lag 2020:1066 12 §')
    expect(notice?.message).toContain('SKV 4533')
  })

  it("gives an uploaded begäran Skatteverket's channel for rättelser, not the repayment form", () => {
    const notice = creditDeductionNotice('submitted')
    expect(notice?.code).toBe('ROT_RUT_PAYOUT_SUBMITTED')
    expect(notice?.message).toContain('Ställ en fråga eller lämna ett svar')
    expect(notice?.message).not.toContain('SKV 4533')
  })

  it('points a begäran whose file is not uploaded to Avbryt in Accounted', () => {
    const notice = creditDeductionNotice('generated')
    expect(notice?.code).toBe('ROT_RUT_PAYOUT_NOT_UPLOADED')
    expect(notice?.message).toContain('avbryta begäran')
    expect(notice?.message).not.toContain('SKV 4533')
  })

  it('is null without a state', () => {
    expect(creditDeductionNotice(null)).toBeNull()
  })

  it('writes no em or en dash', () => {
    for (const state of ['decided', 'submitted', 'generated'] as const) {
      expect(creditDeductionNotice(state)?.message).not.toMatch(/[\u2013\u2014]/)
    }
  })
})

describe('readCreditDeductionState', () => {
  it("reads the items that carry the invoice with their begäran's status, scoped to the company", async () => {
    const { supabase, enqueue, findCall, findCalls } = createQueuedMockSupabase()
    enqueue({
      data: [
        { decided_amount: null, request: { status: 'submitted' } },
        { decided_amount: '3750.00', request: [{ status: 'paid' }] },
      ],
    })
    expect(await readCreditDeductionState(supabase as never, 'company-1', 'invoice-1')).toBe('decided')
    expect(findCalls('rot_rut_payout_request_items', 'eq')).toEqual([
      ['invoice_id', 'invoice-1'],
      ['request.company_id', 'company-1'],
    ])
    const select = findCall('rot_rut_payout_request_items', 'select')?.[0] as string
    expect(select).toContain('decided_amount')
    expect(select).toContain('rot_rut_payout_requests!inner')
  })

  it('answers null when the read fails: the notice never stops a credit', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { message: 'boom' } })
    expect(await readCreditDeductionNotice(supabase as never, 'company-1', 'invoice-1')).toBeNull()
  })
})
