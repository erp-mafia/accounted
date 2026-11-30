import { describe, it, expect } from 'vitest'
import {
  voucherSeriesSentence,
  withoutPersonPercent,
  type VoucherSeriesSummary,
  type VoucherSeriesWords,
} from '../voucher-series-sentence'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'

/** The words the list builds from its messages, the way next-intl fills {placeholders}. */
function wordsFrom(messages: Record<string, string>): VoucherSeriesWords {
  const t = (key: string, values: Record<string, string | number> = {}) =>
    messages[key].replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? `{${name}}`))
  return {
    range: (from, to) => t('series_range', { from, to }),
    vouchers: (count) => t('series_vouchers', { count }),
    noGaps: t('series_no_gaps'),
    withoutPerson: (percent) => t('series_without_person', { percent }),
  }
}

const SV = wordsFrom(sv.journal_list as Record<string, string>)
const EN = wordsFrom(en.journal_list as Record<string, string>)

const summary = (patch: Partial<VoucherSeriesSummary> = {}): VoucherSeriesSummary => ({
  ranges: [{ series: 'A', first: 1, last: 412 }],
  gaps: 0,
  booked: 412,
  withoutPerson: 152,
  ...patch,
})

describe('voucherSeriesSentence', () => {
  it('names the series range, no gaps and the share without a person', () => {
    expect(voucherSeriesSentence(summary(), SV)).toBe('A1 till A412, inga luckor · 37 % utan person')
    expect(voucherSeriesSentence(summary(), EN)).toBe('A1 to A412, no gaps · 37% without a person')
  })

  it('says nothing about gaps when the year has one: the gap notice raises it', () => {
    expect(voucherSeriesSentence(summary({ gaps: 2 }), SV)).toBe('A1 till A412 · 37 % utan person')
  })

  it('names two series in series order', () => {
    const two = summary({
      ranges: [
        { series: 'B', first: 1, last: 30 },
        { series: 'A', first: 1, last: 412 },
      ],
      booked: 442,
      withoutPerson: 163,
    })
    expect(voucherSeriesSentence(two, SV)).toBe('A1 till A412 · B1 till B30, inga luckor · 37 % utan person')
  })

  it('counts the verifikat instead once the series would make the line long', () => {
    const many = summary({
      ranges: [
        { series: 'A', first: 1, last: 412 },
        { series: 'B', first: 1, last: 30 },
        { series: 'L', first: 1, last: 12 },
      ],
      booked: 454,
      withoutPerson: 0,
    })
    expect(voucherSeriesSentence(many, SV)).toBe('454 verifikat, inga luckor · 0 % utan person')
  })

  it('starts a series where its first number is', () => {
    expect(voucherSeriesSentence(summary({ ranges: [{ series: 'A', first: 6, last: 40 }], gaps: 1 }), SV)).toMatch(/^A6 till A40 · /)
  })

  it('is no line at all for a year with nothing booked', () => {
    expect(voucherSeriesSentence(summary({ ranges: [], booked: 0, withoutPerson: 0 }), SV)).toBeNull()
  })

  it('leaves the share out when no verifikat is booked but a number is held', () => {
    // A cancelled verifikat holds its number; nothing is booked.
    expect(voucherSeriesSentence(summary({ ranges: [{ series: 'A', first: 1, last: 1 }], booked: 0, withoutPerson: 0 }), SV)).toBe(
      'A1 till A1, inga luckor',
    )
  })
})

describe('withoutPersonPercent', () => {
  it('rounds to a whole percent and stays within 0-100', () => {
    expect(withoutPersonPercent({ booked: 3, withoutPerson: 1 })).toBe(33)
    expect(withoutPersonPercent({ booked: 8, withoutPerson: 1 })).toBe(13)
    expect(withoutPersonPercent({ booked: 10, withoutPerson: 12 })).toBe(100)
    expect(withoutPersonPercent({ booked: 10, withoutPerson: -1 })).toBe(0)
  })

  it('is null with nothing booked', () => {
    expect(withoutPersonPercent({ booked: 0, withoutPerson: 0 })).toBeNull()
  })
})
