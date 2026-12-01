/**
 * GET /banks: Enable Banking's list of the banks a new connection can start
 * at. Once the switch campaign is on, Enable Banking takes no new connection
 * (lib/bank-feed/switch-campaign.ts enableBankingClosedToNew), and after the
 * sunset the provider refuses every call with 403 "Application is not
 * active". The list then has nothing to offer: the route answers an empty
 * list without asking the provider, so nothing is logged and the bank-name
 * suggestions (BankNameCombobox) keep their own full list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtensionContext } from '@/lib/extensions/types'

const { mockCreateClient } = vi.hoisted(() => ({ mockCreateClient: vi.fn() }))

vi.mock('@/lib/supabase/server', () => ({ createClient: mockCreateClient, createServiceClient: vi.fn() }))
vi.mock('@/lib/auth/mfa', () => ({ shouldEnforceMfa: vi.fn(() => false), mfaStepUpApplies: vi.fn(() => false) }))
// A test token instead of a private key: a provider call can only be the fetch spy below.
vi.mock('../lib/jwt', () => ({ getAuthorizationHeader: () => 'Bearer test-token', hasSigningCredentials: () => true }))

import { GET } from '@/app/api/extensions/ext/[...path]/route'
import { extensionRegistry } from '@/lib/extensions/registry'
import { enableBankingExtension } from '../index'

const banksRoute = enableBankingExtension.apiRoutes!.find((r) => r.method === 'GET' && r.path === '/banks')!

const fetchSpy = vi.spyOn(globalThis, 'fetch')

/** What Enable Banking answers every call with since the sunset. */
function applicationNotActive(): Response {
  return new Response(JSON.stringify({ code: 403, message: 'Application is not active' }), {
    status: 403,
    statusText: 'Forbidden',
  })
}

function makeContext(entityType = 'aktiebolag') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain: any = {}
  for (const method of ['select', 'eq']) chain[method] = vi.fn(() => chain)
  chain.single = vi.fn().mockResolvedValue({ data: { entity_type: entityType }, error: null })
  const from = vi.fn(() => chain)
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  const ctx = {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'enable-banking',
    requestId: 'req_test',
    supabase: { from } as never,
    emit: vi.fn().mockResolvedValue(undefined),
    settings: { get: vi.fn(), set: vi.fn(), getAll: vi.fn() } as never,
    log: log as never,
    services: {} as never,
  } as ExtensionContext
  return { ctx, from, log }
}

const request = () => new Request('http://localhost/api/extensions/ext/enable-banking/banks')

beforeEach(() => {
  vi.clearAllMocks()
  fetchSpy.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  extensionRegistry.clear()
})

describe('GET /api/extensions/ext/enable-banking/banks', () => {
  it('answers 401 without a session and never asks the provider', async () => {
    extensionRegistry.register(enableBankingExtension)
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: { message: 'Auth session missing' } }) },
    })

    const res = await GET(request(), { params: Promise.resolve({ path: ['enable-banking', 'banks'] }) })

    expect(res.status).toBe(401)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('lists the banks Enable Banking offers while there is no switch campaign', async () => {
    vi.stubEnv('OPENPAYMENTS_SWITCH_DEADLINE', '')
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          aspsps: [
            { name: 'SEB', country: 'SE', logo: 'https://logos.example/seb.png', bic: 'ESSESESS', beta: false },
            { name: 'Nordea', country: 'SE', bic: 'NDEASESS' },
          ],
        }),
        { status: 200 },
      ),
    )
    const { ctx, log } = makeContext('enskild_firma')

    const res = await banksRoute.handler(request(), ctx)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      banks: [
        { name: 'SEB', country: 'SE', logo: 'https://logos.example/seb.png', bic: 'ESSESESS' },
        { name: 'Nordea', country: 'SE', bic: 'NDEASESS' },
      ],
      psu_type: 'personal',
      sandbox: false,
    })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/aspsps?country=SE&sandbox=false&psu_type=personal')
    expect(log.error).not.toHaveBeenCalled()
  })

  it.each([
    ['after the sunset (the deadline has passed)', '2026-11-30'],
    ['while the campaign runs (the deadline is ahead)', '2999-12-31'],
  ])('answers an empty list without asking the provider %s', async (_when, deadline) => {
    vi.stubEnv('OPENPAYMENTS_SWITCH_DEADLINE', deadline)
    fetchSpy.mockImplementation(async () => applicationNotActive())
    const { ctx, from, log } = makeContext()

    const res = await banksRoute.handler(request(), ctx)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ banks: [] })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(from).not.toHaveBeenCalled()
    expect(log.error).not.toHaveBeenCalled()
    expect(console.error).not.toHaveBeenCalled()
  })
})
