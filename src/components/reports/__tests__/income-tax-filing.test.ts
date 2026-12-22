/**
 * The send step's calls and rules: what each answer of the server leaves on
 * the page, and that a confirmation holds the questions that were shown.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkStatus,
  failureFrom,
  needsBankId,
  filingView,
  readOverview,
  sendReturn,
  type Attempt,
  type Overview,
  type Sent,
  type Upload,
} from '../income-tax-filing'

const PERIOD = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'
const LINK = 'https://www.skatteverket.se/minasidor/underlag'

const attempt = (outcome: string, createdAt: string, overrides: Partial<Attempt> = {}): Attempt => ({
  outcome,
  unclear: outcome === 'unknown' || outcome === 'skv_failing',
  createdAt,
  signingUrl: outcome === 'saved' ? LINK : null,
  errors: outcome === 'refused' ? ['Fält 7011 saknas.'] : null,
  opensOn: null,
  state: 'waiting',
  ...overrides,
})
const NONE: Upload = { latest: null, latestSaved: null, latestUnclear: null, stale: null, refused: null }
const stored = (status: string | null, filed = status === 'Deklaration inlämnad'): Overview['stored'] => ({
  current: status === null ? null : { raTom: '2025-12-31', deklarationstyp: 'INK2', status, statusDatum: '2026-05-04' },
  checkedAt: '2026-05-05T06:00:00.000Z',
  filed: filed ? { statusDatum: '2026-05-04' } : null,
})

/** Answers the calls in turn, and keeps what was sent. */
function serverAnswers(...answers: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Array<{ url: string; body: unknown }> = []
  vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined })
    const answer = answers.shift()
    if (!answer) throw new Error(`no answer left for ${url}`)
    if (answer instanceof Error) throw answer
    return new Response('body' in answer ? JSON.stringify(answer.body) : '<html>', { status: answer.status })
  })
  return calls
}
const offline = () => new TypeError('Failed to fetch')

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('reading the year and the status', () => {
  it('answers the year, and null when there is nothing to show or no answer came', async () => {
    const year = { raTom: '2025-12-31', form: 'INK2', stored: null, upload: NONE }
    const calls = serverAnswers({ status: 200, body: { data: year } }, { status: 404, body: { code: 'INCOME_TAX_API_OFF' } }, { status: 504 }, offline())
    expect(await readOverview(PERIOD)).toEqual(year)
    expect(calls[0].url).toBe(`/api/extensions/ext/skatteverket/income-tax/overview?fiscal_period_id=${PERIOD}`)
    for (const _case of ['off', 'timeout', 'offline']) expect(await readOverview(PERIOD)).toBeNull()
  })

  it('says what went wrong with the check, and nothing when it went well', async () => {
    const noRole = { error: 'Ingen behörighet.', code: 'BEHORIGHET_SAKNAS' }
    serverAnswers({ status: 200, body: { data: { current: null } } }, { status: 403, body: noRole }, { status: 504 }, offline())
    expect(await checkStatus(PERIOD)).toBeNull()
    expect(await checkStatus(PERIOD)).toEqual(noRole)
    expect(await checkStatus(PERIOD)).toEqual({})
    expect(await checkStatus(PERIOD)).toEqual({})
  })
})

