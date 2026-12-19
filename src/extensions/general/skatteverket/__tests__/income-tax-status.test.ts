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

const statusesMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  getIncomeTaxStatuses: (...args: unknown[]) => statusesMock(...args),
}))

import { SkatteverketAuthError } from '../lib/api-client'
import {
  incomeTaxStatusKey,
  readStoredIncomeTaxStatus,
  recordIncomeTaxStatus,
  savedUnderlagState,
  statusBeforeUpload,
  type SentUnderlag,
  type StoredIncomeTaxStatus,
} from '../lib/income-tax-status'

const FISCAL_PERIOD_ID = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'

function makeCtx() {
  return {
    supabase: { from: vi.fn() },
    companyId: 'company-1',
    settings: { get: vi.fn(), set: vi.fn(async () => undefined), clear: vi.fn() },
  } as never as Parameters<typeof recordIncomeTaxStatus>[0] & {
    settings: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> }
  }
}

/** What was last kept for the year. */
function keptBy(ctx: ReturnType<typeof makeCtx>) {
  const [key, value] = ctx.settings.set.mock.lastCall as [string, string]
  expect(key).toBe(`income_tax_status_${FISCAL_PERIOD_ID}`)
  return JSON.parse(value) as StoredIncomeTaxStatus & { environment: string }
}

const FILED = 'Deklaration inlämnad'
const DECIDED = 'Slutlig skatt fastställd'
const SENT_OUT = 'Deklaration utskickad'

/** What Skatteverket answers about the year. */
function answer(status: string | null, statusDatum: string | null = '2026-05-04', checkedAt = '2026-12-14T09:00:00.000Z') {
  return {
    raTom: '2025-12-31',
    form: 'INK2' as const,
    current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: 'INK2', status, statusDatum },
    checkedAt,
  }
}

/** The same as it is kept when nothing was kept before. */
function kept(...asked: Parameters<typeof answer>): StoredIncomeTaxStatus {
  const { current, checkedAt, ...year } = answer(...asked)
  return {
    ...year,
    current,
    checkedAt,
    filed: current?.status === FILED ? { statusDatum: current.statusDatum, checkedAt } : null,
    filedBefore: null,
  }
}

beforeEach(() => {
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.skatteverket.se/foretag/inkomstdeklaration/v1')
  completeMock.mockReset()
  completeMock.mockResolvedValue({ completed: 1 })
  statusesMock.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('recordIncomeTaxStatus', () => {
  it('keeps the answer under the year, and ticks off the INK2 deadline once the return is filed', async () => {
    const ctx = makeCtx()

    const now = await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, answer(FILED))

    expect(now).toEqual(kept(FILED))
    expect(keptBy(ctx)).toEqual({ ...kept(FILED), environment: 'production' })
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

    await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, { ...answer(FILED), raTom: '2026-06-30', form: 'INK3' })

    expect(completeMock).toHaveBeenCalledWith(
      ctx.supabase,
      'company-1',
      ['inkomstdeklaration_ideell_forening'],
      '2025/2026',
      'submitted',
    )
  })

  it('ticks nothing off for a return sent out, for slutlig skatt alone, or when Skatteverket lists none', async () => {
    for (const status of [SENT_OUT, DECIDED, null]) {
      const ctx = makeCtx()
      await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, answer(status))
      expect(ctx.settings.set).toHaveBeenCalledTimes(1)
    }
    expect(completeMock).not.toHaveBeenCalled()
  })

  it("leaves the real deadline alone when Skatteverket's test service says the return is filed", async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
    const ctx = makeCtx()
    await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, answer(FILED))
    expect(keptBy(ctx)).toMatchObject({ environment: 'test' })
    expect(completeMock).not.toHaveBeenCalled()
  })

  it('remembers the filed return once the status no longer shows it, and the one before it, for the same year end only', async () => {
    const ctx = makeCtx()
    /** Records an answer on top of what is kept, as the next read does. */
    const next = async (asked: Parameters<typeof recordIncomeTaxStatus>[2]) => {
      const now = await recordIncomeTaxStatus(ctx, FISCAL_PERIOD_ID, asked)
      ctx.settings.get.mockResolvedValue(JSON.stringify(keptBy(ctx)))
      return now
    }
    const may = { statusDatum: '2026-05-04', checkedAt: '2026-05-05T06:00:00.000Z' }
    const june = { statusDatum: '2026-06-10', checkedAt: '2026-06-11T06:00:00.000Z' }

    expect(await next(answer(FILED, '2026-05-04', may.checkedAt))).toMatchObject({ filed: may, filedBefore: null })
    // Asked again: the same day is the same return.
    const again = '2026-05-06T06:00:00.000Z'
    expect(await next(answer(FILED, '2026-05-04', again))).toMatchObject({ filed: { ...may, checkedAt: again }, filedBefore: null })
    // Another day is another return: a correction was signed.
    expect(await next(answer(FILED, '2026-06-10', june.checkedAt))).toMatchObject({ filed: june, filedBefore: { ...may, checkedAt: again } })
    for (const status of [DECIDED, SENT_OUT, null]) {
      expect(await next(answer(status, '2026-12-10'))).toMatchObject({ filed: june, filedBefore: { ...may, checkedAt: again } })
    }

    expect(await next({ ...answer(DECIDED), raTom: '2026-04-30' })).toMatchObject({ filed: null, filedBefore: null })
  })
})

