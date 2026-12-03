import { describe, it, expect, vi, afterEach } from 'vitest'
import { guardStore } from '@/lib/company/tab-guard'
import { noteActiveCompanyChanged } from '../active-company-changed'

describe('noteActiveCompanyChanged', () => {
  afterEach(() => {
    guardStore.verifyActiveCompany = null
  })

  it('asks the tab guard to check the server when an answer says the active company changed', () => {
    const verify = vi.fn()
    guardStore.verifyActiveCompany = verify

    noteActiveCompanyChanged('ACTIVE_COMPANY_CHANGED')

    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('leaves the guard alone for any other answer', () => {
    const verify = vi.fn()
    guardStore.verifyActiveCompany = verify

    for (const code of ['FORBIDDEN', 'REG_IMPORT_EXECUTE_FAILED', null, undefined]) noteActiveCompanyChanged(code)

    expect(verify).not.toHaveBeenCalled()
  })

  it('does nothing on a page without the guard', () => {
    expect(() => noteActiveCompanyChanged('ACTIVE_COMPANY_CHANGED')).not.toThrow()
  })
})
