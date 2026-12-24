/**
 * submitAgiChain (lib/agi-submit.ts): the one AGI "skicka för signering"
 * chain behind the panel's one-click route and MCP approval. Skatteverket is
 * never called: the AGI client and the underlag builder are mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/utils')>()),
  sleep: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  buildAgiUnderlag: vi.fn(),
  refreshAgiUnderlag: vi.fn(),
}))
vi.mock('../lib/agi-client', () => ({
  agiPostUnderlag: vi.fn(),
  agiGetKontrollresultat: vi.fn(),
  agiSkapaGranskningsunderlag: vi.fn(),
  agiTaBortSparadInlamning: vi.fn(),
}))

import { createAgiSigningLink, submitAgiChain, submitAgiUnderlag } from '../lib/agi-submit'
import { buildAgiUnderlag, refreshAgiUnderlag } from '../lib/declaration-prep'
import { agiGetKontrollresultat, agiPostUnderlag, agiSkapaGranskningsunderlag, agiTaBortSparadInlamning } from '../lib/agi-client'

const settingsMock = { get: vi.fn(), set: vi.fn().mockResolvedValue(undefined), clear: vi.fn() }
const settings = settingsMock as never

/** The settings writes under one key, in order. */
function writesTo(key: string): unknown[] {
  return settingsMock.set.mock.calls.filter(([k]) => k === key).map(([, value]) => value)
}

beforeEach(() => {
  vi.clearAllMocks()
  // No inlämning of ours is waiting in Eget utrymme unless a test says so.
  settingsMock.get.mockResolvedValue(null)
  vi.mocked(refreshAgiUnderlag).mockResolvedValue({ ok: true, outcome: 'unchanged' })
  vi.mocked(buildAgiUnderlag).mockResolvedValue({
    arbetsgivare: '165560000000',
    period: '202606',
    xml: '<Skatteverket/>',
    periodYear: 2026,
    periodMonth: 6,
    salaryRunId: 'run-1',
  } as never)
  vi.mocked(agiPostUnderlag).mockResolvedValue({ ok: true, data: { inlamningId: 42 } } as never)
  vi.mocked(agiGetKontrollresultat).mockResolvedValue({ ok: true, data: { status: 'DONE_SUCCESS' } } as never)
  vi.mocked(agiSkapaGranskningsunderlag).mockResolvedValue({
    ok: true,
    data: { tillstand: 'LOCKED_FOR_SIGNING', link: 'https://skatteverket.se/sign', meddelande: null },
  } as never)
})

describe('submitAgiUnderlag: a fresh underlag, never a stale stored one (issue #69)', () => {
  it('regenerates the run\'s underlag before it reads and posts it', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(refreshAgiUnderlag).mockResolvedValue({ ok: true, outcome: 'replaced' })
    vi.mocked(buildAgiUnderlag).mockResolvedValue({
      arbetsgivare: '165560000000',
      period: '202606',
      xml: '<Skatteverket>fresh</Skatteverket>',
      periodYear: 2026,
      periodMonth: 6,
      salaryRunId: 'run-1',
    } as never)

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result.ok).toBe(true)
    expect(refreshAgiUnderlag).toHaveBeenCalledWith(supabase, 'company-1', 'user-1', 'run-1')
    const refreshedAt = vi.mocked(refreshAgiUnderlag).mock.invocationCallOrder[0]
    expect(refreshedAt).toBeLessThan(vi.mocked(buildAgiUnderlag).mock.invocationCallOrder[0])
    expect(refreshedAt).toBeLessThan(vi.mocked(agiPostUnderlag).mock.invocationCallOrder[0])
    expect(agiPostUnderlag).toHaveBeenCalledWith(
      supabase, 'user-1', 'company-1', '<Skatteverket>fresh</Skatteverket>',
      { agRegistreradId: '165560000000', redovisningsperiod: '202606' },
    )
  })

  // The refresh's outcome leaves the step: a replaced XML means the figures
  // posted differ from the underlag last generated or downloaded, and every
  // door says so. Only 'replaced' says it.
  it.each([
    ['replaced', true],
    ['unchanged', false],
    ['filed', false],
    ['skipped', false],
  ] as const)('refresh outcome %s answers underlagRegenerated %s, on the step and on the chain', async (outcome, regenerated) => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(refreshAgiUnderlag).mockResolvedValue({ ok: true, outcome })

    const underlag = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')
    const chain = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(underlag).toMatchObject({ ok: true, underlagRegenerated: regenerated })
    expect(chain).toMatchObject({ ok: true, underlagRegenerated: regenerated })
  })

  it('stops at a refused regeneration: nothing posted, nothing flipped, no settings written', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    vi.mocked(refreshAgiUnderlag).mockResolvedValue({
      ok: false,
      code: 'AGI_INCOMPLETE_DATA',
      httpStatus: 400,
      error: 'AGI kräver telefon.',
      details: { missing_fields: ['telefon'] },
    })

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toEqual({
      ok: false,
      code: 'AGI_INCOMPLETE_DATA',
      httpStatus: 400,
      recoverable: false,
      error: 'AGI kräver telefon.',
      details: { missing_fields: ['telefon'] },
    })
    expect(buildAgiUnderlag).not.toHaveBeenCalled()
    expect(agiPostUnderlag).not.toHaveBeenCalled()
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
    expect((settings as unknown as { set: ReturnType<typeof vi.fn> }).set).not.toHaveBeenCalled()
  })
})