describe('readStoredIncomeTaxStatus', () => {
  it('reads back what was stored, as a string or an object', () => {
    for (const state of [
      kept(SENT_OUT),
      kept(null),
      kept(FILED),
      { ...kept(DECIDED), filed: { statusDatum: null, checkedAt: 'x' }, filedBefore: { statusDatum: '2026-05-04', checkedAt: 'y' } },
    ]) {
      const stored = { ...state, environment: 'production' }
      expect(readStoredIncomeTaxStatus(JSON.stringify(stored))).toEqual(state)
      expect(readStoredIncomeTaxStatus(stored)).toEqual(state)
    }
  })

  it("takes nothing for a state that Skatteverket's other service answered, or that does not say which did", () => {
    expect(readStoredIncomeTaxStatus({ ...kept(FILED), environment: 'test' })).toBeNull()
    expect(readStoredIncomeTaxStatus(kept(FILED))).toBeNull()
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1')
    expect(readStoredIncomeTaxStatus({ ...kept(FILED), environment: 'test' })).toEqual(kept(FILED))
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

describe('savedUnderlagState', () => {
  // Sent 2026-05-04 at 12:00 in Sweden, the only one; Skatteverket asked two days later.
  const sent: SentUnderlag = { sentAt: '2026-05-04T10:00:00.000Z', saved: true, earlierAt: null }
  const SAME_DAY = '2026-05-04T18:00:00.000Z'
  const LATER = '2026-05-06T06:00:00.000Z'
  const asked = (status: string | null, statusDatum: string | null = null, checkedAt = LATER) => kept(status, statusDatum, checkedAt)

  it('waits while Skatteverket has no return: never asked, none listed, only sent out', () => {
    expect(savedUnderlagState(sent, null)).toBe('waiting')
    expect(savedUnderlagState(sent, asked(null))).toBe('waiting')
    expect(savedUnderlagState(sent, asked(SENT_OUT, '2026-05-05'))).toBe('waiting')
  })

  it('is filed when a return came in on a later day, whatever was sent before it and whether or not it was saved', () => {
    const later = asked(FILED, '2026-05-05')
    expect(savedUnderlagState(sent, later)).toBe('filed')
    expect(savedUnderlagState({ ...sent, earlierAt: '2026-05-04T08:00:00.000Z' }, later)).toBe('filed')
    expect(savedUnderlagState({ ...sent, saved: false }, later)).toBe('filed')
  })

  it('waits when it replaces a return filed before it was sent', () => {
    expect(savedUnderlagState(sent, asked(FILED, '2026-05-03'))).toBe('waiting')
    // Skatteverket was asked before the upload and not since: the day is not needed.
    expect(savedUnderlagState(sent, asked(FILED, null, '2026-05-04T09:59:00.000Z'))).toBe('waiting')
    expect(savedUnderlagState(sent, asked(FILED, '2026-05-04', '2026-05-04T09:59:00.000Z'))).toBe('waiting')
  })

  it('takes a return from the day it was sent for it when it was saved and the only one', () => {
    const sameDay = asked(FILED, '2026-05-04')
    expect(savedUnderlagState(sent, sameDay)).toBe('filed')
    // No answer said it was saved: the return may have come in another way that morning.
    expect(savedUnderlagState({ ...sent, saved: false }, sameDay)).toBe('unknown')
    // An earlier one may have been signed that morning, and this one still wait.
    expect(savedUnderlagState({ ...sent, earlierAt: '2026-05-04T08:00:00.000Z' }, sameDay)).toBe('unknown')
    expect(savedUnderlagState({ ...sent, earlierAt: '2026-04-20T08:00:00.000Z' }, sameDay)).toBe('unknown')
  })

  it('knows a correction signed the day it was sent, when the return before it had taken the earlier underlag', () => {
    const correction: SentUnderlag = { ...sent, earlierAt: '2026-04-20T08:00:00.000Z' }
    const after = (statusDatum: string | null, checkedAt = '2026-04-25T06:00:00.000Z') => ({
      ...asked(FILED, '2026-05-04'),
      filedBefore: { statusDatum, checkedAt },
    })
    expect(savedUnderlagState(correction, after('2026-04-20'))).toBe('filed')
    expect(savedUnderlagState(correction, after('2026-04-22'))).toBe('filed')
    // That return is older than the earlier underlag, or names no day: the earlier one may have been signed now.
    expect(savedUnderlagState(correction, after('2026-04-19'))).toBe('unknown')
    expect(savedUnderlagState(correction, after(null))).toBe('unknown')
    expect(savedUnderlagState(correction, after('2026-04-20', '2026-04-20T07:00:00.000Z'))).toBe('unknown')
  })

  it('cannot tell without a day, unless Skatteverket was asked the day it was sent: the status is loaded at night', () => {
    expect(savedUnderlagState(sent, asked(FILED, null))).toBe('unknown')
    expect(savedUnderlagState(sent, asked(FILED, null, SAME_DAY))).toBe('waiting')
  })

  it('never takes a decided tax as signed, and waits until a later night could have shown the signature', () => {
    expect(savedUnderlagState(sent, asked(DECIDED, '2026-05-05'))).toBe('unknown')
    expect(savedUnderlagState(sent, asked(DECIDED, null))).toBe('unknown')
    // Sent after the tax was decided: an omprövning once it is signed, which the status never shows.
    expect(savedUnderlagState(sent, asked(DECIDED, '2026-04-30', SAME_DAY))).toBe('waiting')
    expect(savedUnderlagState(sent, asked(DECIDED, '2026-04-30'))).toBe('unknown')
  })

  it.each([DECIDED, SENT_OUT, null])('stays filed once it was seen filed, when the status says something else later (%s)', (status) => {
    const since = (statusDatum: string | null, checkedAt: string) => ({
      ...asked(status, '2026-12-10', '2026-12-11T06:00:00.000Z'),
      filed: { statusDatum, checkedAt },
    })
    expect(savedUnderlagState(sent, since('2026-05-05', LATER))).toBe('filed')
    // Filed before this one was sent, or seen before: nothing says this one was signed.
    const open = status === DECIDED ? 'unknown' : 'waiting'
    expect(savedUnderlagState(sent, since('2026-05-03', LATER))).toBe(open)
    expect(savedUnderlagState(sent, since('2026-05-04', '2026-05-04T09:00:00.000Z'))).toBe(open)
    expect(savedUnderlagState(sent, since(null, LATER))).toBe('unknown')
  })

  it('stays filed when a later status names no day, which cannot tell about an underlag sent since', () => {
    const since: StoredIncomeTaxStatus = {
      ...asked(FILED, null, '2026-05-20T06:00:00.000Z'),
      filedBefore: { statusDatum: '2026-05-05', checkedAt: LATER },
    }
    expect(savedUnderlagState(sent, since)).toBe('filed')
    const correction: SentUnderlag = { sentAt: '2026-05-10T10:00:00.000Z', saved: true, earlierAt: sent.sentAt }
    expect(savedUnderlagState(correction, since)).toBe('unknown')
  })

  it('reads the day it was sent in Sweden: 22:30 UTC on 4 May is 5 May', () => {
    const lateEvening: SentUnderlag = { ...sent, sentAt: '2026-05-04T22:30:00.000Z' }
    expect(savedUnderlagState(lateEvening, asked(FILED, '2026-05-04'))).toBe('waiting')
    expect(savedUnderlagState(lateEvening, asked(FILED, '2026-05-05'))).toBe('filed')
  })
})

describe('statusBeforeUpload', () => {
  const NOW = new Date('2026-12-14T09:05:00.000Z')
  const YEAR = { fiscalPeriodId: FISCAL_PERIOD_ID, raTom: '2025-12-31', form: 'INK2' as const, idPers: '165560000000' }
  const FILED_ROW = { raTom: '2025-12-31', deklarationstyp: 'INK2', status: FILED, statusDatum: '2026-05-04' }

  function ctxWith(stored: StoredIncomeTaxStatus | null) {
    const ctx = makeCtx() as never as Parameters<typeof statusBeforeUpload>[0]
    ;(ctx.settings.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      stored === null ? null : JSON.stringify({ ...stored, environment: 'production' }),
    )
    return Object.assign(ctx, { userId: 'user-1' })
  }

  it("asks Skatteverket on the caller's own connection, keeps the answer and ticks off a filed return", async () => {
    statusesMock.mockResolvedValue({ ok: true, statuses: [{ ...FILED_ROW, raTom: '2024-12-31' }, FILED_ROW] })
    const ctx = ctxWith(null)

    const status = kept(FILED, '2026-05-04', NOW.toISOString())
    expect(await statusBeforeUpload(ctx, YEAR, NOW)).toEqual({ status, upToDate: true })
    expect(statusesMock).toHaveBeenCalledWith(
      { mode: 'user', supabase: ctx.supabase, userId: 'user-1', companyId: 'company-1' },
      '165560000000',
      { companyId: 'company-1', userId: 'user-1' },
      { timeoutMs: 10_000 },
    )
    expect(keptBy(ctx as never)).toMatchObject({ ...status, environment: 'production' })
    expect(completeMock).toHaveBeenCalledTimes(1)
  })

  it('does not ask again within ten minutes, and asks when the kept answer is older or for another year end', async () => {
    statusesMock.mockResolvedValue({ ok: true, statuses: [] })
    const fresh = kept(SENT_OUT, '2026-05-04', '2026-12-14T08:56:00.000Z')
    expect(await statusBeforeUpload(ctxWith(fresh), YEAR, NOW)).toEqual({ status: fresh, upToDate: true })
    expect(statusesMock).not.toHaveBeenCalled()

    await statusBeforeUpload(ctxWith(kept(SENT_OUT, '2026-05-04', '2026-12-14T08:54:00.000Z')), YEAR, NOW)
    await statusBeforeUpload(ctxWith({ ...fresh, raTom: '2025-06-30' }), YEAR, NOW)
    expect(statusesMock).toHaveBeenCalledTimes(2)
  })

  it('falls back on what was kept, and says it is not up to date, when the caller may not read the status or Skatteverket fails', async () => {
    const stored = kept(FILED, '2026-05-04', '2026-12-01T08:00:00.000Z')
    statusesMock.mockRejectedValueOnce(new SkatteverketAuthError('Ingen behörighet.', 'BEHORIGHET_SAKNAS'))
    expect(await statusBeforeUpload(ctxWith(stored), YEAR, NOW)).toEqual({ status: stored, upToDate: false })
    statusesMock.mockResolvedValueOnce({ ok: false, kind: 'skv_failing', httpStatus: 500, messageSv: 'x' })
    expect(await statusBeforeUpload(ctxWith(stored), YEAR, NOW)).toEqual({ status: stored, upToDate: false })
    statusesMock.mockRejectedValueOnce(new Error('timeout'))
    expect(await statusBeforeUpload(ctxWith(null), YEAR, NOW)).toEqual({ status: null, upToDate: false })
  })

  it.each([
    'NOT_CONNECTED',
    'SESSION_EXPIRED',
    'REFRESH_EXHAUSTED',
    'TOKEN_REVOKED',
    'TOKEN_CORRUPTED',
    'MISSING_SCOPE',
    // A token without the API's scope, the integration switched off, the gateway refusing Accounted.
    'ACCESS_DENIED',
  ] as const)(
    'stops before anything is asked when the upload would be refused too (%s)',
    async (code) => {
      const refused = new SkatteverketAuthError('Anslut igen med BankID.', code)
      statusesMock.mockRejectedValueOnce(refused)
      await expect(statusBeforeUpload(ctxWith(null), YEAR, NOW)).rejects.toBe(refused)
    },
  )
})
