/**
 * POST /income-tax/upload: the year's INK2 into the company's eget utrymme at
 * Skatteverket, and the overview's upload part. Hidden (404) until
 * SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL is set. The dispatcher answers
 * an unauthenticated caller 401 before any handler runs (ext/[...path] route
 * tests); the handler's own 401 is a caller without a usable Skatteverket
 * connection, thrown by the transport. Skatteverket and track H1's builders
 * are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { testRoutes } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: vi.fn(async () => null),
}))

const sandboxMock = vi.fn()
vi.mock('@/lib/sandbox/guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sandbox/guard')>()),
  isSandboxCompany: (...args: unknown[]) => sandboxMock(...args),
}))

const buildMock = vi.fn()
const uploadMock = vi.fn()
vi.mock('../lib/income-tax-upload', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-upload')>()),
  buildIncomeTaxUnderlag: (...args: unknown[]) => buildMock(...args),
  uploadIncomeTaxReturn: (...args: unknown[]) => uploadMock(...args),
}))

const latestMock = vi.fn()
vi.mock('../lib/income-tax-submissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-submissions')>()),
  latestIncomeTaxSubmissions: (...args: unknown[]) => latestMock(...args),
}))

const statusesMock = vi.fn()
vi.mock('../lib/income-tax-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/income-tax-client')>()),
  getIncomeTaxStatuses: (...args: unknown[]) => statusesMock(...args),
}))

const redovisare = vi.fn()
vi.mock('../lib/declaration-prep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/declaration-prep')>()),
  resolveRedovisare: (...args: unknown[]) => redovisare(...args),
}))

const entityType = vi.fn()
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: (...args: unknown[]) => entityType(...args),
}))

import { skatteverketExtension } from '../index'
import { SkatteverketAuthError } from '../lib/api-client'
import { INCOME_TAX_SCOPE_MISSING_SV } from '../lib/income-tax-client'
import { xbrlSha256 } from '../lib/income-tax-upload'
import { IncomeTaxXbrlRefusedError } from '@/lib/reports/income-tax-xbrl'

const FISCAL_PERIOD_ID = '0d1f6a52-3c55-4a8e-9a43-2f8f4f3c1b01'
const BASE = 'https://api.test.skatteverket.se/foretag/inkomstdeklaration/v1'
const DEEP_LINK = 'https://www7.skatteverket.se/portal/foretag-inkomstdeklaration-granska-och-skicka-in'
const XBRL = '<xbrli:xbrl/>'
/** An underlag with nothing to stop on or ask about. */
const UNDERLAG = {
  xbrl: XBRL,
  companyName: 'Testbolaget AB',
  check: { warnings: [] as string[], resultNotInEquity: 0, isClosed: true },
}

let role: string
let profile: { full_name: string | null; email: string | null } | null
let fiscalPeriod: { data: unknown; error: unknown }
const settingsGet = vi.fn()

function makeCtx(): ExtensionContext {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq']) chain[m] = vi.fn(() => chain)
    chain.maybeSingle = vi.fn(async () => {
      if (table === 'company_members') return { data: { role }, error: null }
      if (table === 'profiles') return { data: profile, error: null }
      if (table === 'fiscal_periods') return fiscalPeriod
      return { data: null, error: null }
    })
    return chain
  })
  return {
    userId: 'user-1',
    companyId: 'company-1',
    supabase: { from },
    settings: { get: settingsGet, set: vi.fn(), clear: vi.fn() },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as ExtensionContext
}

function route(method: 'GET' | 'POST', path: string) {
  const found = testRoutes(skatteverketExtension).find((r) => r.method === method && r.path === path)
  if (!found) throw new Error(`${method} ${path} not registered`)
  return found
}