describe('sending the return', () => {
  const SAVED = { status: 200, body: { data: { outcome: 'saved', signingUrl: LINK, savedAt: '2026-05-04T10:00:00.000Z' } } }
  const asks = (filed: string | null, warnings: string[]) => ({
    status: 409,
    body: { error: 'x', code: 'INCOME_TAX_CONFIRMATION_NEEDED', confirm: { filed, warnings } },
  })
  const yes = vi.fn(async () => true)

  it('sends once when nothing is asked', async () => {
    const calls = serverAnswers(SAVED)
    expect(await sendReturn(PERIOD, yes)).toEqual({ kind: 'saved', signingUrl: LINK, savedAt: '2026-05-04T10:00:00.000Z' })
    expect(calls).toEqual([{ url: '/api/extensions/ext/skatteverket/income-tax/upload', body: { fiscal_period_id: PERIOD } }])
  })

  it('sends back the questions as they were shown, and asks again when they have changed', async () => {
    const first = asks(null, ['En varning.'])
    const second = asks('filed', ['En varning.', 'En ny.'])
    const calls = serverAnswers(first, second, SAVED)
    const shown: unknown[] = []
    const outcome = await sendReturn(PERIOD, async (questions) => {
      shown.push(questions)
      return true
    })
    expect(outcome.kind).toBe('saved')
    expect(shown).toEqual([first.body.confirm, second.body.confirm])
    expect(calls.map(({ body }) => body)).toEqual([
      { fiscal_period_id: PERIOD },
      { fiscal_period_id: PERIOD, confirmed: first.body.confirm },
      { fiscal_period_id: PERIOD, confirmed: second.body.confirm },
    ])
  })

  it('sends nothing more when the person says no', async () => {
    const calls = serverAnswers(asks('filed', []))
    expect(await sendReturn(PERIOD, async () => false)).toEqual({ kind: 'cancelled' })
    expect(calls).toHaveLength(1)
  })

  it('hands on a refusal as the server words it', async () => {
    const refused = { error: 'Inget är sparat.', code: 'INCOME_TAX_UNDERLAG_REFUSED', outcome: 'refused', errors: ['Fält 7011 saknas.'] }
    const notOpen = { error: 'Öppnar senare.', code: 'INCOME_TAX_PERIOD_NOT_OPEN' }
    serverAnswers({ status: 422, body: refused }, { status: 409, body: notOpen })
    expect(await sendReturn(PERIOD, yes)).toEqual({ kind: 'refused', refusal: refused })
    expect(await sendReturn(PERIOD, yes)).toEqual({ kind: 'refused', refusal: notOpen })
  })

  it.each([
    ['the connection broke', offline()],
    ['the server timed out', { status: 504 }],
    ['an empty conflict', { status: 409 }],
    ['an answer without its content', { status: 200, body: {} }],
  ])('never says it was not sent when no answer says so: %s', async (_case, answer) => {
    serverAnswers(answer)
    expect(await sendReturn(PERIOD, yes)).toEqual({ kind: 'lost' })
  })
})

