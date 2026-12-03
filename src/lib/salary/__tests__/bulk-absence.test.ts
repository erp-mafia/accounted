import { describe, it, expect, vi, afterEach } from 'vitest'
import { guardStore } from '@/lib/company/tab-guard'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { refusalsByMessage, registerAbsenceDays, type AbsenceDayAnswer } from '../bulk-absence'

const DATES = ['2026-07-01', '2026-07-02', '2026-07-03', '2026-07-06', '2026-07-07']

const registered: AbsenceDayAnswer = { ok: true, status: 201, body: { data: { id: 'abs-1' } } }

/** The 24-hour cap, as the absence route answers it (its own flat shape). */
const overTheCap: AbsenceDayAnswer = {
  ok: false,
  status: 409,
  body: {
    error: 'Total tid (arbete + frånvaro) för 2026-07-02 får inte överstiga 24 timmar (försökte boka 8, befintligt 20)',
    code: 'ABSENCE_HOURS_CONFLICT',
  },
}

/** A calculated run has already read the date: the route words it from the run and the date. */
const readByRun: AbsenceDayAnswer = {
  ok: false,
  status: 409,
  body: {
    error:
      'Dagarna 2026-07-02 ingår i lönekörning 2026-07 (beräknad), som redan har räknat dem. Återställ den till utkast och registrera dagarna där.',
    code: 'SALARY_REGISTER_DATES_LOCKED_BY_RUN',
    details: { salary_run_id: 'run-jul', locked_dates: ['2026-07-02'] },
  },
}

const silentLog = { warn: () => {}, error: () => {}, info: () => {} }

/** What withRouteContext answers a write from a tab that shows another company than the active one. */
async function refusedByTheDoor(): Promise<AbsenceDayAnswer> {
  const response = errorResponseFromCode('ACTIVE_COMPANY_CHANGED', silentLog as never, { requestId: 'req-1' })
  return { ok: response.ok, status: response.status, body: await response.json() }
}

/** What the tab guard answers itself once it knows of the switch: the request never leaves the tab. */
const refusedByTheTabGuard: AbsenceDayAnswer = {
  ok: false,
  status: 409,
  body: {
    error: {
      code: 'ACTIVE_COMPANY_CHANGED',
      message: 'Aktivt företag har bytts i en annan flik.',
      message_en: 'The active company was switched in another tab.',
    },
  },
}

/** A post that answers each day from the list, in order, and records the days sent. */
function answering(answers: AbsenceDayAnswer[]) {
  const sent: string[] = []
  const post = vi.fn(async (date: string) => {
    sent.push(date)
    return answers[sent.length - 1] ?? registered
  })
  return { post, sent }
}

describe('registerAbsenceDays', () => {
  afterEach(() => {
    guardStore.verifyActiveCompany = null
  })

  it('registers every day and skips none when the route takes them all', async () => {
    const { post, sent } = answering([])

    expect(await registerAbsenceDays(DATES, post)).toEqual({ stopped: false, skipped: [] })
    expect(sent).toEqual(DATES)
  })

  describe('the active company switched in another tab mid-run', () => {
    it('stops at the first refused day: the days before stay registered, the rest are never sent', async () => {
      const verify = vi.fn()
      guardStore.verifyActiveCompany = verify
      const { post, sent } = answering([registered, registered, await refusedByTheDoor()])

      const run = await registerAbsenceDays(DATES, post)

      expect(run).toEqual({ stopped: true, cause: 'company_changed', at: 2, registered: 2, skipped: [] })
      expect(sent).toEqual(['2026-07-01', '2026-07-02', '2026-07-03'])
      // The tab guard is asked to check which company is active.
      expect(verify).toHaveBeenCalledTimes(1)
    })

    it('stops the same way at the refusal the tab guard gives before the request leaves the tab', async () => {
      const { post, sent } = answering([registered, refusedByTheTabGuard])

      expect(await registerAbsenceDays(DATES, post)).toEqual({
        stopped: true,
        cause: 'company_changed',
        at: 1,
        registered: 1,
        skipped: [],
      })
      expect(sent).toHaveLength(2)
    })

    it('counts as registered only the days that went in, and keeps the reasons of the days left out before the stop', async () => {
      const { post } = answering([overTheCap, readByRun, registered, await refusedByTheDoor()])

      expect(await registerAbsenceDays(DATES, post)).toEqual({
        stopped: true,
        cause: 'company_changed',
        at: 3,
        registered: 1,
        skipped: [
          { date: '2026-07-01', reason: 'hours_cap' },
          { date: '2026-07-02', reason: 'refused', message: (readByRun.body as { error: string }).error },
        ],
      })
    })
  })

  it('leaves out a day over the 24-hour cap and goes on with the rest', async () => {
    const { post, sent } = answering([registered, overTheCap])

    expect(await registerAbsenceDays(DATES, post)).toEqual({
      stopped: false,
      skipped: [{ date: '2026-07-02', reason: 'hours_cap' }],
    })
    expect(sent).toEqual(DATES)
  })

  it('keeps a register refusal apart from the 24-hour cap, in the words of the route', async () => {
    const { post, sent } = answering([registered, readByRun])

    const run = await registerAbsenceDays(DATES, post)

    expect(run).toEqual({
      stopped: false,
      skipped: [{ date: '2026-07-02', reason: 'refused', message: (readByRun.body as { error: string }).error }],
    })
    expect(sent).toEqual(DATES)
  })

  it('stops at any other refusal with its answer, as before', async () => {
    const failed: AbsenceDayAnswer = { ok: false, status: 500, body: { error: 'Något gick fel', code: 'INTERNAL_ERROR' } }
    const verify = vi.fn()
    guardStore.verifyActiveCompany = verify
    const { post, sent } = answering([registered, failed])

    expect(await registerAbsenceDays(DATES, post)).toEqual({
      stopped: true,
      cause: 'error',
      at: 1,
      registered: 1,
      skipped: [],
      answer: failed,
    })
    expect(sent).toHaveLength(2)
    expect(verify).not.toHaveBeenCalled()
  })
})

describe('refusalsByMessage', () => {
  it('says each refusal once, with the days it covers, and leaves the 24-hour cap to its own line', () => {
    const notDraft = 'Sena dagar knyts till nästa lönekörning medan den är ett utkast, och lönekörning 2026-08 (beräknad) är inte det. Återställ den till utkast först.'
    const readJuly2 = 'Dagarna 2026-07-02 ingår i lönekörning 2026-07 (beräknad), som redan har räknat dem. Återställ den till utkast och registrera dagarna där.'

    expect(
      refusalsByMessage([
        { date: '2026-07-01', reason: 'hours_cap' },
        { date: '2026-07-02', reason: 'refused', message: readJuly2 },
        { date: '2026-07-03', reason: 'refused', message: notDraft },
        { date: '2026-07-06', reason: 'refused', message: notDraft },
      ]),
    ).toEqual([
      { message: readJuly2, dates: ['2026-07-02'] },
      { message: notDraft, dates: ['2026-07-03', '2026-07-06'] },
    ])
  })
})