describe('submitAgiChain', () => {
  it('posts, checks and locks, then flips only this run\'s declaration to pending_signature', async () => {
    const { supabase, findCall, findCalls } = createQueuedMockSupabase()

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toEqual({
      ok: true,
      signingUrl: 'https://skatteverket.se/sign',
      arbetsgivare: '165560000000',
      period: '202606',
      inlamningId: 42,
      tillstand: 'LOCKED_FOR_SIGNING',
      underlagRegenerated: false,
    })
    expect(agiSkapaGranskningsunderlag).toHaveBeenCalledWith(supabase, 'user-1', 'company-1', '165560000000', '202606', { lasPeriod: true })
    expect(findCall('agi_declarations', 'update')).toEqual([{ status: 'pending_signature' }])
    // Scoped by the run: a correction run in the same period keeps its row.
    expect(findCalls('agi_declarations', 'eq')).toContainEqual(['salary_run_id', 'run-1'])
    expect(findCalls('agi_declarations', 'in')).toEqual([['status', ['generated', 'rejected']]])
  })

  it('polls a processing kontroll as many times as the caller allows, then answers recoverable', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    vi.mocked(agiGetKontrollresultat).mockResolvedValue({ ok: true, data: { status: 'PROCESSING' } } as never)

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1', { extraPolls: 7 })

    expect(agiGetKontrollresultat).toHaveBeenCalledTimes(8)
    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_PROCESSING', recoverable: true })
    expect(agiSkapaGranskningsunderlag).not.toHaveBeenCalled()
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('marks this run\'s declaration rejected on a refusal at kontroll, with the report', async () => {
    const { supabase, findCall, findCalls } = createQueuedMockSupabase()
    vi.mocked(agiGetKontrollresultat).mockResolvedValue({ ok: true, data: { status: 'DONE_REJECTED' } } as never)

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: false, code: 'AGI_KONTROLL_REJECTED', httpStatus: 422, recoverable: false })
    expect(result.ok === false && result.details?.kontrollrapport).toBeTruthy()
    expect(findCall('agi_declarations', 'update')).toEqual([{ status: 'rejected' }])
    expect(findCalls('agi_declarations', 'eq')).toContainEqual(['salary_run_id', 'run-1'])
    expect(agiSkapaGranskningsunderlag).not.toHaveBeenCalled()
  })

  // PH 217: the period record kept saying underlag_submitted after a refusal
  // at kontroll, so the panel offered "Skapa granskningsunderlag" for an
  // underlag Skatteverket had refused.
  it('records the refusal at kontroll in the period record, with Skatteverket\'s first message masked', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(agiGetKontrollresultat).mockResolvedValue({
      ok: true,
      data: {
        status: 'DONE_REJECTED',
        kontrollrapport: {
          bearbetningsfel: [],
          valideringsfel: [{ felmeddelande: 'Det angivna elementnamnet är inte giltigt för 190001010000' }],
          redovisningsperioder: [],
        },
      },
    } as never)

    await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    const writes = vi.mocked((settings as unknown as { set: ReturnType<typeof vi.fn> }).set).mock.calls
    expect(writes.map(([key]) => key)).toEqual(['agi_inlamning_202606', 'agi_submission_202606', 'agi_submission_202606'])
    expect(JSON.parse(writes[1][1] as string)).toMatchObject({ status: 'underlag_submitted', inlamningId: 42 })
    expect(JSON.parse(writes[2][1] as string)).toMatchObject({
      status: 'underlag_rejected',
      arbetsgivare: '165560000000',
      period: '202606',
      salaryRunId: 'run-1',
      inlamningId: 42,
      meddelande: 'Det angivna elementnamnet är inte giltigt för 19000101-XXXX',
    })
  })

  it('leaves the period record at underlag_submitted when kontroll accepts, until the signing link replaces it', async () => {
    const { supabase } = createQueuedMockSupabase()

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result.ok).toBe(true)
    const writes = writesTo('agi_submission_202606')
    expect(writes).toHaveLength(1)
    expect(JSON.parse(writes[0] as string)).toMatchObject({ status: 'underlag_submitted', salaryRunId: 'run-1' })
  })

  it('refuses incorrect data at granskning without flipping the declaration', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    vi.mocked(agiSkapaGranskningsunderlag).mockResolvedValue({
      ok: true,
      data: { tillstand: 'INCORRECT_DATA', link: '', meddelande: 'Fel i underlaget' },
    } as never)

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: false, code: 'AGI_GRANSKNING_INCORRECT', error: 'Fel i underlaget' })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('stops at a refused underlag, before any kontroll read', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(agiPostUnderlag).mockResolvedValue({ ok: false, status: 400, error: 'Ogiltig XML' } as never)

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toEqual({
      ok: false,
      code: 'SKATTEVERKET_SUBMIT_REJECTED',
      httpStatus: 400,
      recoverable: false,
      error: 'Ogiltig XML',
    })
    expect(agiGetKontrollresultat).not.toHaveBeenCalled()
  })
})

