import { describe, expect, it } from 'vitest'
import { unmatchedUnderlagFiles, unresolvedUnderlagLabel } from '../underlag-unmatched'

const sample = (voucher: string, extra: Record<string, unknown> = {}) => ({
  uploadId: `file-${voucher}`, voucher, date: '2022-09-01', reason: 'no_verifikat', ...extra,
})

describe('unmatchedUnderlagFiles', () => {
  it('names each file by its verifikat, in number order, whatever order the run met them in', () => {
    const files = unmatchedUnderlagFiles('fortnox', [sample('C38'), sample('C9'), sample('C41'), sample('C31')])
    expect(files.map((file) => file.label)).toEqual(['C9', 'C31', 'C38', 'C41'])
    expect(files[0]).toEqual({
      uploadId: 'file-C9', kind: 'voucher', label: 'C9', date: '2022-09-01', dateIsYearStart: true,
      fileName: null, reason: 'no_verifikat',
    })
  })

  it("keeps an earlier year's files first, and those without a date last", () => {
    const files = unmatchedUnderlagFiles('fortnox', [
      sample('(supplier invoice 9)', { date: '' }), sample('A1', { date: '2024-01-01' }), sample('A7', { date: '2023-01-01' }),
    ])
    expect(files.map((file) => file.label)).toEqual(['A7', 'A1', '9'])
  })

  // Fortnox pins a file to a financial year, Bokio dates the entry itself.
  it("tells a Fortnox year's first day from a verifikat's own date", () => {
    expect(unmatchedUnderlagFiles('fortnox', [sample('A1')])[0].dateIsYearStart).toBe(true)
    expect(unmatchedUnderlagFiles('bokio', [sample('V33')])[0].dateIsYearStart).toBe(false)
  })

  it('reads back what a file without a verifikat was stored as', () => {
    const files = unmatchedUnderlagFiles('fortnox', [
      sample(unresolvedUnderlagLabel(undefined), { date: '', reason: 'no_voucher_ref' }),
      sample(unresolvedUnderlagLabel('112'), { date: '', reason: 'no_voucher_ref' }),
    ])
    expect(files.map(({ kind, label }) => ({ kind, label }))).toEqual([
      { kind: 'unknown', label: '' },
      { kind: 'supplier_invoice', label: '112' },
    ])
  })

  it('keeps the file name when the run stored one', () => {
    expect(unmatchedUnderlagFiles('fortnox', [sample('A1', { fileName: 'kvitto.pdf' })])[0].fileName).toBe('kvitto.pdf')
  })

  it('gives no reason for one it does not know, or a run from before reasons were kept', () => {
    const files = unmatchedUnderlagFiles('bokio', [sample('A1', { reason: undefined }), sample('A2', { reason: 'toString' })])
    expect(files.map((file) => file.reason)).toEqual([null, null])
  })

  it('leaves out what is not a stored file, and reads nothing from a run without them', () => {
    expect(unmatchedUnderlagFiles('fortnox', [null, 'A1', { uploadId: 'u-1' }, sample('A2')])).toHaveLength(1)
    expect(unmatchedUnderlagFiles('fortnox', undefined)).toEqual([])
  })
})
