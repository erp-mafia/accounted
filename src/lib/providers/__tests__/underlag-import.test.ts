import { describe, expect, it } from 'vitest'
import { supportsUnderlagImport, underlagRunAwaitsReconnect, underlagRunLacksVoucherFiles } from '../underlag-import'

describe('supportsUnderlagImport', () => {
  it('names exactly the providers whose underlag the import fetches', () => {
    expect(supportsUnderlagImport('fortnox')).toBe(true)
    expect(supportsUnderlagImport('bokio')).toBe(true)
    // Visma: the customer invoices' own PDFs only (import-documents.ts).
    expect(supportsUnderlagImport('visma')).toBe(true)
    for (const provider of ['briox', 'bjornlunden', 'wint', '', null, undefined]) {
      expect(supportsUnderlagImport(provider)).toBe(false)
    }
  })
})

describe('underlagRunLacksVoucherFiles', () => {
  const refused = (source: string, reason: string) => ({ complete: true, unreachableSources: [{ source, reason }] })

  it('is a finished run the connection gave no access to the files on the verifikat', () => {
    expect(underlagRunLacksVoucherFiles(refused('voucher_files', 'permission'))).toBe(true)
  })

  it('is not a missing licence, a passing error or another source: no reconnect brings those', () => {
    expect(underlagRunLacksVoucherFiles(refused('voucher_files', 'license'))).toBe(false)
    expect(underlagRunLacksVoucherFiles(refused('voucher_files', 'error'))).toBe(false)
    expect(underlagRunLacksVoucherFiles(refused('customer_invoice_files', 'permission'))).toBe(false)
  })

  it('is not a run still going, nor one that got every file', () => {
    expect(underlagRunLacksVoucherFiles({ ...refused('voucher_files', 'permission'), complete: false })).toBe(false)
    expect(underlagRunLacksVoucherFiles({ complete: true, unreachableSources: [] })).toBe(false)
  })
})

describe('underlagRunAwaitsReconnect', () => {
  it('is a run the provider refused, until a run gets through', () => {
    expect(underlagRunAwaitsReconnect({ complete: false, needsReconnect: true })).toBe(true)
    expect(underlagRunAwaitsReconnect({ complete: false, needsReconnect: false })).toBe(false)
    expect(underlagRunAwaitsReconnect({ complete: false })).toBe(false)
    expect(underlagRunAwaitsReconnect({ complete: true, needsReconnect: true })).toBe(false)
  })
})
