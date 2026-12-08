/**
 * The guard of the service period's year catches a day without a year read by
 * hand and a service period given the invoice date's year at a call site, and
 * leaves the readers that go through the home.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/service-period-year.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('service-period-year', () => {
  it.each([
    'const YEARLESS = /^--(\\d{2})-(\\d{2})$/',
    'if (/^--\\d{2}-\\d{2}$/.test(value)) return null',
    'const start = `${invoiceDate.slice(0, 4)}-${servicePeriodStart.slice(2)}`',
    'servicePeriodStart: `${reading.invoice.invoiceDate.slice(0, 4)}${day}`,',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const { invoice, settledBy } = settleServicePeriodYears(byEmail)',
    'const period = statedServicePeriod(reading?.invoice?.servicePeriodStart, reading?.invoice?.servicePeriodEnd)',
    "const year = invoiceDate.slice(0, 4)",
    'servicePeriodStart: z.string().nullable().optional(),',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
