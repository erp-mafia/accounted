import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IntlError, IntlErrorCode } from 'next-intl'
import { missingMessageKey, reportablePath, reportIntlError, resetReportedMissingMessages } from '../report-missing-message'

describe('reportIntlError', () => {
  beforeEach(() => { resetReportedMissingMessages(); vi.stubGlobal('window', {}) })
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('reads the key from a production build message too, so each key is reported on its own', () => {
    // use-intl's production bundle: new IntlError(MISSING_MESSAGE, `${path} (${locale})`).
    expect(missingMessageKey({ message: 'MISSING_MESSAGE: journal_status.source_label_x (sv)' })).toBe('journal_status.source_label_x')
    expect(missingMessageKey({ message: 'MISSING_MESSAGE: common.other_key (en)' })).toBe('common.other_key')
  })

  it('warns and reports a missing key once, naming the key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendBeacon = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response()))
    vi.stubGlobal('fetch', sendBeacon)
    const error = new IntlError(IntlErrorCode.MISSING_MESSAGE, 'Could not resolve `journal_status.source_label_x` in messages for locale `sv`.')
    expect(missingMessageKey(error)).toBe('journal_status.source_label_x')
    reportIntlError(error)
    reportIntlError(error)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('journal_status.source_label_x')
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(sendBeacon.mock.calls[0][0]).toBe('/api/log?kind=i18n')
    vi.unstubAllGlobals(); warn.mockRestore()
  })

  it('never sends a link token or a record id in the page path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendBeacon = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response()))
    vi.stubGlobal('fetch', sendBeacon)
    const token = 'Xq3_vP9aZk-LmN2oRtU7wYb4'
    vi.stubGlobal('location', { pathname: `/payslip/${token}` })
    reportIntlError(new IntlError(IntlErrorCode.MISSING_MESSAGE, 'Could not resolve `payslip.missing_x` in messages for locale `sv`.'))
    const init = sendBeacon.mock.calls[0][1]!
    const body = init.body as string
    expect(init.referrerPolicy).toBe('no-referrer')
    expect(init.keepalive).toBe(true)
    expect(body).not.toContain(token)
    expect(JSON.parse(body).extra.path).toBe('/payslip/:param')
    vi.unstubAllGlobals(); warn.mockRestore()
  })

  it('keeps route words and drops values from a path', () => {
    expect(reportablePath('/reports/ink2-declaration')).toBe('/reports/ink2-declaration')
    expect(reportablePath('/invoices/5f0c2b1e-9d7a-4c3e-8b6a-2f1d0e9c8b7a/edit')).toBe('/invoices/:param/edit')
    expect(reportablePath('/betala/0123456789abcdef0123456789abcdef')).toBe('/betala/:param')
    expect(reportablePath('/attest/lista/AbCdEf')).toBe('/attest/lista/:param')
    expect(reportablePath('/invite/shorttoken')).toBe('/invite/:param')
    expect(reportablePath('/payslip/alllowercase')).toBe('/payslip/:param')
    expect(reportablePath('/attest/lista/shorttoken')).toBe('/attest/lista/:param')
    expect(reportablePath('/anstalld/inbjudan/shorttoken')).toBe('/anstalld/inbjudan/:param')
    expect(reportablePath('/')).toBe('/')
  })

  it('keeps other formatting errors as console errors', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    reportIntlError(new IntlError(IntlErrorCode.FORMATTING_ERROR, 'bad'))
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
})
