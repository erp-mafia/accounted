/**
 * The voucher-dated-ahead guard catches a door comparing a verifikat's date
 * with today by hand, in either order, and leaves the import boundary, an
 * as-of filter and dates that are no verifikat date.
 */
import { describe, it, expect } from 'vitest'
import { findRuleLines } from '../one-definition.mjs'
import rule from '../one-definition/voucher-dated-ahead.mjs'

const hits = (line: string) => findRuleLines(line, rule).length > 0

describe('voucher-dated-ahead', () => {
  it.each([
    'if (entryDate > today) warnings.push(datedAhead)',
    'if (input.entry_date > todayIsoStockholm()) return warn()',
    'const ahead = entry_date > todayIso',
    'const ahead = voucherDate > todayStr',
    'if (today < entryDate) return warn()',
    'const ahead = todayIsoStockholm() < body.entry_date',
  ])('catches %s', (line) => {
    expect(hits(line)).toBe(true)
  })

  it.each([
    'return entry.entry_date > todayIsoStockholm(new Date(entry.created_at))',
    'if (entryDate < today) return past()',
    'const booked = lines.filter((l) => l.entry_date <= today)',
    'const [entryDate, setEntryDate] = useState(() => todayIsoStockholm())',
    'if (paymentDate > today) return refuse()',
    'const within = entryDateFrom > today',
  ])('leaves %s', (line) => {
    expect(hits(line)).toBe(false)
  })
})