const upload = (body: unknown) =>
  route('POST', '/income-tax/upload').handler(
    new Request('http://localhost/api/extensions/ext/skatteverket/income-tax/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    makeCtx(),
  )

const NO_ATTEMPTS = { latest: null, latestSaved: null, latestUnclear: null }
const FILED = 'Deklaration inlämnad'
const DECIDED = 'Slutlig skatt fastställd'
const statusRow = (status: string) => ({ raTom: '2025-12-31', deklarationstyp: 'INK2', status, statusDatum: '2026-05-04' })
/** The status as it is kept, read by nobody before. */
const keptStatus = (status: string, checkedAt = '2026-05-05T08:00:00.000Z') =>
  JSON.stringify({
    raTom: '2025-12-31',
    form: 'INK2',
    current: statusRow(status),
    checkedAt,
    filed: status === FILED ? { statusDatum: '2026-05-04', checkedAt } : null,
    filedBefore: null,
    environment: 'test',
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
  vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', BASE)
  vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-1')
  role = 'owner'
  profile = { full_name: 'Test Testsson', email: 'test@example.se' }
  fiscalPeriod = { data: { period_end: '2025-12-31' }, error: null }
  settingsGet.mockResolvedValue(null)
  sandboxMock.mockResolvedValue(false)
  entityType.mockResolvedValue('aktiebolag')
  redovisare.mockResolvedValue('165560000000')
  buildMock.mockResolvedValue(UNDERLAG)
  statusesMock.mockResolvedValue({ ok: true, statuses: [statusRow('Deklaration utskickad')] })
  uploadMock.mockResolvedValue({ kind: 'saved', mottaget: 'e525c595', signingUrl: DEEP_LINK })
  latestMock.mockResolvedValue(NO_ATTEMPTS)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /income-tax/upload', () => {
  it('builds the INK2, sends it on the caller with the company as filframställare, and answers the deep link', async () => {
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({
      data: { outcome: 'saved', signingUrl: DEEP_LINK, mottaget: 'e525c595', savedAt: expect.any(String) },
    })
    const year = { raTom: '2025-12-31', form: 'INK2', idPers: '165560000000', fiscalPeriodId: FISCAL_PERIOD_ID }
    expect(buildMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), year)
    expect(uploadMock).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
      year,
      UNDERLAG,
      { namn: 'Testbolaget AB', kontaktperson: 'Test Testsson', epost: 'test@example.se' },
    )
  })

  it('404 while the API is off, before anything is read', async () => {
    vi.stubEnv('SKATTEVERKET_INKOMSTDEKLARATION_API_BASE_URL', '')
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('404 for a company that is not switched on, before anything is read', async () => {
    vi.stubEnv('INCOME_TAX_FILING_COMPANY_IDS', 'company-2')
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toMatchObject({ code: 'INCOME_TAX_API_OFF' })
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('400 without a fiscal_period_id', async () => {
    const res = await upload({})
    expect(res.status).toBe(400)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it("404 for a räkenskapsår the company does not have", async () => {
    fiscalPeriod = { data: null, error: null }
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(404)
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it('403 for a viewer, and for a sandbox company, before anything is built', async () => {
    role = 'viewer'
    expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID })).status).toBe(403)
    role = 'owner'
    sandboxMock.mockResolvedValue(true)
    expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID })).status).toBe(403)
    expect(buildMock).not.toHaveBeenCalled()
  })

  it('401 when the caller has no usable connection (the transport refuses)', async () => {
    uploadMock.mockRejectedValue(new SkatteverketAuthError('Inte ansluten till Skatteverket.', 'NOT_CONNECTED'))
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(401)
    await expect(res.json()).resolves.toMatchObject({ code: 'NOT_CONNECTED' })
  })

  describe('before any question, when the status read shows that the upload would be refused too', () => {
    beforeEach(() => {
      buildMock.mockResolvedValue({ ...UNDERLAG, check: { ...UNDERLAG.check, warnings: ['Konto 1110 visar byggnader eller mark.'] } })
    })

    it('401 when BankID is needed again', async () => {
      statusesMock.mockRejectedValue(new SkatteverketAuthError('Anslut igen med BankID.', 'SESSION_EXPIRED'))
      const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(res.status).toBe(401)
      await expect(res.json()).resolves.toMatchObject({ code: 'SESSION_EXPIRED' })
      expect(uploadMock).not.toHaveBeenCalled()
    })

    it("403 for a connection without the API's scope, with the way to connect again", async () => {
      statusesMock.mockRejectedValue(new SkatteverketAuthError(INCOME_TAX_SCOPE_MISSING_SV, 'ACCESS_DENIED', 'SCOPE_NOT_GRANTED'))
      const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(res.status).toBe(403)
      await expect(res.json()).resolves.toEqual({ error: INCOME_TAX_SCOPE_MISSING_SV, code: 'ACCESS_DENIED', connect: true })

      // Switched off, or Accounted refused: connecting again changes nothing.
      statusesMock.mockRejectedValue(new SkatteverketAuthError('Avstängt.', 'ACCESS_DENIED'))
      await expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID })).json()).resolves.toEqual({
        error: 'Avstängt.',
        code: 'ACCESS_DENIED',
      })
      expect(uploadMock).not.toHaveBeenCalled()
    })
  })

  it("sends an ideell förening's INK3 the same way", async () => {
    entityType.mockResolvedValue('ideell_forening')

    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })

    expect(res.status).toBe(200)
    const year = { raTom: '2025-12-31', form: 'INK3', idPers: '165560000000', fiscalPeriodId: FISCAL_PERIOD_ID }
    expect(buildMock).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1' }), year)
    expect(uploadMock).toHaveBeenCalledWith(expect.anything(), year, expect.anything(), expect.anything())
  })

  it('422 for a caller without a name', async () => {
    profile = { full_name: null, email: 'test@example.se' }
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'INCOME_TAX_CONTACT_MISSING' })
    expect(uploadMock).not.toHaveBeenCalled()
  })

  it("422 with the reasons when the figures cannot be filed (track H1's refusal)", async () => {
    buildMock.mockRejectedValue(new IncomeTaxXbrlRefusedError(['Fält 7104 och 7114 kan inte båda vara ifyllda.']))
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({
      code: 'TAX_DECL_XBRL_REFUSED',
      reasons: ['Fält 7104 och 7114 kan inte båda vara ifyllda.'],
    })
    expect(uploadMock).not.toHaveBeenCalled()
  })

  describe('asks before it sends', () => {
    it('for a return Skatteverket already has, and sends it once the person confirms', async () => {
      settingsGet.mockResolvedValue(keptStatus(FILED, new Date().toISOString()))
      const asked = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(asked.status).toBe(409)
      const question = await asked.json()
      expect(question).toMatchObject({ code: 'INCOME_TAX_CONFIRMATION_NEEDED', confirm: { filed: 'filed', warnings: [] } })
      expect(question.error).toContain('redan tagit emot en underskriven deklaration')
      expect(uploadMock).not.toHaveBeenCalled()

      const sent = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: question.confirm })
      expect(sent.status).toBe(200)
      expect(uploadMock).toHaveBeenCalledTimes(1)
    })

    it('reads the status first, so a return filed another way is asked about though nobody has fetched it', async () => {
      statusesMock.mockResolvedValue({ ok: true, statuses: [statusRow('Deklaration inlämnad')] })
      const asked = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(asked.status).toBe(409)
      await expect(asked.json()).resolves.toMatchObject({ confirm: { filed: 'filed' } })
      expect(statusesMock).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'user', userId: 'user-1', companyId: 'company-1' }),
        '165560000000',
        expect.anything(),
        expect.anything(),
      )
      expect(uploadMock).not.toHaveBeenCalled()
    })

    it('says a return after the slutskattebesked is an omprövning, and a confirmation of less does not cover it', async () => {
      settingsGet.mockResolvedValue(keptStatus(DECIDED, new Date().toISOString()))
      const asked = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: { filed: 'filed', warnings: [] } })
      expect(asked.status).toBe(409)
      await expect(asked.json()).resolves.toMatchObject({
        error: expect.stringContaining('omprövning'),
        confirm: { filed: 'final_tax' },
      })
      expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: { filed: 'final_tax', warnings: [] } })).status).toBe(200)
    })

    it("for every warning of the declaration, and again for one that was not shown", async () => {
      const building = 'Konto 1110 visar byggnader eller mark.'
      const open = 'Räkenskapsåret är inte stängt.'
      buildMock.mockResolvedValue({ ...UNDERLAG, check: { ...UNDERLAG.check, warnings: [building] } })
      const asked = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(asked.status).toBe(409)
      const question = await asked.json()
      expect(question.confirm).toEqual({ filed: null, warnings: [building] })
      expect(question.error).toContain(building)

      // The books moved on between the question and the answer.
      buildMock.mockResolvedValue({ ...UNDERLAG, check: { ...UNDERLAG.check, warnings: [building, open] } })
      const again = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: question.confirm })
      expect(again.status).toBe(409)
      expect((await again.json()).confirm.warnings).toEqual([building, open])
      expect(uploadMock).not.toHaveBeenCalled()

      expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: { filed: null, warnings: [building, open] } })).status).toBe(200)
    })

    it('when the status cannot be read, saying so, and again once it can and the year is filed', async () => {
      statusesMock.mockRejectedValue(new SkatteverketAuthError('Ingen behörighet.', 'BEHORIGHET_SAKNAS'))
      const asked = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
      expect(asked.status).toBe(409)
      const question = await asked.json()
      expect(question.confirm).toEqual({ filed: 'unread', warnings: [] })
      expect(question.error).toContain('oklart om en deklaration redan är inlämnad')
      expect(uploadMock).not.toHaveBeenCalled()

      statusesMock.mockResolvedValueOnce({ ok: true, statuses: [statusRow('Deklaration inlämnad')] })
      const again = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: question.confirm })
      expect(again.status).toBe(409)
      expect((await again.json()).confirm).toEqual({ filed: 'filed', warnings: [] })
      expect(uploadMock).not.toHaveBeenCalled()

      // Still not readable: the person has answered, and the return is sent.
      expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: question.confirm })).status).toBe(200)
      expect(uploadMock).toHaveBeenCalledTimes(1)
    })

    it('400 for a confirmation that is not one', async () => {
      expect((await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: true })).status).toBe(400)
      expect(buildMock).not.toHaveBeenCalled()
    })
  })

  describe('422, whatever is confirmed,', () => {
    const ALL = { filed: 'filed', warnings: [] }

    it('for a räkenskapsår that has not ended, before anything is built or asked', async () => {
      fiscalPeriod = { data: { period_end: '2999-12-31' }, error: null }
      const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: ALL })
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toMatchObject({
        code: 'INCOME_TAX_NOT_READY',
        error: expect.stringContaining('2999-12-31'),
      })
      expect(buildMock).not.toHaveBeenCalled()
      expect(statusesMock).not.toHaveBeenCalled()
    })

    it('for a result not carried into eget kapital', async () => {
      buildMock.mockResolvedValue({ ...UNDERLAG, check: { ...UNDERLAG.check, resultNotInEquity: 18_000 } })
      const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID, confirmed: ALL })
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toMatchObject({
        code: 'INCOME_TAX_NOT_READY',
        error: expect.stringContaining('inte rätt fört till eget kapital'),
      })
      expect(statusesMock).not.toHaveBeenCalled()
      expect(uploadMock).not.toHaveBeenCalled()
    })
  })

  it.each([
    [{ kind: 'refused', httpStatus: 400, messageSv: 'inte sparat', errors: ['Identifier är inte deklarant'] }, 422, 'INCOME_TAX_UNDERLAG_REFUSED'],
    [{ kind: 'not_found', httpStatus: 404, messageSv: 'inget räkenskapsår' }, 422, 'INCOME_TAX_YEAR_UNKNOWN_AT_SKATTEVERKET'],
    [{ kind: 'not_open', httpStatus: 503, messageSv: 'inte öppnat', opensOn: '2027-01-07' }, 409, 'INCOME_TAX_PERIOD_NOT_OPEN'],
    [{ kind: 'request_refused', httpStatus: 415, messageSv: 'vårt fel' }, 502, 'SKATTEVERKET_API_ERROR'],
    [{ kind: 'skv_failing', httpStatus: 500, messageSv: 'oklart' }, 502, 'SKATTEVERKET_API_ERROR'],
    [{ kind: 'unknown', messageSv: 'inget svar' }, 503, 'SKATTEVERKET_UNAVAILABLE'],
  ])("answers Skatteverket's %o with its own sentence", async (result, status, code) => {
    uploadMock.mockResolvedValue(result)
    const res = await upload({ fiscal_period_id: FISCAL_PERIOD_ID })
    expect(res.status).toBe(status)
    await expect(res.json()).resolves.toMatchObject({ error: result.messageSv, code, outcome: result.kind })
  })
})

