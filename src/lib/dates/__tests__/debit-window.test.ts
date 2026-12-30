import { describe, expect, it } from 'vitest'
import { debitInExecutionWindow, inCreditPeriod } from '../debit-window'

describe('debitInExecutionWindow', () => {
  const order = { requested_execution_date: '2026-10-13' }

  it('is inclusive at both ends', () => {
    expect(debitInExecutionWindow({ date: '2026-10-11' }, order)).toBe(false)
    expect(debitInExecutionWindow({ date: '2026-10-12', value_date: null }, order)).toBe(true)
    expect(debitInExecutionWindow({ date: '2026-10-16', value_date: null }, order)).toBe(true)
    expect(debitInExecutionWindow({ date: '2026-10-17', value_date: null }, order)).toBe(false)
  })

  it('counts the value date as well as the booking date', () => {
    expect(debitInExecutionWindow({ date: '2026-10-17', value_date: '2026-10-16' }, order)).toBe(true)
  })
})

describe('inCreditPeriod', () => {
  const within = (invoice: Parameters<typeof inCreditPeriod>[1], days: string[]) => days.map((day) => inCreditPeriod(day, invoice))

  it('is the invoice date to the due date with five days on either side, both inclusive', () => {
    expect(within({ invoice_date: '2026-10-10', due_date: '2026-11-09' }, ['2026-10-04', '2026-10-05', '2026-11-14', '2026-11-15'])).toEqual([false, true, true, false])
  })

  it('counts thirty days on the side whose date is missing, and holds no day without either', () => {
    expect(within({ due_date: '2026-11-09' }, ['2026-10-04', '2026-10-05', '2026-11-14', '2026-11-15'])).toEqual([false, true, true, false])
    expect(within({ invoice_date: '2026-10-10' }, ['2026-10-04', '2026-10-05', '2026-11-14', '2026-11-15'])).toEqual([false, true, true, false])
    expect(inCreditPeriod('2026-10-10', {})).toBe(false)
  })
})
