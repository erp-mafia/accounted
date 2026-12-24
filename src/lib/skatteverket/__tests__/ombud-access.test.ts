/**
 * The core side of the ombud seam: core never imports the skatteverket
 * extension, so it asks through the extension's page services. Absent,
 * unwired or failing, the answer is always "no ombud", which is exactly the
 * BankID-only behaviour core had before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const pageServices = vi.hoisted(() => ({}) as Record<string, Record<string, unknown> | undefined>)
vi.mock('@/lib/extensions/_generated/page-services', () => ({ PAGE_SERVICES: pageServices }))

import {
  getSkatteverketOmbudAppointment,
  hasSkatteverketOmbudReadAccess,
  isSkatteverketOmbudEnabled,
  skatteverketOmbudReadAccessOrThrow,
} from '../ombud-access'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  delete pageServices.skatteverket
})

describe("ombud access through the extension's page services", () => {
  it('answers no when the extension is not enabled', async () => {
    expect(await isSkatteverketOmbudEnabled()).toBe(false)
    expect(await hasSkatteverketOmbudReadAccess('company-1')).toBe(false)
    expect(await skatteverketOmbudReadAccessOrThrow('company-1')).toBe(false)
  })

  it('answers no when the extension does not wire the services', async () => {
    pageServices.skatteverket = {}
    expect(await isSkatteverketOmbudEnabled()).toBe(false)
    expect(await hasSkatteverketOmbudReadAccess('company-1')).toBe(false)
  })

  it("passes the extension's answers through, per company", async () => {
    const hasOmbudReadAccess = vi.fn(async (companyId: string) => companyId === 'company-1')
    pageServices.skatteverket = { isOmbudEnabled: async () => true, hasOmbudReadAccess }
    expect(await isSkatteverketOmbudEnabled()).toBe(true)
    expect(await hasSkatteverketOmbudReadAccess('company-1')).toBe(true)
    expect(await hasSkatteverketOmbudReadAccess('company-2')).toBe(false)
  })

  it('a failing lookup answers no instead of throwing into the page', async () => {
    pageServices.skatteverket = {
      isOmbudEnabled: async () => {
        throw new Error('boom')
      },
      hasOmbudReadAccess: async () => {
        throw new Error('db down')
      },
    }
    expect(await isSkatteverketOmbudEnabled()).toBe(false)
    expect(await hasSkatteverketOmbudReadAccess('company-1')).toBe(false)
    // The caller that must tell "no" from "could not be read" gets the failure.
    await expect(skatteverketOmbudReadAccessOrThrow('company-1')).rejects.toThrow('db down')
  })

  it("passes the company's appointment state through, and reads a missing or failing lookup as not appointed", async () => {
    const waiting = { state: 'waiting', predatesOptIn: false }
    pageServices.skatteverket = {
      getOmbudAppointment: async (companyId: string) => (companyId === 'company-1' ? waiting : Promise.reject(new Error('db down'))),
    }
    expect(await getSkatteverketOmbudAppointment('company-1')).toEqual(waiting)
    expect(await getSkatteverketOmbudAppointment('company-2')).toEqual({ state: 'none', predatesOptIn: false })

    pageServices.skatteverket = {}
    expect(await getSkatteverketOmbudAppointment('company-1')).toEqual({ state: 'none', predatesOptIn: false })
  })
})