describe('the chain\'s steps on their own', () => {
  const target = { salaryRunId: 'run-1', arbetsgivare: '165560000000', period: '202606', periodYear: 2026, periodMonth: 6 }

  it('submitAgiUnderlag stops after kontroll, with the run it posted for', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toEqual({ ok: true, target, inlamningId: 42, kontrollrapport: null, underlagRegenerated: false })
    expect(agiSkapaGranskningsunderlag).not.toHaveBeenCalled()
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('submitAgiUnderlag carries Skatteverket\'s felkod for the route\'s log, outside details', async () => {
    const { supabase } = createQueuedMockSupabase()
    vi.mocked(agiPostUnderlag).mockResolvedValue({ ok: false, status: 400, error: 'Ogiltig XML', body: { kod: 12 } } as never)

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_SUBMIT_REJECTED', skvKod: 12 })
    expect(result.ok === false && result.details).toBeUndefined()
  })

  it('createAgiSigningLink answers a draft still being received as recoverable, without a flip', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    vi.mocked(agiSkapaGranskningsunderlag).mockResolvedValue({
      ok: true,
      data: { tillstand: 'RECEIVING', link: '', meddelande: null },
    } as never)

    const result = await createAgiSigningLink(supabase as never, 'user-1', 'company-1', settings, target)

    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_PROCESSING', recoverable: true })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })
})

// Uploads to a period that is not signed add up in Eget utrymme (Teknisk
// beskrivning 1.1.18.2, 4.2.1), so the earlier draft Accounted read in is taken
// out ("Ta bort sparad inlämning") before a new underlag goes in.
describe('submitAgiUnderlag: the earlier inlämning leaves Eget utrymme before a new one goes in', () => {
  const TRACKED = { inlamningId: 41, arbetsgivare: '165560000000', period: '202606', salaryRunId: 'run-1', postedAt: '2026-07-01T08:00:00.000Z' }

  it('removes the tracked inlämning first, then posts and tracks the new one', async () => {
    const { supabase } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(agiTaBortSparadInlamning).mockResolvedValue({ ok: true, status: 200, data: { removed: true } })

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: true, inlamningId: 42 })
    expect(settingsMock.get).toHaveBeenCalledWith('agi_inlamning_202606')
    expect(agiTaBortSparadInlamning).toHaveBeenCalledWith(supabase, 'user-1', 'company-1', '165560000000', '202606', 41)
    expect(vi.mocked(agiTaBortSparadInlamning).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(agiPostUnderlag).mock.invocationCallOrder[0])
    expect(settingsMock.clear).toHaveBeenCalledWith('agi_inlamning_202606')
    expect(settingsMock.clear).toHaveBeenCalledWith('agi_submission_202606')
    expect(writesTo('agi_inlamning_202606')).toEqual([
      { inlamningId: 42, arbetsgivare: '165560000000', period: '202606', salaryRunId: 'run-1', postedAt: expect.any(String) },
    ])
  })

  it('keeps no signing link of the removed one when the new underlag is refused', async () => {
    const { supabase } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(agiTaBortSparadInlamning).mockResolvedValue({ ok: true, status: 200, data: { removed: true } })
    vi.mocked(agiPostUnderlag).mockResolvedValue({ ok: false, status: 400, error: 'Ogiltig fil.' })

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_SUBMIT_REJECTED' })
    expect(settingsMock.clear).toHaveBeenCalledWith('agi_submission_202606')
    expect(settingsMock.set).not.toHaveBeenCalled()
  })

  it('goes on when Skatteverket has nothing left to remove (404: refused at kontroll, removed in the e-tjänst, signed)', async () => {
    const { supabase } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(agiTaBortSparadInlamning).mockResolvedValue({ ok: true, status: 404, data: { removed: false } })

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: true, inlamningId: 42 })
    expect(agiPostUnderlag).toHaveBeenCalledTimes(1)
    expect(settingsMock.clear).toHaveBeenCalledWith('agi_inlamning_202606')
  })

  it('posts nothing when the earlier inlämning could not be removed, and keeps tracking it', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(agiTaBortSparadInlamning).mockResolvedValue({
      ok: false, status: 403, error: 'Användaren saknar behörighet.', body: { kod: 3, meddelandeTillAnvandare: 'Användaren saknar behörighet.' },
    })

    const result = await submitAgiChain(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({
      ok: false,
      code: 'AGI_SUPERSEDED_INLAMNING_NOT_REMOVED',
      httpStatus: 409,
      recoverable: false,
      skvKod: 3,
    })
    expect(result.ok === false && result.error).toContain('(Användaren saknar behörighet)')
    expect(result.ok === false && result.error).toContain('ta bort utkastet i Skatteverkets e-tjänst Arbetsgivardeklaration')
    expect(agiPostUnderlag).not.toHaveBeenCalled()
    expect(agiSkapaGranskningsunderlag).not.toHaveBeenCalled()
    expect(settingsMock.clear).not.toHaveBeenCalled()
    expect(settingsMock.set).not.toHaveBeenCalled()
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('reads Skatteverket\'s service down at the removal as it reads it at the underlag: recoverable, nothing posted', async () => {
    const { supabase } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(agiTaBortSparadInlamning).mockResolvedValue({ ok: false, status: 503, error: 'Skatteverket svarade med 503' })

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result).toMatchObject({ ok: false, code: 'SKATTEVERKET_SUBMIT_REJECTED', httpStatus: 503, recoverable: true })
    expect(agiPostUnderlag).not.toHaveBeenCalled()
  })

  it('calls nothing when no inlämning is tracked, or the stored value is not one', async () => {
    for (const stored of [null, { inlamningId: 'x', arbetsgivare: '165560000000', period: '202606' }, 'agi_inlamning']) {
      vi.clearAllMocks()
      settingsMock.get.mockResolvedValue(stored)
      const { supabase } = createQueuedMockSupabase()

      const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

      expect(result.ok).toBe(true)
      expect(agiTaBortSparadInlamning).not.toHaveBeenCalled()
    }
  })

  it('removes nothing when the underlag itself cannot be built', async () => {
    const { supabase } = createQueuedMockSupabase()
    settingsMock.get.mockResolvedValue(TRACKED)
    vi.mocked(refreshAgiUnderlag).mockResolvedValue({
      ok: false, code: 'AGI_INCOMPLETE_DATA', httpStatus: 400, error: 'AGI kräver telefon.',
    })

    const result = await submitAgiUnderlag(supabase as never, 'user-1', 'company-1', settings, 'run-1')

    expect(result.ok).toBe(false)
    expect(agiTaBortSparadInlamning).not.toHaveBeenCalled()
    expect(agiPostUnderlag).not.toHaveBeenCalled()
  })
})