describe('what stands on the page', () => {
  const view = (upload: Partial<Upload> = {}, sent: Sent | null = null, status = stored(null)) =>
    filingView({ stored: status, upload: { ...NONE, ...upload } }, sent)
  const T0800 = '2026-05-04T08:00:00.000Z'
  const T0900 = '2026-05-04T09:00:00.000Z'
  const refused = attempt('refused', T0800)
  const saved = attempt('saved', T0800)
  const lost = (before: Attempt | null): Sent => ({ outcome: { kind: 'lost' }, before })
  const justSaved = (before: Attempt | null): Sent => ({ outcome: { kind: 'saved', signingUrl: LINK, savedAt: T0900 }, before })

  it('has sending as the next step until an underlag waits or Skatteverket has a return', () => {
    expect(view()).toEqual({
      received: null,
      notFiled: false,
      filingMayNotShow: true,
      saved: null,
      stale: null,
      refused: null,
      unclear: null,
      notSaved: null,
      failed: null,
      sendIsNext: true,
    })
    expect(view({ latest: saved, latestSaved: saved, stale: false }).sendIsNext).toBe(false)
    expect(view({ latest: saved, latestSaved: saved, stale: true }).sendIsNext).toBe(true)
    // Today's figures are refused: sending would be refused too.
    expect(view({ latest: saved, latestSaved: saved, refused: ['Skäl.'] })).toMatchObject({ stale: null, refused: ['Skäl.'], sendIsNext: false })
    expect(view({}, null, stored('Deklaration inlämnad'))).toMatchObject({ received: 'filed', sendIsNext: false })
    expect(view({}, null, stored('Slutlig skatt fastställd'))).toMatchObject({ received: 'final_tax', sendIsNext: false })
    // Seen as filed before: still so when the status says something else.
    expect(view({}, null, stored('Deklaration utskickad', true))).toMatchObject({ received: 'filed', sendIsNext: false })
    expect(view({}, null, null).received).toBeNull()
  })

  it('says not filed only where Skatteverket says the form was sent out and no signed return has been seen', () => {
    expect(view({}, null, stored('Deklaration utskickad')).notFiled).toBe(true)
    // An underlag that waits is not filed either.
    expect(view({ latest: saved, latestSaved: saved, stale: false }, null, stored('Deklaration utskickad')).notFiled).toBe(true)
    expect(view({}, null, stored('Deklaration utskickad', true)).notFiled).toBe(false)
    for (const status of ['Deklaration inlämnad', 'Slutlig skatt fastställd', 'Ett nytt läge']) {
      expect(view({}, null, stored(status)).notFiled).toBe(false)
    }
    expect(view({}, null, null).notFiled).toBe(false)
  })

  // Skatteverket loads the status once a night and names no hour (TB 4.4).
  it('knows where the status may lack a return just signed, whenever it was read', () => {
    const waiting = { latest: saved, latestSaved: saved, stale: false }
    for (const checkedAt of ['2026-05-04T09:00:00.000Z', '2026-05-04T22:40:00.000Z', '2026-05-05T00:40:00.000Z']) {
      const mayNotShow = (upload: Partial<Upload>, status: string | null) => view(upload, null, { ...stored(status)!, checkedAt }).filingMayNotShow
      for (const status of ['Deklaration utskickad', null]) {
        expect(mayNotShow({}, status)).toBe(true)
        expect(mayNotShow(waiting, status)).toBe(true)
      }
      // A correction may just have been signed, beside the return that is in.
      expect(mayNotShow(waiting, 'Deklaration inlämnad')).toBe(true)
      expect(mayNotShow({}, 'Deklaration inlämnad')).toBe(false)
      expect(mayNotShow(waiting, 'Slutlig skatt fastställd')).toBe(false)
    }
    // No status has been read.
    expect(view(waiting, null, null).filingMayNotShow).toBe(false)
  })

  it('says that the newest attempt was not saved, or may not have been, until a return has come in after it', () => {
    const states = [attempt('x', T0900), attempt('x', T0900, { state: 'unknown' }), attempt('x', T0900, { state: 'filed' })]
    for (const { state } of states) {
      for (const outcome of ['refused', 'not_open', 'not_found', 'request_refused']) {
        const latest = attempt(outcome, T0900, { state })
        expect(view({ latest, latestSaved: saved })).toMatchObject({ notSaved: state === 'filed' ? null : latest, unclear: null })
      }
      for (const outcome of ['unknown', 'skv_failing']) {
        const latest = attempt(outcome, T0900, { state })
        expect(view({ latest, latestSaved: saved, latestUnclear: latest })).toMatchObject({
          unclear: state === 'filed' ? null : latest,
          notSaved: null,
        })
      }
    }
  })

  it('keeps an unclear attempt on the page when the one after it was refused: it may still wait', () => {
    const unclear = attempt('unknown', T0800)
    const latest = attempt('refused', T0900)
    expect(view({ latest, latestUnclear: unclear })).toMatchObject({ unclear, notSaved: latest })
    // The refusal as it was just answered says the one half.
    const sent: Sent = { outcome: { kind: 'refused', refusal: { error: 'Inget är sparat.' } }, before: unclear }
    expect(view({ latest, latestUnclear: unclear }, sent)).toMatchObject({ unclear, notSaved: null, failed: sent.outcome })
  })

  it('shows what was just saved although the server does not list it, and not the failed attempt before it', () => {
    expect(view({ latest: refused }, justSaved(refused))).toEqual({
      received: null,
      notFiled: false,
      filingMayNotShow: true,
      saved: { ...attempt('saved', T0900) },
      stale: false,
      refused: null,
      unclear: null,
      notSaved: null,
      failed: null,
      sendIsNext: false,
    })
    const unclear = attempt('unknown', T0800)
    expect(view({ latest: unclear, latestUnclear: unclear }, justSaved(unclear))).toMatchObject({
      saved: { createdAt: T0900 },
      unclear: null,
      notSaved: null,
    })
  })

  it("takes the server's word once it lists the attempt: the figures may have changed while it was sent", () => {
    const listed = attempt('saved', '2026-05-04T08:59:59.000Z')
    expect(view({ latest: listed, latestSaved: listed, stale: true }, justSaved(refused))).toMatchObject({
      saved: listed,
      stale: true,
      sendIsNext: true,
    })
  })

  it('says that no answer came, and never the refusal before it, until the server lists the attempt', () => {
    const unanswered = attempt('unknown', T0800)
    for (const before of [null, refused, saved, unanswered]) {
      const upload = { latest: before, latestSaved: before === saved ? saved : null, latestUnclear: before === unanswered ? before : null }
      expect(view(upload, lost(before))).toMatchObject({ failed: { kind: 'lost' }, notSaved: null, unclear: null })
    }
    const listed = attempt('unknown', T0900)
    expect(view({ latest: listed, latestUnclear: listed }, lost(refused))).toMatchObject({ failed: null, unclear: listed })
    const there = attempt('saved', T0900)
    expect(view({ latest: there, latestSaved: there }, lost(refused))).toMatchObject({ saved: there, failed: null, notSaved: null })
  })

  it('keeps the refusal as it was answered until the next send, with the underlag saved before it', () => {
    const refusal = { error: 'Inget är sparat.', errors: ['Fält 7011 saknas.'] }
    const sent: Sent = { outcome: { kind: 'refused', refusal }, before: saved }
    expect(view({ latest: attempt('refused', T0900), latestSaved: saved }, sent)).toMatchObject({
      saved,
      notSaved: null,
      failed: { kind: 'refused', refusal },
    })
  })
})

