/**
 * POST /declaration/validate (Validera on the Moms page) and the step-by-step
 * POST /declaration/draft, driven by Skatteverket's own example answers.
 *
 * Kontrollera answers the kontrollresultat itself, status and resultat at the
 * top level (RAML momsdeklaration 1.0.25, 200_kontrollresultat.raml); the
 * utkast answer nests it under kontrollResultat (200_utkastPOST.raml). The
 * Validera route passed the Kontrollera answer on as it came and the panel
 * read it as nested, so every finding was lost and an ERROR read as "inga
 * tekniska invändningar". The route now answers { kontrollResultat }.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KONTROLLERA_WARNING_ONLY,
  RAML_KONTROLLERA_POST,
  RAML_UTKAST_POST,
} from '@/tests/fixtures/skatteverket-momsdeklaration'

const mockSkvRequest = vi.fn()

vi.mock('../lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api-client')>()),
  skvRequest: (...args: unknown[]) => mockSkvRequest(...args),
}))

vi.mock('../lib/declaration-prep', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/declaration-prep')>()
  const { COMPLETE_VAT_DECLARATION } = await import('./vat-declaration-fixture')
  return {
    ...actual,
    buildMomsuppgift: vi.fn(async () => ({
      declaration: COMPLETE_VAT_DECLARATION,
      redovisare: '165560000000',
      redovisningsperiod: '202606',
      momsuppgift: { momspliktigForsaljning: 1000 },
    })),
  }
})

// The completeness verdict of the draft route runs over the declaration
// above; its per-verifikat ledger scan is stubbed.
vi.mock('@/lib/reports/rc-basis-gaps', () => ({ findRcBasisGaps: vi.fn(async () => []) }))
vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: vi.fn() }))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn().mockResolvedValue(null),
}))

import type { ExtensionContext } from '@/lib/extensions/types'
import { skatteverketExtension } from '../index'
import { SkatteverketAuthError } from '../lib/api-client'

/** A member of the company; the SIE import's read lease is granted. */
function memberSupabase() {
  const membership = {
    eq: () => membership,
    maybeSingle: async () => ({ data: { role: 'member' }, error: null }),
  }
  return {
    from: () => ({ select: () => membership }),
    rpc: vi.fn(async (fn: string) => ({ data: fn === 'acquire_sie_period_read' ? 'lease-1' : null, error: null })),
  }
}

function makeContext(): ExtensionContext {
  return {
    userId: 'user-1',
    companyId: 'company-1',
    extensionId: 'skatteverket',
    requestId: 'req-validate',
    supabase: memberSupabase(),
    emit: vi.fn().mockResolvedValue(undefined),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    settings: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as ExtensionContext
}

function route(path: string) {
  const found = skatteverketExtension.apiRoutes?.find((r) => r.method === 'POST' && r.path === path)
  if (!found) throw new Error(`${path} not registered`)
  return found
}

function post(path: string): Request {
  return new Request(`https://test.local/api/extensions/ext/skatteverket${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ periodType: 'monthly', year: 2026, period: 6 }),
  })
}

function answer(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('POST /declaration/validate', () => {
  it("answers Skatteverket's ERROR findings from the RAML example answer", async () => {
    mockSkvRequest.mockResolvedValueOnce(answer(RAML_KONTROLLERA_POST))

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), makeContext())

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      data: {
        kontrollResultat: {
          status: 'ERROR',
          resultat: [{ status: 'ERROR', kod: '49', beskrivning: 'Det måste finnas ett belopp i fält 49.' }],
        },
      },
    })
    expect(mockSkvRequest).toHaveBeenCalledWith(
      expect.anything(), 'user-1', 'company-1', 'POST', '/kontrollera/165560000000/202606',
      expect.objectContaining({ endpoint: 'declaration/validate' }),
      { momspliktigForsaljning: 1000 },
    )
  })

  it('answers the rimlighetskontroller (WARNING) too, so the panel shows them', async () => {
    mockSkvRequest.mockResolvedValueOnce(answer(KONTROLLERA_WARNING_ONLY))

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), makeContext())

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.kontrollResultat.status).toBe('WARNING')
    expect(body.data.kontrollResultat.resultat).toEqual([
      expect.objectContaining({ status: 'WARNING', kod: '10' }),
    ])
  })

  it('still reads an answer nested under kontrollResultat', async () => {
    mockSkvRequest.mockResolvedValueOnce(answer({ kontrollResultat: RAML_KONTROLLERA_POST }))

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), makeContext())

    expect(res.status).toBe(200)
    expect((await res.json()).data.kontrollResultat.resultat).toHaveLength(1)
  })

  it('refuses an answer it cannot read instead of reading it as no objections', async () => {
    mockSkvRequest.mockResolvedValueOnce(answer({ sparad: true }))
    const ctx = makeContext()

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), ctx)

    expect(res.status).toBe(502)
    await expect(res.json()).resolves.toEqual({
      error: 'Skatteverkets svar på kontrollen gick inte att läsa. Försök igen om en stund.',
    })
    expect(ctx.log.error).toHaveBeenCalledWith('VAT validate answer unreadable', { redovisningsperiod: '202606' })
  })

  it('a Skatteverket refusal (404) is answered with its status and sentence', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ kod: 404, meddelandeTillAnvandare: 'Period saknas' }),
    })

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), makeContext())

    expect(res.status).toBe(404)
    expect((await res.json()).error).toContain('Period saknas')
  })

  it('no Skatteverket connection answers 401', async () => {
    mockSkvRequest.mockRejectedValueOnce(new SkatteverketAuthError('Inte ansluten till Skatteverket.', 'NOT_CONNECTED'))

    const res = await route('/declaration/validate').handler(post('/declaration/validate'), makeContext())

    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toMatchObject({ code: 'NOT_CONNECTED' })
  })
})

describe('POST /declaration/draft', () => {
  it("keeps the saved draft's kontrollresultat, read from where the utkast answer nests it", async () => {
    mockSkvRequest.mockResolvedValueOnce(answer(RAML_UTKAST_POST))
    const ctx = makeContext()

    const res = await route('/declaration/draft').handler(post('/declaration/draft'), ctx)

    expect(res.status).toBe(200)
    const [key, raw] = vi.mocked(ctx.settings.set).mock.calls[0]
    expect(key).toBe('submission_202606')
    expect(JSON.parse(raw as string)).toMatchObject({
      status: 'draft_saved',
      kontrollresultat: { status: 'OK', resultat: [] },
    })
  })
})
