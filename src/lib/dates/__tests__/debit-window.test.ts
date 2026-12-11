import { describe, expect, it } from 'vitest'
import { debitInExecutionWindow } from '../debit-window'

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