describe('what went wrong with a call', () => {
  const options = { locale: 'sv' as const, fallback: 'Underlaget kunde inte skickas.' }

  it("says the server's sentence, with Skatteverket's findings once, under it", () => {
    const answer = {
      error: 'Skatteverkets kontroll hittade fel, så underlaget sparades inte.',
      code: 'INCOME_TAX_UNDERLAG_REFUSED',
      errors: ['Fält 7011 saknas.', 'Summan stämmer inte.'],
    }
    expect(failureFrom(answer, options)).toEqual({ message: answer.error, connect: false, errors: answer.errors })
  })

  it('points to the connection when connecting again is the way out, and falls back when nothing is said', () => {
    expect(failureFrom({ code: 'SESSION_EXPIRED' }, options).connect).toBe(true)
    expect(failureFrom({ error: 'Anslut igen.', code: 'ACCESS_DENIED', connect: true }, options)).toMatchObject({ message: 'Anslut igen.', connect: true })
    expect(failureFrom({ code: 'ACCESS_DENIED' }, options).connect).toBe(false)
    expect(failureFrom({ code: 'BEHORIGHET_SAKNAS' }, options).connect).toBe(false)
    expect(failureFrom({}, options)).toEqual({ message: options.fallback, connect: false, errors: [] })
  })

  it('asks for BankID only where logging in again helps', () => {
    for (const code of ['NOT_CONNECTED', 'SESSION_EXPIRED', 'REFRESH_EXHAUSTED', 'TOKEN_REVOKED', 'TOKEN_CORRUPTED', 'MISSING_SCOPE']) {
      expect(needsBankId({ code })).toBe(true)
    }
    expect(needsBankId({ code: 'SCOPE_NOT_GRANTED', connect: true })).toBe(true)
    expect(needsBankId({ code: 'ACCESS_DENIED' })).toBe(false)
    expect(needsBankId({ error: 'Skatteverket svarar inte.' })).toBe(false)
  })
})
