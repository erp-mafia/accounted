/**
 * One formation makes one company. A founder whose connection drops, or whose
 * AI client stops waiting, starts the setup again while the first run is still
 * making the company. That two runs meet on a real database is proven in
 * tests/tool-pg/formation-setup-repeated.tool.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ createCompanyCore: vi.fn() }))
vi.mock('@/lib/company/create-company', () => ({ createCompanyCore: mocks.createCompanyCore }))

import { emptyAnswers } from '../answers'
import { runFormationSetup } from '../setup'
import { sealAnswers } from '../store'

const { supabase, enqueue, findCalls, reset } = createQueuedMockSupabase()
const silent = { warn() {}, error() {}, info() {}, debug() {} } as never
const NOW = '2026-11-25T10:00:00.000Z'

function setUp(setupState: Record<string, unknown> = {}) {
  enqueue({
    data: {
      id: 'formation-1',
      user_id: 'user-1',
      status: 'submitted',
      answers: sealAnswers(
        {
          ...emptyAnswers(),
          names: ['Testbolaget Nord AB'],
          description: 'konsultverksamhet inom systemutveckling och drift av webbtjänster',
          seat: 'Stockholm',
          address: { co: '', street: 'Testgatan 1', postalCode: '11122', city: 'Stockholm' },
          contact: { name: 'Test Testsson', email: 'test@example.se', phone: '+46701234567' },
          bank: 'svea',
          parties: [
            // Published Skatteverket test personnummer.
            { id: 'a', type: 'person', name: 'Test Testsson', personnummer: '195001182046', email: '', shares: 500, roles: ['ledamot', 'vd'] },
            { id: 'b', type: 'person', name: 'Deputy Person', personnummer: '201212121212', email: '', shares: 0, roles: ['suppleant'] },
          ],
        },
        null,
      ),
      deed_date: '2026-11-19',
      company_id: null,
      setup_state: setupState,
      set_up_at: null,
      created_at: '2026-11-20T09:00:00Z',
    },
  })
  return runFormationSetup({
    supabase: supabase as never,
    service: supabase as never,
    userId: 'user-1',
    formationId: 'formation-1',
    log: silent,
    today: '2026-11-25',
    input: { orgNumber: '5595386219', companyName: 'Testbolaget Nord AB', registrationDate: '2026-11-20', beneficialOwnersConfirmed: true, lookup: null },
  })
}

const written = () => findCalls('company_formations', 'update').map(([row]) => (row as { setup_state: Record<string, unknown> }).setup_state)

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] })
  vi.clearAllMocks()
  reset()
  mocks.createCompanyCore.mockResolvedValue({ error: 'stopped by the test' })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('two setups of one formation', () => {
  it('makes no company when another run took it on first', async () => {
    const setup = setUp()
    enqueue({ data: [] })
    await expect(setup).rejects.toMatchObject({ code: 'FORMATION_SETUP_RUNNING' })
    expect(mocks.createCompanyCore).not.toHaveBeenCalled()
  })

  it('makes no company while the row says that a run is making it', async () => {
    await expect(setUp({ companyClaimedAt: '2026-11-25T09:46:00.000Z' })).rejects.toMatchObject({ code: 'FORMATION_SETUP_RUNNING' })
    expect(mocks.createCompanyCore).not.toHaveBeenCalled()
    expect(written()).toEqual([])
  })

  it('takes over from a run that died: no request lives for a quarter of an hour', async () => {
    const lapsed = '2026-11-25T09:44:00.000Z'
    const setup = setUp({ companyClaimedAt: lapsed })
    enqueue({ data: [{ id: 'formation-1' }] })
    await expect(setup).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })
    expect(mocks.createCompanyCore).toHaveBeenCalledTimes(1)
    expect(findCalls('company_formations', 'eq')).toContainEqual(['setup_state->>companyClaimedAt', lapsed])
  })

  it('lets the next try start at once when no company was made', async () => {
    const setup = setUp({ parties: {} })
    enqueue({ data: [{ id: 'formation-1' }] })
    enqueue({ data: [{ id: 'formation-1' }] })
    await expect(setup).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })
    expect(written()).toEqual([{ parties: {}, companyClaimedAt: NOW }, { parties: {} }])
  })
})
