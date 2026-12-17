/**
 * What Skatteverket last said about a year's income tax return, kept per year,
 * and the year's deadline ticked off once Skatteverket has the signed return
 * ("Deklaration inlämnad", Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04
 * avsnitt 4.3), whatever way it was sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const completeMock = vi.fn()
vi.mock('@/lib/deadlines/complete-tax-deadline', () => ({
  completeTaxDeadline: (...args: unknown[]) => completeMock(...args),
}))

import {
  incomeTaxStatusKey,
  readStoredIncomeTaxStatus,
  recordIncomeTaxStatus,
  type StoredIncomeTaxStatus,
} from '../lib/income-tax-status'

const FISCAL_PERIOD_ID = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'

function makeCtx() {
  return {
    supabase: { from: vi.fn() },
    companyId: 'company-1',
    settings: { get: vi.fn(), set: vi.fn(async () => undefined), clear: vi.fn() },
  } as never as Parameters<typeof recordIncomeTaxStatus>[0] & { settings: { set: ReturnType<typeof vi.fn> } }
}

function state(status: string | null, overrides: Partial<StoredIncomeTaxStatus> = {}): StoredIncomeTaxStatus {
  return {
    raTom: '2025-12-31',
    form: 'INK2',
    current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: 'INK2', status, statusDatum: '2026-05-04' },
    checkedAt: '2026-12-14T09:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
  completeMock.mockReset()
  completeMock.mockResolvedValue({ completed: 1 })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('recordIncomeTaxStatus', () => {
  it('keeps the answer under the year, and ticks off the INK2 deadline once the return is filed', async () => {
    const ctx = makeCtx()

    await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, state('Deklaration inlämnad'))

    expect(ctx.settings.set).toHaveBeenCalledWith(
      `income_tax_status_${FISCAL_PERIOD_ID}`,
      JSON.stringify({ ...state('Deklaration inlämnad'), environment: 'production' }),
    )
    expect(completeMock).toHaveBeenCalledWith(
      ctx.supabase,
      'company-1',
      ['inkomstdeklaration_ab', 'inkomstdeklaration_ekonomisk_forening'],
      '2025',
      'submitted',
    )
  })

  it("labels a broken year as the calendar does, and an INK3 ticks off the ideell förening's deadline", async () => {
    const ctx = makeCtx()

    await recordIncomeTaxStatus(
      ctx,
      FISCAL_PERIOD_ID,
      state('Deklaration inlämnad', { raTom: '2026-06-30', form: 'INK3' }),
    )

    expect(completeMock).toHaveBeenCalledWith(
      ctx.supabase,
      'company-1',
      ['inkomstdeklaration_ideell_forening'],
      '2025/2026',
      'submitted',
    )
  })

  it('ticks nothing off for a return sent out, for slutlig skatt alone, or when Skatteverket lists none', async () => {
    for (const status of ['Deklaration utskickad', 'Slutlig skatt fastställd', null]) {
      const ctx = makeCtx()
      await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, state(status))
      expect(ctx.settings.set).toHaveBeenCalledTimes(1)
    }
    expect(completeMock).not.toHaveBeenCalled()
  })
})

describe('readStoredIncomeTaxStatus', () => {
  it('reads back what was stored, as a string or an object', () => {
    const stored = { ...state('Deklaration utskickad'), environment: 'production' }
    expect(readStoredIncomeTaxStatus(JSON.stringify(stored))).toEqual(state('Deklaration utskickad'))
    expect(readStoredIncomeTaxStatus(stored)).toEqual(state('Deklaration utskickad'))
    expect(readStoredIncomeTaxStatus(JSON.stringify({ ...state(null), environment: 'production' }))).toEqual(state(null))
  })

  it("takes nothing for a state that Skatteverket's other service answered, or that does not say which did", () => {
    const filed = state('Deklaration inlämnad')
    expect(readStoredIncomeTaxStatus({ ...filed, environment: 'test' })).toBeNull()
    expect(readStoredIncomeTaxStatus(filed)).toBeNull()
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
    expect(readStoredIncomeTaxStatus({ ...filed, environment: 'test' })).toEqual(filed)
  })

  it('takes nothing unreadable for a state', () => {
    expect(readStoredIncomeTaxStatus(null)).toBeNull()
    expect(readStoredIncomeTaxStatus('{not json')).toBeNull()
    expect(readStoredIncomeTaxStatus({ raTom: '2025-12-31', form: 'NE', checkedAt: 'x', environment: 'production' })).toBeNull()
    expect(readStoredIncomeTaxStatus({ form: 'INK2', checkedAt: 'x', environment: 'production' })).toBeNull()
  })

  it('keys a state by the räkenskapsår', () => {
    expect(incomeTaxStatusKey(FISCAL_PERIOD_ID)).toBe(`income_tax_status_${FISCAL_PERIOD_ID}`)
  })
})
