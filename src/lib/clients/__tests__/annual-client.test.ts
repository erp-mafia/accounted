import { describe, expect, it } from 'vitest'
import { ANNUAL_CLIENT_PARAM, newClientHref, readAnnualClientParam } from '../annual-client'

describe('the client type on its way to the creation journey', () => {
  it('reads back what the dialog put in the address', () => {
    for (const annual of [true, false]) {
      const url = new URL(newClientHref(annual), 'https://app.test')
      expect(url.pathname).toBe('/companies/new-client')
      expect(readAnnualClientParam(url.searchParams.get(ANNUAL_CLIENT_PARAM) ?? undefined)).toBe(annual)
    }
  })

  it('takes anything else as an ongoing client', () => {
    for (const value of [undefined, '', '0', 'true', ['1', '1']]) expect(readAnnualClientParam(value)).toBe(false)
  })
})
