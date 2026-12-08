import { describe, it, expect, vi, beforeEach } from 'vitest'
import { IntlError, IntlErrorCode } from 'next-intl'
import { missingMessageKey, reportIntlError, resetReportedMissingMessages } from '../report-missing-message'

describe('reportIntlError', () => {
  beforeEach(() => resetReportedMissingMessages())

  it('reads the key from a production build message too, so each key is reported on its own', () => {
    // use-intl's production bundle: new IntlError(MISSING_MESSAGE, `${path} (${locale})`).
    expect(missingMessageKey({ message: 'MISSING_MESSAGE: journal_status.source_label_x (sv)' })).toBe('journal_status.source_label_x')
    expect(missingMessageKey({ message: 'MISSING_MESSAGE: common.other_key (en)' })).toBe('common.other_key')
  })

  it('warns and beacons a missing key once, naming the key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sendBeacon = vi.fn((_url: string, _body?: BodyInit) => true)
    vi.stubGlobal('navigator', { sendBeacon })
    const error = new IntlError(IntlErrorCode.MISSING_MESSAGE, 'Could not resolve `journal_status.source_label_x` in messages for locale `sv`.')
    expect(missingMessageKey(error)).toBe('journal_status.source_label_x')
    reportIntlError(error)
    reportIntlError(error)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('journal_status.source_label_x')
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(sendBeacon.mock.calls[0][0]).toBe('/api/log')
    vi.unstubAllGlobals(); warn.mockRestore()
  })

  it('keeps other formatting errors as console errors', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    reportIntlError(new IntlError(IntlErrorCode.FORMATTING_ERROR, 'bad'))
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
})
