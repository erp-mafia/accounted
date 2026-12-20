import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJsonResponse } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  readSitting: vi.fn(),
  recordIdentity: vi.fn(),
  answerPep: vi.fn(),
  view: vi.fn(),
  provider: vi.fn(),
  opened: vi.fn(),
  kivra: vi.fn(),
  bank: vi.fn(),
  after: vi.fn(),
  registers: vi.fn(),
}))

vi.mock('next/server', async (load) => ({ ...(await load<typeof import('next/server')>()), after: (...a: unknown[]) => mocks.after(...a) }))
vi.mock('@/lib/clients/connect-link/register-read', async (load) => ({
  ...(await load<typeof import('@/lib/clients/connect-link/register-read')>()),
  readRegistersForLink: (...a: unknown[]) => mocks.registers(...a),
}))

vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn(() => ({ marker: 'service' })) }))
vi.mock('@/lib/clients/connect-link/links', () => ({
  resolveClientLinkToken: (...a: unknown[]) => mocks.resolve(...a),
  markClientLinkOpened: (...a: unknown[]) => mocks.opened(...a),
}))
vi.mock('@/lib/clients/connect-link/sitting', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/clients/connect-link/sitting')>()
  return {
    ...actual,
    readSitting: (...a: unknown[]) => mocks.readSitting(...a),
    recordIdentity: (...a: unknown[]) => mocks.recordIdentity(...a),
    answerPep: (...a: unknown[]) => mocks.answerPep(...a),
  }
})
vi.mock('@/lib/clients/connect-link/view', () => ({
  buildClientLinkView: (...a: unknown[]) => mocks.view(...a),
  personName: (i: { given_name: string; surname: string }) => `${i.given_name} ${i.surname}`,
}))
vi.mock('@/lib/clients/connect-link/step-actions', () => ({
  startKivraStep: (...a: unknown[]) => mocks.kivra(...a),
  startBankStep: (...a: unknown[]) => mocks.bank(...a),
}))
vi.mock('@/lib/auth/bankid-identification', () => ({ resolveBankIdIdentification: () => mocks.provider() }))

import { POST as startPost } from '../identify/start/route'
import { POST as pollPost } from '../identify/poll/route'
import { POST as answerPost } from '../answer/route'
import { POST as kivraPost } from '../kivra/route'
import { POST as bankPost } from '../bank/route'
import { bankIdCookieName, sittingCookieName } from '@/lib/clients/connect-link/tokens'

const CLIENT_LINK_BANKID_COOKIE = bankIdCookieName('link-1')
const CLIENT_LINK_SITTING_COOKIE = sittingCookieName('link-1')
import { sealBankIdSession } from '@/lib/clients/connect-link/sitting'

const TOKEN = 'T'.repeat(43)
const LINK = { id: 'link-1', company_id: 'company-1', team_id: 'team-1', created_by: 'user-1', steps: ['kyc', 'bank', 'kivra'], opened_at: null }
const IDENTITY = { id: 'identity-1', link_id: 'link-1', company_id: 'company-1', given_name: 'Anna', surname: 'Andersson', signatory: true, roles_read: true, pep: null, pep_note: null, answered_at: null, identified_at: '2026-12-16T10:00:00Z' }
const params = { params: Promise.resolve({ token: TOKEN }) }

function req(body?: unknown, cookie?: string): Request {
  return new Request(`https://app.test/api/anslut/${TOKEN}/x`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}), 'x-forwarded-for': '203.0.113.9' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.BANKID_ENCRYPTION_KEY = 'b'.repeat(64)
  mocks.resolve.mockResolvedValue({ ok: true, link: LINK })
  mocks.readSitting.mockResolvedValue(IDENTITY)
  mocks.view.mockResolvedValue({ steps: [], finished: false })
})

describe('the link itself', () => {
  it('answers 404 for a link that no longer opens, whatever the reason', async () => {
    mocks.resolve.mockResolvedValue({ ok: false, reason: 'revoked' })
    const res = await answerPost(req({ pep: false }), params)
    expect(res.status).toBe(404)
  })

  it('answers 401 CLIENT_LINK_IDENTIFY_FIRST to a browser without the BankID sitting', async () => {
    mocks.readSitting.mockResolvedValue(null)
    const res = await answerPost(req({ pep: false }), params)
    expect(res.status).toBe(401)
    expect(((await parseJsonResponse<{ error: { code: string } }>(res)).body).error.code).toBe('CLIENT_LINK_IDENTIFY_FIRST')
    expect(mocks.answerPep).not.toHaveBeenCalled()
  })
})

