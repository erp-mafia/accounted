/**
 * The guard of the checks before booking catches a record's total or VAT read
 * straight off the payload, and leaves the readers that go through the home.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/booking-against-underlag.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('booking-against-underlag', () => {
  it.each([
    'const total = payload.total_amount?.normalized',
    'if (Math.abs(booked - record.vat_amount.normalized) > 0.005) warn()',
    "const vat = payload['vat_amount']?.normalized",
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const figures = underlagFigures(record)',
    'const checks = bookingChecks(draft, figures)',
    "total_amount: field(1250, { page: 1, bbox: BOX }),",
    'vat_amount: roundOre(Math.abs(vat)),',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
