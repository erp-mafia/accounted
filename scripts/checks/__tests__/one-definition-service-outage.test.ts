/**
 * The service-outage guard catches a second copy of the rule and a door that
 * reads an outage off the HTTP status alone, and leaves the callers of
 * isOutage and the other questions asked of a status.
 */
import { describe, expect, it } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/service-outage.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('service-outage', () => {
  it.each([
    'const isOutage = (error: { status?: number }) => (error.status ?? 0) >= 500',
    'export function isOutage(error: unknown): boolean {',
    "if (error.code === 'PGRST003') return 'retry'",
    "if (error.name === 'StorageUnknownError') return true",
    'return status >= 500 || status === 429 || status === 408',
    'return status === 429 || status >= 500',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'if (isOutage(error)) throw error',
    "import { isOutage } from '@/lib/errors/outage'",
    'if (response.status >= 500) log.error(message)',
    'if (error.statusCode === 429) await sleep(retryAfterMs)',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
