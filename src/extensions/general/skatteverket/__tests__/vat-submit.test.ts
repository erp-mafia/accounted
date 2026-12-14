/**
 * Tests for the shared VAT submit chain (kontrollera -> utkast -> lås).
 * Covers the stage discriminator semantics that the one-click route and the
 * pending-operations commit service both rely on: validation errors abort
 * before any SKV write, draft failures are retry-safe, lock failures report
 * that the draft survived in Eget utrymme.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSkvRequest = vi.fn()
vi.mock('../lib/api-client', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, skvRequest: (...a: unknown[]) => mockSkvRequest(...a) }
})

const mockBuildMomsuppgift = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, buildMomsuppgift: (...a: unknown[]) => mockBuildMomsuppgift(...a) }
})

vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: vi.fn() }))

// The completeness verdict runs for real over the declaration the prep
// returns; only its per-verifikat ledger scan is stubbed.
const mockFindRcBasisGaps = vi.fn()
vi.mock('@/lib/reports/rc-basis-gaps', () => ({
  findRcBasisGaps: (...a: unknown[]) => mockFindRcBasisGaps(...a),
}))

import { submitVatDeclarationChain, VAT_LOCKED_UNANSWERED_SV } from '../lib/vat-submit'
import { SkatteverketUnavailableError } from '../lib/api-client'
import type { ExtensionContext } from '@/lib/extensions/types'
import { COMPLETE_VAT_DECLARATION, INCOMPLETE_VAT_DECLARATION } from './vat-declaration-fixture'
import {
  KONTROLLERA_WARNING_ONLY,
  RAML_INLAMNAT_GET,
  RAML_KONTROLLERA_POST,
  RAML_LAS_PUT,
  RAML_UTKAST_GET,
} from '@/tests/fixtures/skatteverket-momsdeklaration'

const PARAMS = { periodType: 'monthly' as const, year: 2026, period: 6 }

const COMPLETE = COMPLETE_VAT_DECLARATION
const INCOMPLETE = INCOMPLETE_VAT_DECLARATION

function makeCtx() {
  return {
    supabase: {rpc:vi.fn().mockResolvedValue({data:'read-lease-token',error:null})},
    userId: 'user-1',
    companyId: 'company-1',
    settings: { set: vi.fn().mockResolvedValue(undefined) },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

beforeEach(() => {
  vi.clearAllMocks()
  mockBuildMomsuppgift.mockResolvedValue({
    redovisare: '165560000000',
    redovisningsperiod: '202606',
    momsuppgift: { summaMoms: 150 },
    declaration: COMPLETE,
  })
  mockFindRcBasisGaps.mockResolvedValue([])
})

describe('submitVatDeclarationChain: completeness gate', () => {
  it.each([
    ['the one-click route (with kontrollera)', { validate: true }],
    ['the approval commit (no kontrollera)', {}],
  ])('an incomplete declaration stops before any call to Skatteverket: %s', async (_label, options) => {
    mockBuildMomsuppgift.mockResolvedValueOnce({
      redovisare: '165560000000',
      redovisningsperiod: '202606',
      momsuppgift: { summaMoms: 0 },
      declaration: INCOMPLETE,
    })

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS, options)

    expect(result).toMatchObject({
      ok: false,
      stage: 'completeness',
      httpStatus: 422,
      draftSaved: false,
      kontrollresultat: null,
    })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toMatch(/ofullständig/)
    expect(result.completenessChecks).toContainEqual(
      expect.objectContaining({ code: 'RC_BASIS_MISSING', status: 'ERROR' }),
    )
    expect(mockSkvRequest).not.toHaveBeenCalled()
    expect((ctx.settings.set as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('scans the räkenskapsår the declaration was computed for', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ signeringsLank: 'https://skv.test/s' }) }) // lås

    await submitVatDeclarationChain(makeCtx(), { ...PARAMS, fiscalPeriodId: 'fp-1' })

    expect(mockBuildMomsuppgift).toHaveBeenCalledWith(expect.anything(), 'company-1', { ...PARAMS, fiscalPeriodId: 'fp-1' })
    expect(mockFindRcBasisGaps).toHaveBeenCalledWith(expect.anything(), 'company-1', 'monthly', 2026, 6, { fiscalPeriodId: 'fp-1' })
  })
})

describe('submitVatDeclarationChain', () => {
  // Skatteverket's own example answer (RAML 200_kontrollresultat.raml):
  // Kontrollera answers the kontrollresultat itself, status and resultat at
  // the top level, not nested as the utkast answer nests it.
  it('validation ERRORs abort before any write at SKV', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => RAML_KONTROLLERA_POST,
    })

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS, { validate: true })

    expect(result).toMatchObject({
      ok: false,
      stage: 'validation',
      httpStatus: 422,
      draftSaved: false,
      kontrollresultat: RAML_KONTROLLERA_POST,
    })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toBe(
      'Skatteverkets kontroll visade 1 fel: ruta 49 (Moms att betala eller få tillbaka): Det måste finnas ett belopp i fält 49.',
    )
    // Only the kontrollera call: no utkast, no lås, no persisted state.
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
    expect(mockSkvRequest.mock.calls[0][4]).toBe('/kontrollera/165560000000/202606')
    expect((ctx.settings.set as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('a Kontrollera answer nested under kontrollResultat still stops the chain', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ kontrollResultat: RAML_KONTROLLERA_POST }),
    })

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS, { validate: true })

    expect(result).toMatchObject({ ok: false, stage: 'validation', httpStatus: 422, draftSaved: false })
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
  })

  it('a status of ERROR without an itemised finding stops the chain too', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ERROR', resultat: [] }),
    })

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS, { validate: true })

    expect(result).toMatchObject({ ok: false, stage: 'validation', httpStatus: 422, draftSaved: false })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toBe('Skatteverket hittade 1 valideringsfel i deklarationen.')
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
  })

  it('validation warnings do not block: full chain runs to signing link', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => KONTROLLERA_WARNING_ONLY,
      }) // kontrollera
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({ kontrollResultat: { status: 'OK' } }),
      }) // utkast
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({ signeringsLank: 'https://skv.test/sign/abc' }),
      }) // lås
      .mockResolvedValueOnce({ ok: false, status: 404 }) // inlämnat: nothing on file

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS, { validate: true })

    expect(result).toMatchObject({ ok: true, signingUrl: 'https://skv.test/sign/abc' })
    expect(mockSkvRequest).toHaveBeenCalledTimes(4)
    // Locked state persisted with the picker params for the kvittens cron.
    const setMock = ctx.settings.set as ReturnType<typeof vi.fn>
    const lastState = JSON.parse(setMock.mock.calls.at(-1)![1] as string)
    expect(lastState).toMatchObject({
      status: 'draft_locked',
      periodType: 'monthly',
      year: 2026,
      period: 6,
      signeringsLank: 'https://skv.test/sign/abc',
      kvittenserAtLock: [],
    })
  })

  // MOMS-01: /inlamnat lists every filing of the period, so the lock records
  // when it was taken and which filings were already on file. Only a filing
  // after it is the locked declaration's signature.
  it('the lock keeps the time it was taken and the kvittensnummer Skatteverket already had', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-01T08:30:00Z'), toFake: ['Date'] })
    try {
      mockSkvRequest
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => RAML_LAS_PUT }) // lås
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => RAML_INLAMNAT_GET }) // inlämnat

      const ctx = makeCtx()
      const result = await submitVatDeclarationChain(ctx, PARAMS)

      expect(result).toMatchObject({ ok: true, signingUrl: 'signingBaseURL' })
      expect(mockSkvRequest).toHaveBeenCalledTimes(3)
      expect(mockSkvRequest.mock.calls[2].slice(3)).toEqual([
        'GET',
        '/inlamnat/165560000000/202606',
        {
          endpoint: 'inlamnat',
          agRegistreradId: '165560000000',
          redovisningsperiod: '202606',
          okStatuses: [404],
          expectJson: true,
        },
      ])
      const state = JSON.parse((ctx.settings.set as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as string)
      expect(state).toMatchObject({
        status: 'draft_locked',
        lockedAt: '2026-07-01T08:30:00.000Z',
        kvittenserAtLock: ['cedbf89f-a5ef-4cee-821f-a4cffcf6cc6c'],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed read of the filings on file never fails the lock: the state keeps the lock time alone', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => RAML_LAS_PUT }) // lås
      .mockRejectedValueOnce(new Error('fetch failed')) // inlämnat

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS)

    expect(result).toMatchObject({ ok: true })
    const state = JSON.parse((ctx.settings.set as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1] as string)
    expect(state.status).toBe('draft_locked')
    expect(typeof state.lockedAt).toBe('string')
    expect(state).not.toHaveProperty('kvittenserAtLock')
  })

  it('skips kontrollera when validate is not requested', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({ signeringsLank: 'https://skv.test/sign/xyz' }),
      }) // lås
      .mockResolvedValueOnce({ ok: false, status: 404 }) // inlämnat

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({ ok: true, signingUrl: 'https://skv.test/sign/xyz' })
    expect(mockSkvRequest).toHaveBeenCalledTimes(3)
    expect(mockSkvRequest.mock.calls[0][4]).toBe('/utkast/165560000000/202606')
  })

  it('utkast failure -> stage draft, nothing saved, retry-safe', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: false, status: 400, text: async () => 'bad rutor',
    })

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS)

    expect(result).toMatchObject({
      ok: false, stage: 'draft', httpStatus: 400, draftSaved: false,
    })
    expect(mockSkvRequest).toHaveBeenCalledTimes(1) // never reached /las
    expect((ctx.settings.set as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
  })

  it('lås failure -> stage lock with draftSaved: true', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({ ok: false, status: 409, text: async () => 'redan låst' }) // lås

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({
      ok: false, stage: 'lock', httpStatus: 409, draftSaved: true,
    })
  })

  // crm#1866: the refused call's body used to be glued to the status as text,
  // so an envelope with both messages null read as an empty error.
  it('a refused utkast says what Skatteverket answered, as a sentence and in fields', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: false, status: 400,
      text: async () => JSON.stringify({ kod: 400, meddelandeTillAnvandare: null, meddelandeTillUtvecklare: null }),
    })

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    if (result.ok) throw new Error('unreachable')
    expect(result.error).toMatch(/^Skatteverket tog inte emot utkastet och angav ingen orsak \(svarskod 400\)\. /)
    expect(result.error).not.toContain('meddelandeTillAnvandare')
    expect(result.skv).toEqual({ skv_step: 'draft', skv_status: 400, skv_kod: 400 })
  })

  it('a refused kontrollera is read the same way, before anything is written', async () => {
    mockSkvRequest.mockResolvedValueOnce({
      ok: false, status: 404,
      text: async () => JSON.stringify({
        kod: 404, meddelandeTillAnvandare: 'Period saknas',
        meddelandeTillUtvecklare: 'Ingen redovisningsperiod för [202606] kunde hittas',
      }),
    })

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS, { validate: true })

    expect(result).toMatchObject({ ok: false, stage: 'validation', httpStatus: 404, draftSaved: false })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toContain('Skatteverket tog inte emot deklarationen för kontroll: Period saknas.')
    expect(result.skv).toMatchObject({ skv_step: 'validate', skv_status: 404, skv_user_message: 'Period saknas' })
    expect(mockSkvRequest).toHaveBeenCalledTimes(1)
  })

  it('a refused lås says the draft is saved, what Skatteverket answered and what its kontroll of the draft found', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({
        ok: true, status: 200,
        json: async () => ({
          kontrollResultat: {
            status: 'ERROR',
            resultat: [{ kod: '49', status: 'ERROR', beskrivning: 'Det måste finnas ett belopp i fält 49.' }],
          },
        }),
      }) // utkast
      .mockResolvedValueOnce({
        ok: false, status: 400,
        text: async () => JSON.stringify({ kod: 400, meddelandeTillAnvandare: null, meddelandeTillUtvecklare: null }),
      }) // lås

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({ ok: false, stage: 'lock', httpStatus: 400, draftSaved: true })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toBe(
      'Utkastet är sparat hos Skatteverket. Skatteverket låste inte utkastet för signering. ' +
        'Skatteverkets kontroll visade 1 fel: ruta 49 (Moms att betala eller få tillbaka): Det måste finnas ett belopp i fält 49. ' +
        'Försök igen om en stund. Går det fortfarande inte kan deklarationen lämnas direkt i Skatteverkets e-tjänst.',
    )
    expect(result.skv).toEqual({ skv_step: 'lock', skv_status: 400, skv_kod: 400 })
  })

  it('lås without signeringsLank -> stage lock 502, locked without a link, and where to sign', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // lås, no link

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({
      ok: false, stage: 'lock', httpStatus: 502, draftSaved: true, lockedWithoutLink: true,
    })
    if (result.ok) throw new Error('unreachable')
    expect(result.error).toBe(
      'Skatteverket låste deklarationen men returnerade ingen signeringslänk. ' +
        'Signera den i e-tjänsten Lämna momsdeklaration, eller lås upp utkastet under Fler åtgärder på momsdeklarationen och skicka igen för att få en signeringslänk.',
    )
  })
})

// MOMS-08. A lock with no answer in time may have been made at Skatteverket,
// and a locked draft can be neither saved again nor deleted (Tjänstebeskrivning
// Momsdeklaration 1.6, 4.1.1): told only that the lock failed, a person who
// sent again met "Utkastet är låst" (409). GET /utkast says whether it is
// locked (`last`, RAML 200_utkastGET).
describe('submitVatDeclarationChain: a lock with no answer in time', () => {
  const noAnswer = () => new SkatteverketUnavailableError(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
  const draftRead = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
  // Skatteverket's own answer when its service does not answer in time (4.1.1.5).
  const skvTimeout = () => ({
    ok: false, status: 504,
    text: async () => JSON.stringify({ kod: 504, meddelandeTillAnvandare: 'Tekniskt fel', meddelandeTillUtvecklare: 'Timeout' }),
  })
  const READ_DRAFT_AUDIT = {
    endpoint: 'declaration/draft/read',
    agRegistreradId: '165560000000',
    redovisningsperiod: '202606',
    okStatuses: [404],
    expectJson: true,
  }

  it('made all the same: says the declaration is locked and where to sign, with no lock retry offered', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockRejectedValueOnce(noAnswer()) // lås: no answer
      .mockResolvedValueOnce(draftRead({ ...RAML_UTKAST_GET, last: true })) // utkast read

    const ctx = makeCtx()
    const result = await submitVatDeclarationChain(ctx, PARAMS)

    expect(result).toMatchObject({
      ok: false, stage: 'lock', httpStatus: 504, draftSaved: true, lockedWithoutLink: true,
      error: VAT_LOCKED_UNANSWERED_SV,
    })
    expect(VAT_LOCKED_UNANSWERED_SV).toBe(
      'Deklarationen är låst för signering hos Skatteverket, men svaret med signeringslänken kom inte fram i tid. ' +
        'Signera den i e-tjänsten Lämna momsdeklaration, eller lås upp utkastet under Fler åtgärder på momsdeklarationen och skicka igen för att få en signeringslänk.',
    )
    expect(mockSkvRequest).toHaveBeenCalledTimes(3)
    expect(mockSkvRequest.mock.calls[1].slice(3, 5)).toEqual(['PUT', '/las/165560000000/202606'])
    expect(mockSkvRequest.mock.calls[2].slice(3)).toEqual(['GET', '/utkast/165560000000/202606', READ_DRAFT_AUDIT])
    // No signing link to keep: the state stays as the saved draft left it.
    const states = (ctx.settings.set as ReturnType<typeof vi.fn>).mock.calls.map((call) => JSON.parse(call[1] as string))
    expect(states.map((state) => state.status)).toEqual(['draft_saved'])
  })

  it("Skatteverket's own 504 Timeout on the lock is read the same way", async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce(skvTimeout()) // lås
      .mockResolvedValueOnce(draftRead({ ...RAML_UTKAST_GET, last: true })) // utkast read

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({ ok: false, stage: 'lock', httpStatus: 504, lockedWithoutLink: true, error: VAT_LOCKED_UNANSWERED_SV })
    if (result.ok) throw new Error('unreachable')
    expect(result.skv).toBeUndefined()
  })

  it('not made: the 504 stays what Skatteverket answered, with the lock to retry', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce(skvTimeout()) // lås
      .mockResolvedValueOnce(draftRead(RAML_UTKAST_GET)) // utkast read: saved, not locked

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({ ok: false, stage: 'lock', httpStatus: 504, draftSaved: true })
    if (result.ok) throw new Error('unreachable')
    expect(result.lockedWithoutLink).toBeUndefined()
    expect(result.error).toBe(
      'Utkastet är sparat hos Skatteverket. Skatteverket låste inte utkastet för signering: Tekniskt fel. ' +
        'Skatteverkets detalj: Timeout. Skatteverkets tjänst har ett tekniskt fel just nu. Försök igen om en stund.',
    )
    expect(result.skv).toMatchObject({ skv_step: 'lock', skv_status: 504 })
  })

  it('not made: no answer stays no answer, thrown as it was', async () => {
    const thrown = noAnswer()
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockRejectedValueOnce(thrown) // lås: no answer
      .mockResolvedValueOnce(draftRead(RAML_UTKAST_GET)) // utkast read: saved, not locked

    await expect(submitVatDeclarationChain(makeCtx(), PARAMS)).rejects.toBe(thrown)
    expect(mockSkvRequest).toHaveBeenCalledTimes(3)
  })

  it('a draft that cannot be read says nothing either way: the no answer is thrown as it was', async () => {
    const thrown = noAnswer()
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockRejectedValueOnce(thrown) // lås: no answer
      .mockRejectedValueOnce(noAnswer()) // utkast read: no answer either

    await expect(submitVatDeclarationChain(makeCtx(), PARAMS)).rejects.toBe(thrown)
  })

  it('a draft Skatteverket does not have (404) is not taken for locked', async () => {
    const thrown = noAnswer()
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockRejectedValueOnce(thrown) // lås: no answer
      .mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({ kod: 404 }) }) // utkast read

    await expect(submitVatDeclarationChain(makeCtx(), PARAMS)).rejects.toBe(thrown)
  })

  // 4.1.1.5: a 503 on the lock is Skatteverket saying it could not lock
  // ("inte möjligt att låsa då det för tillfället inte går att nå tjänsten som
  // behövs för att skriva under"): an answer, so nothing is read again.
  it('an answer that says the lock was not made is not read again', async () => {
    mockSkvRequest
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) }) // utkast
      .mockResolvedValueOnce({
        ok: false, status: 503,
        text: async () => JSON.stringify({ kod: 503, meddelandeTillAnvandare: 'Tjänsten för att skriva under är inte tillgänglig just nu' }),
      }) // lås

    const result = await submitVatDeclarationChain(makeCtx(), PARAMS)

    expect(result).toMatchObject({ ok: false, stage: 'lock', httpStatus: 503, draftSaved: true })
    expect(mockSkvRequest).toHaveBeenCalledTimes(2)
  })
})
