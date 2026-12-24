/**
 * What core's pages ask the extension while they render
 * (lib/skatteverket/ombud-access.ts): the extension's own ombud rules, loaded
 * without the extension.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const lib = vi.hoisted(() => ({
  isSystemReadActive: vi.fn(),
  hasOmbudReadAccessOrThrow: vi.fn(),
  getConnection: vi.fn(),
}))
vi.mock('../lib/resolve-auth', () => ({
  currentSkvEnvironment: () => 'production',
  isSystemReadActive: lib.isSystemReadActive,
  hasOmbudReadAccessOrThrow: lib.hasOmbudReadAccessOrThrow,
}))
vi.mock('../lib/connection-store', () => ({ getConnection: lib.getConnection }))

import { pageServices } from '../page-services'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('skatteverket page services', () => {
  it.each([true, false])('says whether system reads are on in this deployment (%s)', async (on) => {
    lib.isSystemReadActive.mockReturnValue(on)
    expect(await pageServices.isOmbudEnabled()).toBe(on)
  })

  it.each([true, false])("says whether the company's reads run on the ombud grant (%s)", async (granted) => {
    lib.hasOmbudReadAccessOrThrow.mockResolvedValue(granted)
    expect(await pageServices.hasOmbudReadAccess('company-1')).toBe(granted)
    expect(lib.hasOmbudReadAccessOrThrow).toHaveBeenCalledWith('company-1')
  })

  it('hands a failed ombud lookup to core, which decides what it is', async () => {
    lib.hasOmbudReadAccessOrThrow.mockRejectedValue(new Error('db down'))
    await expect(pageServices.hasOmbudReadAccess('company-1')).rejects.toThrow('db down')
  })

  it("reads where the appointment stands from this environment's connection row", async () => {
    lib.getConnection.mockResolvedValue({ status: 'pending', lasombud_status: 'denied', moms_ombud_status: 'denied' })
    expect(await pageServices.getOmbudAppointment('company-1')).toEqual({ state: 'waiting', predatesOptIn: false })
    expect(lib.getConnection).toHaveBeenCalledWith('company-1', 'production')

    lib.getConnection.mockResolvedValue(null)
    expect(await pageServices.getOmbudAppointment('company-1')).toEqual({ state: 'none', predatesOptIn: false })
  })
})