describe('GET /income-tax/overview: the upload part', () => {
  const overview = () =>
    route('GET', '/income-tax/overview').handler(
      new Request(`http://localhost/api/extensions/ext/skatteverket/income-tax/overview?fiscal_period_id=${FISCAL_PERIOD_ID}`),
      makeCtx(),
    )
  const attempt = (outcome: string, sha: string, createdAt: string, earlierAt: string | null = null) => ({
    submission: {
      id: createdAt,
      form: 'INK2',
      ra_tom: '2025-12-31',
      outcome,
      mottaget: null,
      signing_url: outcome === 'saved' ? DEEP_LINK : null,
      skv_errors: outcome === 'refused' ? ['fel'] : null,
      opens_on: null,
      xbrl_sha256: sha,
      document_id: null,
      user_id: 'user-1',
      created_at: createdAt,
    },
    earlierAt,
  })
  const shown = async () => (await (await overview()).json()).data.upload
  const TODAY = xbrlSha256(XBRL)
  const CHANGED = 'a'.repeat(64)

  it('shows the saved underlag with its link, and that the figures have not changed', async () => {
    const saved = attempt('saved', TODAY, '2026-05-01T10:00:00.000Z')
    latestMock.mockResolvedValue({ latest: saved, latestSaved: saved, latestUnclear: null })

    const { latest, latestSaved, stale } = await shown()

    expect(latestSaved).toEqual({
      outcome: 'saved',
      unclear: false,
      signingUrl: DEEP_LINK,
      createdAt: '2026-05-01T10:00:00.000Z',
      errors: null,
      opensOn: null,
      state: 'waiting',
    })
    expect(latest).toEqual(latestSaved)
    expect(stale).toBe(false)
    expect(latestMock).toHaveBeenCalledWith(
      expect.anything(),
      'company-1',
      expect.objectContaining({ fiscalPeriodId: FISCAL_PERIOD_ID, raTom: '2025-12-31' }),
    )
  })

  it('says whether the saved underlag still waits for its signature', async () => {
    const stateOf = async (createdAt: string, status: string) => {
      latestMock.mockResolvedValue({ ...NO_ATTEMPTS, latestSaved: attempt('saved', TODAY, createdAt) })
      settingsGet.mockResolvedValue(keptStatus(status))
      return (await shown()).latestSaved.state
    }
    expect(await stateOf('2026-05-01T10:00:00.000Z', FILED)).toBe('filed')
    expect(await stateOf('2026-05-01T10:00:00.000Z', DECIDED)).toBe('unknown')
    // Saved after the return Skatteverket lists: a correction, not yet signed.
    expect(await stateOf('2026-05-05T07:00:00.000Z', FILED)).toBe('waiting')
  })

  it('says of an attempt without an answer that it is unclear, and whether a return has come in since', async () => {
    for (const outcome of ['unknown', 'skv_failing']) {
      latestMock.mockResolvedValue({ ...NO_ATTEMPTS, latestUnclear: attempt(outcome, CHANGED, '2026-05-01T10:00:00.000Z') })
      settingsGet.mockResolvedValue(null)
      expect((await shown()).latestUnclear).toMatchObject({ outcome, unclear: true, state: 'waiting' })
      settingsGet.mockResolvedValue(keptStatus(FILED))
      expect((await shown()).latestUnclear).toMatchObject({ outcome, unclear: true, state: 'filed' })
    }
  })

  it('cannot tell which one was signed when an attempt without an answer follows a saved one the same day', async () => {
    // The saved one at 08:00 may have been signed before the attempt at 12:00 in Sweden.
    const unclear = attempt('unknown', TODAY, '2026-05-04T10:00:00.000Z', '2026-05-04T06:00:00.000Z')
    latestMock.mockResolvedValue({
      latest: unclear,
      latestSaved: attempt('saved', CHANGED, '2026-05-04T06:00:00.000Z'),
      latestUnclear: unclear,
    })
    settingsGet.mockResolvedValue(keptStatus(FILED))

    const { latestSaved, latestUnclear } = await shown()

    expect(latestUnclear).toMatchObject({ outcome: 'unknown', state: 'unknown' })
    expect(latestSaved).toMatchObject({ outcome: 'saved', state: 'filed' })
  })

  it('says when the figures have changed since, and keeps a later refused attempt apart', async () => {
    latestMock.mockResolvedValue({
      ...NO_ATTEMPTS,
      latest: attempt('refused', 'b'.repeat(64), '2026-05-02T10:00:00.000Z', '2026-05-01T10:00:00.000Z'),
      latestSaved: attempt('saved', CHANGED, '2026-05-01T10:00:00.000Z'),
    })

    const { latest, stale } = await shown()

    expect(stale).toBe(true)
    expect(latest).toMatchObject({ outcome: 'refused', unclear: false, errors: ['fel'], state: 'waiting' })
  })

  it("says why today's figures are refused without calling them changed, and nothing when they cannot be read", async () => {
    expect(await shown()).toEqual({ ...NO_ATTEMPTS, stale: null, refused: null })
    expect(buildMock).not.toHaveBeenCalled()

    // The same figures as the saved underlag, refused by a rule added since.
    latestMock.mockResolvedValue({ ...NO_ATTEMPTS, latestSaved: attempt('saved', TODAY, '2026-05-01T10:00:00.000Z') })
    buildMock.mockRejectedValueOnce(new IncomeTaxXbrlRefusedError(['INK3R stämmer inte mot bokföringen.']))
    expect(await shown()).toMatchObject({ stale: null, refused: ['INK3R stämmer inte mot bokföringen.'] })
    buildMock.mockRejectedValueOnce(new Error('a SIE import is running'))
    expect(await shown()).toMatchObject({ stale: null, refused: null })
  })
})
