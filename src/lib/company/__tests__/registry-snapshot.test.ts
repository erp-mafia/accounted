import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), createServiceClient: vi.fn() }))

vi.mock('@/lib/company-lookup/registry-lookup', () => ({ lookupCompanyInRegistry: mocks.lookup }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: mocks.createServiceClient }))

import { registryAnswer, storeRegistryAnswer } from '../registry-snapshot'

const ORG = '5560125790'
const answer = { companyName: 'Acme AB', legalEntityType: 'AB', isCeased: false }

beforeEach(() => {
  vi.clearAllMocks()
})

describe('registryAnswer', () => {
  it('is what the register says about the number, asked by the server', async () => {
    mocks.lookup.mockResolvedValue({ status: 'found', result: answer })

    expect(await registryAnswer(ORG)).toEqual(answer)
    expect(mocks.lookup).toHaveBeenCalledWith(ORG, { purpose: 'onboarding_lookup', subject: null })
  })

  it.each([
    ['does not know the number', { status: 'not_found' }],
    ['cannot be asked', { status: 'unavailable', reason: 'not_configured' }],
  ])('is null when the register %s', async (_label, outcome) => {
    mocks.lookup.mockResolvedValue(outcome)
    expect(await registryAnswer(ORG)).toBeNull()
  })

  it('is null, and never a throw, when asking fails', async () => {
    mocks.lookup.mockRejectedValue(new Error('registry failed to load'))
    expect(await registryAnswer(ORG)).toBeNull()
  })

  it('is null when the register takes longer than the deadline', async () => {
    mocks.lookup.mockReturnValue(new Promise(() => {}))
    expect(await registryAnswer(ORG, { deadlineMs: 10 })).toBeNull()
  })

  it('asks nothing without a number', async () => {
    expect(await registryAnswer(null)).toBeNull()
    expect(await registryAnswer('')).toBeNull()
    expect(mocks.lookup).not.toHaveBeenCalled()
  })
})

describe('storeRegistryAnswer', () => {
  it("writes the answer and its time on the company's row, with the server's client", async () => {
    const server = createTableMockSupabase({ companies: { data: null, error: null } })
    mocks.createServiceClient.mockReturnValue(server.supabase)

    await storeRegistryAnswer('co-1', answer)

    expect(server.payloads('companies', 'update')).toEqual([
      { tic_snapshot: answer, tic_snapshot_fetched_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    ])
  })

  it('does not throw when the write fails: what is stored stays', async () => {
    const server = createTableMockSupabase({ companies: { data: null, error: { message: 'timeout' } } })
    mocks.createServiceClient.mockReturnValue(server.supabase)

    await expect(storeRegistryAnswer('co-1', answer)).resolves.toBeUndefined()

    mocks.createServiceClient.mockImplementation(() => {
      throw new Error('supabaseKey is required')
    })
    await expect(storeRegistryAnswer('co-1', answer)).resolves.toBeUndefined()
  })
})
