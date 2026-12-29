import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { readCreditNoteCreditUsed } from '../credit-note-credit-used'
import { planCreditNoteRefund } from '../credit-note-refund-plan'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

// An invoice of 10 000 credited by 300 and later by 5 000.
const first = {
  id: 'cn-1', status: 'sent', creation_complete: true, total: -300, currency: 'SEK',
  journal_entry_id: 'je-1', created_at: '2026-10-01T09:00:00+00:00',
}
const second = {
  id: 'cn-2', status: 'sent', creation_complete: true, total: -5000, currency: 'SEK',
  journal_entry_id: 'je-2', created_at: '2026-10-05T09:00:00+00:00',
}
const used = () => readCreditNoteCreditUsed(supabase as never, 'company-1', [second, first])

/** A payment row on another invoice that names the first credit note's verifikat. */
const setOff = (over: Record<string, unknown> = {}) => ({
  id: 'pay-1', invoice_id: 'inv-other', journal_entry_id: 'je-1', amount: 300, currency: 'SEK',
  payment_exchange_rate: null, payment_date: '2026-10-01', ...over,
})

describe('readCreditNoteCreditUsed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
  })

  it('reads every credit note in one go, and nothing more when none paid another invoice', async () => {
    enqueue({ data: [] })
    expect(await used()).toEqual(new Map())
    expect(findCalls('invoice_payments', 'in')).toEqual([['journal_entry_id', ['je-2', 'je-1']]])
    expect(findCalls('invoice_payments', 'eq')).toEqual([['company_id', 'company-1']])
    expect(supabase.rpc).not.toHaveBeenCalled()
  })

  it('names the credit note whose verifikat paid another invoice', async () => {
    enqueue({ data: [setOff({ amount: 200 })] })
    enqueue({ data: [] })
    expect(await used()).toEqual(new Map([['cn-1', 200]]))
  })

  it('counts what 1510 carried for the paid invoice, öre and all', async () => {
    // 299,75 issued as 300 on 1510: its row says 299,75 and the credit's 300 are gone.
    enqueue({ data: [setOff({ amount: 299.75 })] })
    enqueue({
      data: [{
        invoice_id: 'inv-other', sek: 300, currency: 'SEK', total: 299.75, deduction_total: 0,
        payments: [{ id: 'pay-1', journal_entry_id: 'je-1', amount: 299.75, voucher_before: 0 }],
      }],
    })
    const credit = (await used())!
    expect(credit).toEqual(new Map([['cn-1', 300]]))
    // The customer paid the 9 700 left: of the 5 000 credited then, 300 pay what the first credit no longer does.
    expect(planCreditNoteRefund(second, { total: 10000, paid_amount: 9700, credit_notes: [first, second] }, credit))
      .toMatchObject({ ok: true, owed: 4700 })
  })

  it('leaves nothing to pay back of a rounded credit whose whole 1510 paid another invoice', async () => {
    // 1 000,25 issued, paid and credited as 1 000: the credit's 1 000 paid another invoice.
    const rounded = { ...first, total: -1000.25 }
    enqueue({ data: [setOff({ amount: 1000 })] })
    enqueue({ data: [{ invoice_id: 'cn-1', sek: -1000, currency: 'SEK', total: -1000.25, deduction_total: 0, payments: [] }] })
    const credit = (await readCreditNoteCreditUsed(supabase as never, 'company-1', [rounded]))!
    expect(planCreditNoteRefund(rounded, { total: 1000.25, paid_amount: 1000.25, credit_notes: [rounded] }, credit))
      .toMatchObject({ ok: false, code: 'CREDIT_NOTE_REFUND_NOTHING_OWED' })
  })

  it('counts the whole credit when it paid an invoice in another currency', async () => {
    enqueue({ data: [setOff({ amount: 27.5, currency: 'EUR', payment_exchange_rate: 10.909091 })] })
    enqueue({ data: [] })
    expect(await used()).toEqual(new Map([['cn-1', 300]]))
  })

  it('answers null for a row it cannot read as kronor, and throws on a failed read', async () => {
    enqueue({ data: [setOff({ amount: 27.5, currency: 'EUR' })] })
    expect(await used()).toBeNull()
    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(used()).rejects.toThrow()
  })

  it('reads nothing for credit notes without a verifikat', async () => {
    expect(await readCreditNoteCreditUsed(supabase as never, 'company-1', [{ ...first, journal_entry_id: null }])).toEqual(new Map())
    expect(supabase.from).not.toHaveBeenCalled()
  })
})
