/**
 * The skattekonto sync fetches from the company's first fiscal period on, so
 * an enskild firma's private rows from before the company stay out. A failed
 * read of that period used to read as "no fiscal period yet": the sync then
 * fetched without the bound and stored the rows from before the books. It now
 * stops before Skatteverket is asked and before anything is stored.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset, calls } = createQueuedMockSupabase()

const getSaldoMock = vi.fn()
const getTransaktionerMock = vi.fn()
vi.mock('../lib/skattekonto-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/skattekonto-client')>()),
  getSaldo: (...args: unknown[]) => getSaldoMock(...args),
  getTransaktioner: (...args: unknown[]) => getTransaktionerMock(...args),
}))

vi.mock('../lib/agi-tax-settlement', () => ({
  settleAgiTaxPayments: vi.fn().mockResolvedValue(undefined),
}))

import { syncSkattekonto } from '../lib/skattekonto-sync'
import type { ExtensionContext } from '@/lib/extensions/types'

function makeCtx(): ExtensionContext {
  return {
    supabase,
    companyId: 'company-1',
    userId: 'user-1',
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
    emit: vi.fn().mockResolvedValue(undefined),
  } as unknown as ExtensionContext
}

describe('syncSkattekonto: the first fiscal period cannot be read', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    reset()
    getSaldoMock.mockResolvedValue({ saldoSkatteverket: 0, saldoKronofogden: 0, ocrNummer: '1234567897' })
    getTransaktionerMock.mockResolvedValue({
      tidigareTransaktioner: [
        {
          transaktionsidentitet: 'pre-company-1',
          transaktionsdatum: '2023-03-01',
          forfallodatum: null,
          ranteberakningsdatum: null,
          transaktionstext: 'Inbetalning bokförd',
          beloppSkatteverket: 500,
          beloppKronofogden: null,
        },
      ],
      kommandeTransaktioner: [],
      listed: true,
    })
  })

  it('stops before Skatteverket is asked and stores nothing', async () => {
    enqueue({ data: { org_number: '19850101-1234', entity_type: 'enskild_firma' } }) // company_settings
    enqueue({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }) // fiscal_periods

    await expect(syncSkattekonto(makeCtx())).rejects.toThrow(/earliest fiscal period/)

    expect(getTransaktionerMock).not.toHaveBeenCalled()
    const writes = calls.filter((c) => ['insert', 'upsert', 'update', 'delete'].includes(c.method))
    expect(writes).toEqual([])
  })
})