describe('POST /api/anslut/:token/identify/start', () => {
  it('answers 503 when BankID is not wired here', async () => {
    mocks.provider.mockResolvedValue(null)
    const res = await startPost(req(), params)
    expect(res.status).toBe(503)
  })

  it('answers what the QR needs and keeps the session id in a sealed HttpOnly cookie only', async () => {
    const startBankIdIdentification = vi.fn().mockResolvedValue({
      ok: true,
      data: { sessionId: 'tic-secret-session', autoStartToken: 'auto', qrStartToken: 'qr', qrStartSecret: 'qs' },
    })
    mocks.provider.mockResolvedValue({ startBankIdIdentification })
    const res = await startPost(req(), params)
    expect(res.status).toBe(200)
    const text = await res.clone().text()
    expect(text).not.toContain('tic-secret-session')
    expect(JSON.parse(text).data).toEqual({ autoStartToken: 'auto', qrStartToken: 'qr', qrStartSecret: 'qs' })
    const cookie = res.headers.get('set-cookie') ?? ''
    expect(cookie).toContain(`${CLIENT_LINK_BANKID_COOKIE}=`)
    expect(cookie.toLowerCase()).toContain('httponly')
    expect(cookie).not.toContain('tic-secret-session')
    expect(startBankIdIdentification).toHaveBeenCalledWith(expect.objectContaining({ endUserIp: '203.0.113.9' }))
    expect(mocks.opened).toHaveBeenCalled()
  })
})

