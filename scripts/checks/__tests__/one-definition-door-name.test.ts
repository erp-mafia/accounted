/**
 * The door-name guard catches a surface reading the doors' names from their
 * messages itself, and leaves the calls of the one home and the other
 * intake reads alone.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/door-name.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('door-name', () => {
  it.each([
    "const tDoor = useTranslations('intake_sources')",
    'const tDoor = await getTranslations("intake_sources")',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'const doorName = useDoorName()',
    "return t('gjort_door_other', { door: doorName(row.door), time: arrived })",
    "const tArrivals = useTranslations('inbox_arrivals')",
    "import { intakeSourceForInboxItem } from '@/lib/intake/sources'",
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
