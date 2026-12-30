import { describe, expect, it } from 'vitest'
import { makeNotice } from '@/lib/import/notices'
import type { ImportResult } from '@/lib/import/types'
import { addImportRemarks, importRemarks } from '../import-remarks'
import { booksReducer, initialState, type BooksEntry } from '../reducer'

const opensOff = makeNotice('sie_ib_differs_from_file', 'action', { count: 2, amount: '1 000,00 kr' })
const noSkips = { total: 0, empty: 0, unbalanced: 0, singleLine: 0, unmapped: 0 }

function result(overrides: { notices?: ImportResult['notices']; skipped?: Partial<typeof noSkips>; year?: [string, string] } = {}): ImportResult {
  const [start, end] = overrides.year ?? ['2024-01-01', '2024-12-31']
  return {
    success: true,
    notices: overrides.notices,
    details: { fiscalYear: { start, end }, skippedVouchers: { ...noSkips, ...overrides.skipped } },
  } as unknown as ImportResult
}

describe('importRemarks', () => {
  it('keeps what the user must act on, with the year it is about', () => {
    const notices = [makeNotice('sie_accounts_renamed', 'info', { count: 3 }), makeNotice('legacy', 'notice', { text: 'x' }), opensOff]
    expect(importRemarks(result({ notices }))).toEqual([{ year: '2024', notice: opensOff }])
    expect(importRemarks(result({ notices, year: ['2023-07-01', '2024-06-30'] }))[0].year).toBe('2023/2024')
  })

  it('counts the verifikat with amounts that were left out, never the empty ones', () => {
    expect(importRemarks(result({ skipped: { total: 5, empty: 3, unbalanced: 1, unmapped: 1 } }))).toEqual([
      { year: '2024', notice: { code: 'sie_vouchers_left_out', severity: 'action', params: { count: 2 } } },
    ])
    expect(importRemarks(result({ skipped: { total: 3, empty: 3 } }))).toEqual([])
  })

  it('has nothing to say of a result without details', () => {
    expect(importRemarks({ notices: undefined, details: undefined })).toEqual([])
    expect(importRemarks({ notices: [opensOff], details: undefined })).toEqual([{ year: null, notice: opensOff }])
  })
})

describe('the act keeps them', () => {
  const entry = { hasBooks: false, provider: null } as unknown as BooksEntry
  const [year2024] = importRemarks(result({ notices: [opensOff] }))
  const [year2025] = importRemarks(result({ notices: [opensOff], year: ['2025-01-01', '2025-12-31'] }))

  it('for every year that went in, each once', () => {
    let state = booksReducer(initialState(entry), { type: 'IMPORT_REMARKS', remarks: [year2024] })
    state = booksReducer(state, { type: 'IMPORT_REMARKS', remarks: [] })
    state = booksReducer(state, { type: 'IMPORT_REMARKS', remarks: [year2024, year2025] })
    state = booksReducer(state, { type: 'IMPORTED', accounts: ['1930'] })
    expect(state.importRemarks).toEqual([year2024, year2025])
  })

  it('through a reload, and with a draft from before they were kept', () => {
    const before = { ...initialState(entry), importRemarks: [year2024] }
    expect(booksReducer(initialState(entry), { type: 'RESTORE', state: before }).importRemarks).toEqual([year2024])
    expect(booksReducer(before, { type: 'RESTORE', state: initialState(entry) }).importRemarks).toEqual([year2024])
    expect(addImportRemarks(undefined, [])).toEqual([])
  })
})