describe('the BankID start budget', () => {
  it('is kept per company too, so a new link to the same company brings no new budget', async () => {
    const startBankIdIdentification = vi.fn().mockResolvedValue({
      ok: true,
      data: { sessionId: 's', autoStartToken: 'a', qrStartToken: 'q', qrStartSecret: 'x' },
    })
    mocks.provider.mockResolvedValue({ startBankIdIdentification })
    const company = { ...LINK, company_id: 'company-budget' }
    const statuses: number[] = []
    // Three links, each under its own per-link budget of 6: the company's 12 runs out first.
    for (const tokenChar of ['A', 'B', 'C']) {
      const token = tokenChar.repeat(43)
      mocks.resolve.mockResolvedValue({ ok: true, link: { ...company, id: `link-${tokenChar}` } })
      for (let i = 0; i < 5; i++) {
        const res = await startPost(req(), { params: Promise.resolve({ token }) })
        statuses.push(res.status)
      }
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(12)
    expect(statuses.slice(12).every((s) => s === 429)).toBe(true)
  })
})

describe('POST /api/anslut/:token/identify/poll', () => {
  it('answers gone without the BankID cookie', async () => {
    const res = await pollPost(req(), params)
    expect(((await parseJsonResponse<{ data: { status: string } }>(res)).body).data.status).toBe('gone')
  })

  it('records the person on completion and sets the sitting cookie', async () => {
    const pollBankIdIdentification = vi.fn().mockResolvedValue({
      ok: true,
      data: { status: 'complete', identity: { personalNumber: '199001011234', givenName: 'Anna', surname: 'Andersson', companyRoles: [] } },
    })
    mocks.provider.mockResolvedValue({ pollBankIdIdentification })
    mocks.recordIdentity.mockResolvedValue({ identity: IDENTITY, sittingSecret: 'S'.repeat(43), sittingExpiresAt: '2026-12-16T14:00:00Z' })
    const sealed = sealBankIdSession('tic-session', 'link-1', Date.now() + 60_000)
    const res = await pollPost(req(undefined, `${CLIENT_LINK_BANKID_COOKIE}=${sealed}`), params)
    const body = (await parseJsonResponse<{ data: { status: string; person: { name: string } } }>(res)).body
    expect(body.data).toMatchObject({ status: 'complete', person: { name: 'Anna Andersson', signatory: true } })
    expect(JSON.stringify(body)).not.toContain('199001011234')
    expect(pollBankIdIdentification).toHaveBeenCalledWith('tic-session')
    expect(res.headers.get('set-cookie')).toContain(`${CLIENT_LINK_SITTING_COOKIE}=${'S'.repeat(43)}`)
  })
})

describe('POST /api/anslut/:token/answer', () => {
  it('answers 400 to a yes without which post', async () => {
    const res = await answerPost(req({ pep: true, note: '  ' }), params)
    expect(res.status).toBe(400)
    expect(mocks.answerPep).not.toHaveBeenCalled()
  })

  it('stores a no and answers the page', async () => {
    mocks.answerPep.mockResolvedValue({ ...IDENTITY, pep: false, answered_at: '2026-12-16T10:01:00Z' })
    const res = await answerPost(req({ pep: false, note: 'dropped' }), params)
    expect(res.status).toBe(200)
    expect(mocks.answerPep).toHaveBeenCalledWith(expect.anything(), 'identity-1', { pep: false, note: null })
  })

  it("has the registers read after a firmatecknare's first answer, and only then", async () => {
    mocks.answerPep.mockResolvedValue({ ...IDENTITY, pep: false, answered_at: '2026-12-16T10:01:00Z' })
    await answerPost(req({ pep: false }), params)
    expect(mocks.after).toHaveBeenCalledTimes(1)
    expect(mocks.registers).not.toHaveBeenCalled()
    await (mocks.after.mock.calls[0]![0] as () => Promise<void>)()
    expect(mocks.registers).toHaveBeenCalledWith({ marker: 'service' }, LINK, expect.anything())

    // The same answer again, and an answer from someone who does not sign for the company.
    mocks.readSitting.mockResolvedValue({ ...IDENTITY, pep: false, answered_at: '2026-12-16T10:01:00Z' })
    await answerPost(req({ pep: false }), params)
    mocks.readSitting.mockResolvedValue({ ...IDENTITY, signatory: false })
    mocks.answerPep.mockResolvedValue({ ...IDENTITY, signatory: false, pep: false, answered_at: '2026-12-16T10:02:00Z' })
    await answerPost(req({ pep: false }), params)
    expect(mocks.after).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/anslut/:token/kivra', () => {
  it('passes a refusal through as its structured error', async () => {
    mocks.kivra.mockResolvedValue({ ok: false, code: 'CLIENT_LINK_NOT_SIGNATORY' })
    const res = await kivraPost(req(), params)
    expect(res.status).toBe(403)
    expect(((await parseJsonResponse<{ error: { code: string } }>(res)).body).error.code).toBe('CLIENT_LINK_NOT_SIGNATORY')
  })
})

describe('POST /api/anslut/:token/bank', () => {
  it('starts the bank step with the bank chosen on the tiles', async () => {
    mocks.bank.mockResolvedValue({ ok: true, data: { url: 'https://app.test/koppla/K?chosen=1' } })
    const res = await bankPost(req({ bic: 'ESSESESS' }), params)
    expect(res.status).toBe(200)
    expect((await parseJsonResponse<{ data: { url: string } }>(res)).body.data.url).toBe('https://app.test/koppla/K?chosen=1')
    expect(mocks.bank).toHaveBeenCalledWith(expect.objectContaining({ link: LINK }), { bic: 'ESSESESS' })
  })

  it('starts it without a bank when nothing was chosen (Annan bank), body or not', async () => {
    mocks.bank.mockResolvedValue({ ok: true, data: { url: 'https://app.test/koppla/K' } })
    expect((await bankPost(req(), params)).status).toBe(200)
    expect(mocks.bank).toHaveBeenLastCalledWith(expect.anything(), { bic: null })
    expect((await bankPost(req({}), params)).status).toBe(200)
    expect(mocks.bank).toHaveBeenLastCalledWith(expect.anything(), { bic: null })
  })

  it('answers 400 to something that is not a BIC, and starts nothing', async () => {
    const res = await bankPost(req({ bic: 'ess' }), params)
    expect(res.status).toBe(400)
    expect(mocks.bank).not.toHaveBeenCalled()
  })

  it('answers 401 without the BankID sitting', async () => {
    mocks.readSitting.mockResolvedValue(null)
    const res = await bankPost(req({ bic: 'ESSESESS' }), params)
    expect(res.status).toBe(401)
    expect(mocks.bank).not.toHaveBeenCalled()
  })
})
