/**
 * crm#1216: a salary run marked paid and booked days before its payment date
 * posted a bank payout that had not happened, with nothing asking first.
 */
import { describe, it, expect } from 'vitest'
import {
  isPaymentDateAhead,
  needsFuturePayoutConfirm,
  needsPassedPayoutConfirm,
  paymentDateAheadRefusal,
  paymentDatePassedRefusal,
  suggestedPayoutDate,
} from '../payout-date'

describe('isPaymentDateAhead', () => {
  const today = '2026-10-15'

  it('is true for a payment date after today', () => {
    expect(isPaymentDateAhead('2026-10-23', today)).toBe(true)
    expect(isPaymentDateAhead('2026-10-16', today)).toBe(true)
  })

  it('is false on the payment date itself and after it', () => {
    expect(isPaymentDateAhead('2026-10-15', today)).toBe(false)
    expect(isPaymentDateAhead('2026-09-25', today)).toBe(false)
  })

  it('compares across a month and a year boundary', () => {
    expect(isPaymentDateAhead('2027-01-02', '2026-12-31')).toBe(true)
    expect(isPaymentDateAhead('2026-12-31', '2027-01-02')).toBe(false)
  })

  it('is false without a payment date', () => {
    expect(isPaymentDateAhead(null, today)).toBe(false)
    expect(isPaymentDateAhead(undefined, today)).toBe(false)
    expect(isPaymentDateAhead('', today)).toBe(false)
  })

  it('defaults to the Stockholm calendar day', () => {
    expect(isPaymentDateAhead('1999-01-01')).toBe(false)
    expect(isPaymentDateAhead('2999-01-01')).toBe(true)
  })
})

describe('needsFuturePayoutConfirm', () => {
  const today = '2026-10-15'

  it('asks when the run pays out and the payment date is ahead (the crm#1216 case)', () => {
    expect(needsFuturePayoutConfirm('2026-10-23', false, today)).toBe(true)
  })

  it('goes straight on once the payment date has come', () => {
    expect(needsFuturePayoutConfirm('2026-10-15', false, today)).toBe(false)
    expect(needsFuturePayoutConfirm('2026-10-01', false, today)).toBe(false)
  })

  it('never asks for a run with no payout: there is nothing to have paid', () => {
    expect(needsFuturePayoutConfirm('2026-10-23', true, today)).toBe(false)
  })
})

describe('needsPassedPayoutConfirm (Godkänn on or after the payment date)', () => {
  const today = '2026-11-25'

  it('asks when the payment date is today', () => {
    expect(needsPassedPayoutConfirm('2026-11-25', false, today)).toBe(true)
  })

  it('asks when the payment date has passed', () => {
    expect(needsPassedPayoutConfirm('2026-11-24', false, today)).toBe(true)
    expect(needsPassedPayoutConfirm('2025-12-25', false, today)).toBe(true)
  })

  it('goes straight on while the payment date is ahead', () => {
    expect(needsPassedPayoutConfirm('2026-11-26', false, today)).toBe(false)
  })

  it('never asks for a run with no payout: nothing leaves the bank', () => {
    expect(needsPassedPayoutConfirm('2026-11-25', true, today)).toBe(false)
  })

  it('never asks without a payment date', () => {
    expect(needsPassedPayoutConfirm(null, false, today)).toBe(false)
    expect(needsPassedPayoutConfirm(undefined, false, today)).toBe(false)
    expect(needsPassedPayoutConfirm('', false, today)).toBe(false)
  })
})

describe('suggestedPayoutDate', () => {
  it('is the next banking day after today', () => {
    expect(suggestedPayoutDate('2026-11-25')).toBe('2026-11-26') // Wednesday: Thursday
    expect(suggestedPayoutDate('2026-11-27')).toBe('2026-11-30') // Friday: Monday
  })

  it('skips Swedish holidays, into the next month when it must', () => {
    expect(suggestedPayoutDate('2026-12-23')).toBe('2026-12-28')
    expect(suggestedPayoutDate('2026-04-30')).toBe('2026-05-04') // Första maj, then the weekend
  })
})

describe('paymentDateAheadRefusal (the server-side rule every door shares)', () => {
  const today = '2026-10-15'
  const run = { payment_date: '2026-10-23', total_net: 23000 }

  it('refuses a payout ahead of its payment date without the confirmation', () => {
    expect(paymentDateAheadRefusal(run, undefined, today)).toEqual({
      ok: false,
      code: 'SALARY_RUN_PAYMENT_DATE_AHEAD_UNCONFIRMED',
      details: { payment_date: '2026-10-23', today },
    })
    expect(paymentDateAheadRefusal(run, false, today)).not.toBeNull()
  })

  it('lets a confirmed one through', () => {
    expect(paymentDateAheadRefusal(run, true, today)).toBeNull()
  })

  it('lets the payment date itself and any later day through', () => {
    expect(paymentDateAheadRefusal({ ...run, payment_date: today }, undefined, today)).toBeNull()
    expect(paymentDateAheadRefusal(run, undefined, '2026-10-24')).toBeNull()
  })

  it('never refuses a run with nothing paid out (net rounds to 0 öre)', () => {
    expect(paymentDateAheadRefusal({ ...run, total_net: 0 }, undefined, today)).toBeNull()
    expect(paymentDateAheadRefusal({ ...run, total_net: 0.004 }, undefined, today)).toBeNull()
    expect(paymentDateAheadRefusal({ ...run, total_net: null }, undefined, today)).toBeNull()
  })
})

describe('paymentDatePassedRefusal (Godkänn\'s question at a door with no dialog)', () => {
  const today = '2026-11-25'
  const run = { payment_date: '2026-11-25', total_net: 23000 }

  it('refuses a payment date today or passed without the confirmation, naming the first banking day', () => {
    expect(paymentDatePassedRefusal(run, undefined, today)).toEqual({
      ok: false,
      code: 'SALARY_RUN_PAYMENT_DATE_PASSED_UNCONFIRMED',
      details: { payment_date: '2026-11-25', today, suggested_payment_date: '2026-11-26' },
    })
    expect(paymentDatePassedRefusal({ ...run, payment_date: '2026-10-25' }, false, today)).not.toBeNull()
  })

  it('lets a confirmed one through with the date as it is', () => {
    expect(paymentDatePassedRefusal(run, true, today)).toBeNull()
  })

  it('lets a payment date still ahead through', () => {
    expect(paymentDatePassedRefusal({ ...run, payment_date: '2026-11-26' }, undefined, today)).toBeNull()
  })

  it('never refuses a run with nothing paid out, or without a payment date', () => {
    expect(paymentDatePassedRefusal({ ...run, total_net: 0 }, undefined, today)).toBeNull()
    expect(paymentDatePassedRefusal({ ...run, total_net: 0.004 }, undefined, today)).toBeNull()
    expect(paymentDatePassedRefusal({ ...run, payment_date: null }, undefined, today)).toBeNull()
  })
})
