/**
 * What the setup of a formed company takes from the company register: the
 * answer is asked for by the server, held against the formation, and kept
 * with the company by createCompanyCore.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ createCompanyCore: vi.fn(), registryAnswer: vi.fn() }))
vi.mock('@/lib/company/create-company', () => ({ createCompanyCore: mocks.createCompanyCore }))
vi.mock('@/lib/company/registry-snapshot', () => ({ registryAnswer: mocks.registryAnswer }))

import { emptyAnswers } from '../answers'
import { sealAnswers } from '../store'
import { runFormationSetup, type SetupInput } from '../setup'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const silent = { warn() {}, error() {}, info() {}, debug() {} } as never
const ORG = '5595386219'

function formationRow() {
  const answers = sealAnswers(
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
  )
  return {
    id: 'formation-1',
    user_id: 'user-1',
    status: 'submitted',
    answers,
    deed_date: '2026-11-19',
    company_id: null,
    setup_state: {},
    set_up_at: null,
    created_at: '2026-11-20T09:00:00Z',
  }
}

/** Runs the setup up to the company: the mock of createCompanyCore stops it there. */
function setUp(input: Partial<SetupInput> = {}) {
  enqueue({ data: formationRow() })
  enqueue({ data: [{ id: 'formation-1' }] }) // the making of the company, taken on
  return runFormationSetup({
    supabase: supabase as never,
    service: supabase as never,
    userId: 'user-1',
    formationId: 'formation-1',
    log: silent,
    today: '2026-11-25',
    input: { orgNumber: ORG, companyName: 'Testbolaget Nord AB', registrationDate: '2026-11-20', beneficialOwnersConfirmed: true, ...input },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  mocks.createCompanyCore.mockResolvedValue({ error: 'stopped by the test' })
})

describe('formation setup and the company register', () => {
  it('has the company keep the register\'s answer when the register knows it', async () => {
    mocks.registryAnswer.mockResolvedValue({ companyName: 'Testbolaget Nord AB', legalEntityType: 'AB', isCeased: false })

    await expect(setUp()).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })

    expect(mocks.registryAnswer).toHaveBeenCalledWith(ORG)
    expect(mocks.createCompanyCore).toHaveBeenCalledTimes(1)
    const input = mocks.createCompanyCore.mock.calls[0]![1] as Record<string, unknown>
    expect(input).toMatchObject({ entityType: 'aktiebolag', askRegistry: true })
    expect(input).not.toHaveProperty('ticLookup')
  })

  it('sets the company up from what the founder typed when the register gives no answer', async () => {
    mocks.registryAnswer.mockResolvedValue(null)

    await expect(setUp()).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })

    expect(mocks.createCompanyCore.mock.calls[0]![1]).toMatchObject({ askRegistry: false })
  })

  it.each([
    ['another legal form', { legalEntityType: 'Enskild näringsidkare', isCeased: false }],
    ['a company struck off', { legalEntityType: 'AB', isCeased: true }],
  ])('refuses a number the register has as %s', async (_label, registered) => {
    mocks.registryAnswer.mockResolvedValue({ companyName: 'Annat namn', ...registered })

    await expect(setUp()).rejects.toMatchObject({ code: 'FORMATION_ORG_NUMBER_MISMATCH' })
    expect(mocks.createCompanyCore).not.toHaveBeenCalled()
  })

  it.each([
    ['a number that is not one', { orgNumber: '1234567890' }],
    ['a registration date still to come', { registrationDate: '2026-12-24' }],
  ])('refuses %s without asking the register', async (_label, input) => {
    await expect(setUp(input)).rejects.toMatchObject({ code: 'FORMATION_ORG_NUMBER_MISMATCH' })

    expect(mocks.registryAnswer).not.toHaveBeenCalled()
    expect(mocks.createCompanyCore).not.toHaveBeenCalled()
  })

  it('asks no second time when the door has asked the register itself', async () => {
    await expect(setUp({ lookup: { companyName: 'Testbolaget Nord AB', legalEntityType: 'AB', isCeased: false } as never })).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })
    await expect(setUp({ lookup: null })).rejects.toMatchObject({ code: 'FORMATION_SETUP_FAILED' })

    expect(mocks.registryAnswer).not.toHaveBeenCalled()
    expect(mocks.createCompanyCore.mock.calls.map((c) => (c[1] as { askRegistry?: boolean }).askRegistry)).toEqual([true, false])
  })
})
