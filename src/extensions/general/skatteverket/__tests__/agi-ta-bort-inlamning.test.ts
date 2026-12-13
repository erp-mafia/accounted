/**
 * agiTaBortSparadInlamning (lib/agi-client.ts): "Ta bort sparad inlämning",
 * Tjänstebeskrivning Arbetsgivardeklaration inlämning v1.7 (dokumentversion
 * 1.23), 4.1.1 and the felmeddelanden in 4.1.2.2. The transport is mocked; what is pinned is the
 * call it makes and how each answer reads.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requestMock = vi.fn()
vi.mock('../lib/api-client', () => ({
  skvRequest: (...args: unknown[]) => requestMock(...args),
  skvRequestWithAuth: vi.fn(),
}))

import { agiTaBortSparadInlamning } from '../lib/agi-client'

const supabase = {} as never

function answer(status: number, body: unknown) {
  requestMock.mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
}

beforeEach(() => {
  requestMock.mockReset()
  vi.unstubAllEnvs()
})

describe('agiTaBortSparadInlamning', () => {
  it('sends DELETE for the inlämning on the inlämning API, labelled and scoped to the period', async () => {
    answer(200, { bekraftelse: 'Inlämning 41 borttagen för 165560000000 i redovisningsperiod 202606' })

    const result = await agiTaBortSparadInlamning(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)

    expect(result).toEqual({ ok: true, status: 200, data: { removed: true } })
    expect(requestMock).toHaveBeenCalledWith(
      supabase,
      'user-1',
      'company-1',
      'DELETE',
      '/arbetsgivare/165560000000/redovisningsperioder/202606/inlamningar/41',
      { endpoint: 'agi/ta-bort-inlamning', agRegistreradId: '165560000000', redovisningsperiod: '202606', okStatuses: [404] },
      undefined,
      { baseUrl: 'https://api.test.skatteverket.se/arbetsgivardeklaration/inlamning/v1' },
    )
  })

  it('reads the base URL the other inlämning calls read', async () => {
    vi.stubEnv('SKATTEVERKET_AGD_INLAMNING_API_BASE_URL', 'https://api.skatteverket.se/arbetsgivardeklaration/inlamning/v1')
    answer(200, {})

    await agiTaBortSparadInlamning(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)

    expect(requestMock.mock.calls[0][7]).toEqual({ baseUrl: 'https://api.skatteverket.se/arbetsgivardeklaration/inlamning/v1' })
  })

  it.each([
    ['kod 32, the inlämning is gone', 404, { kod: 32, meddelandeTillAnvandare: 'Inlämning saknas' }],
    ['kod 31, no saved underlag for the period', 404, {
      kod: 31,
      meddelandeTillAnvandare: 'Det saknas sparade deklarationsunderlag för angiven arbetsgivarregisterad och redovisningsperiod',
    }],
    ['kod 20, already removed', 400, {
      kod: 20,
      meddelandeTillAnvandare: 'Inlämningen är redan borttagen eller innehöll inga felaktiga underlag',
    }],
  ])('nothing left to remove (%s) is an answer, not a failure', async (_label, status, body) => {
    answer(status, body)

    const result = await agiTaBortSparadInlamning(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)

    expect(result).toEqual({ ok: true, status, data: { removed: false } })
  })

  it('any other refusal carries Skatteverket\'s words and felkod', async () => {
    answer(400, { kod: 40, meddelandeTillAnvandare: 'Felaktigt anrop', meddelandeTillUtvecklare: 'Felaktigt anrop' })

    const result = await agiTaBortSparadInlamning(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)

    expect(result).toMatchObject({ ok: false, status: 400, error: 'Felaktigt anrop', body: { kod: 40 } })
  })

  it('a service failure without a JSON body says the status', async () => {
    requestMock.mockResolvedValue(new Response('<html>Service Unavailable</html>', { status: 503 }))

    const result = await agiTaBortSparadInlamning(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)

    expect(result).toEqual({ ok: false, status: 503, error: 'Skatteverket svarade med 503' })
  })
})
