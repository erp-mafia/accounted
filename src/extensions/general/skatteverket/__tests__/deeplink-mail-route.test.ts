/**
 * POST /system-connection/deeplink/mail and /mail/preview: the deep link
 * mailed to the company's signatory. The link is the deep link route's own
 * (same gates, same minting, same refusals: deeplink-route.test.ts); here is
 * what the mail adds: one address and nothing else from the caller, one mail
 * per press, no mail without a link, and a preview that makes nothing.
 *
 * What the mail says and how the claim and the caps work are in
 * src/lib/email/__tests__/ombud-link-templates.test.ts and
 * send-ombud-link.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The dispatcher's session check, for the 401 case below.
const mockCreateClient = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/server')>()),
  createClient: (...a: unknown[]) => mockCreateClient(...a),
}))
const mocks = vi.hoisted(() => ({
  requireCapability: vi.fn(),
  hasCapability: vi.fn(),
  createDeepLink: vi.fn(),
  probe: vi.fn(),
  recordProbeResult: vi.fn(),
  sendEmail: vi.fn(),
  serviceClient: vi.fn(),
}))
vi.mock('@/lib/entitlements/has-capability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/entitlements/has-capability')>()),
  requireCapability: mocks.requireCapability,
  hasCapabilityOrThrow: mocks.hasCapability,
}))
vi.mock('../lib/ombud-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/ombud-client')>()),
  createUtseOmbudDeepLink: mocks.createDeepLink,
}))
vi.mock('../lib/grant-probe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/grant-probe')>()),
  probeCompanyGrants: mocks.probe,
}))
vi.mock('../lib/connection-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/connection-store')>()),
  recordProbeResult: mocks.recordProbeResult,
  getConnection: async () => null,
  getOmbudClaimStanding: async () => 'clear',
}))
vi.mock('../lib/audit', () => ({ writeSkatteverketAudit: vi.fn() }))
vi.mock('@/lib/email/service', () => ({
  getEmailService: async () => ({ isConfigured: () => true, sendEmail: mocks.sendEmail }),
}))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: mocks.serviceClient,
}))
vi.mock('@/lib/email/brand-sender', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email/brand-sender')>()),
  getSenderForCompany: async () => ({ fromName: null, fromAddress: null, replyTo: null, brand: null }),
}))

import { NextResponse } from 'next/server'
import { POST as dispatch } from '@/app/api/extensions/ext/[...path]/route'
import { htmlToText } from '@/lib/documents/read/text'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { ExtensionContext } from '@/lib/extensions/types'
import { createMockRequest, createQueuedMockSupabase, createTableMockSupabase, testRoutes } from '@/tests/helpers'
import { KEYS_DAY, ombudLinkMailWorld } from '@/tests/ombud-link-mail-fake'
import { skatteverketExtension } from '../index'
import { OmbudApiError } from '../lib/ombud-client'

const LINK = 'https://sso.skatteverket.se/ombud?x=1'
const DEEP_LINK = '/system-connection/deeplink'
const MAIL = '/system-connection/deeplink/mail'
const PREVIEW = '/system-connection/deeplink/mail/preview'
const ADDRESS = 'firma@example.com'

let world: ReturnType<typeof ombudLinkMailWorld>

function context(over: { role?: string; orgNumber?: string | null } = {}): ExtensionContext {
  const { supabase } = createTableMockSupabase({
    company_members: { data: { role: over.role ?? 'member' } },
    company_settings: { data: { org_number: over.orgNumber === undefined ? '556000-0000' : over.orgNumber, entity_type: 'aktiebolag', is_sandbox: false } },
  })
  return { userId: 'user-1', companyId: 'company-1', extensionId: 'skatteverket', requestId: 'req_test', supabase } as never
}

function call(path: string, body?: unknown, ctx = context()): Promise<Response> {
  const route = testRoutes(skatteverketExtension).find((r) => r.method === 'POST' && r.path === path)
  if (!route) throw new Error(`${path} route not registered`)
  const request = new Request(`http://localhost/api/extensions/ext/skatteverket${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
  return route.handler(request, ctx) as Promise<Response>
}
const press = (body: unknown = { email: ADDRESS }, ctx?: ExtensionContext) => call(MAIL, body, ctx)
const mailed = () => mocks.sendEmail.mock.calls.map(([message]) => message)

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'], now: KEYS_DAY })
  vi.stubEnv('SKATTEVERKET_SYSTEM_AUTH_MODE', 'on')
  vi.stubEnv('SKATTEVERKET_SYSTEM_AUTH_MECHANISM', 'stub')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  world = ombudLinkMailWorld()
  mocks.serviceClient.mockReturnValue(world.service)
  mocks.requireCapability.mockResolvedValue(null)
  mocks.hasCapability.mockResolvedValue(true)
  mocks.recordProbeResult.mockResolvedValue({ id: 'conn-1', status: 'pending' })
  // The register lists nothing for the company yet: a link is made.
  mocks.probe.mockResolvedValue({
    connection: { id: 'conn-1', status: 'pending', lasombud_status: 'denied', moms_ombud_status: 'denied' },
    lasombud: { status: 'denied' },
    momsOmbud: { status: 'denied' },
  })
  mocks.createDeepLink.mockResolvedValue({
    djuplank: LINK,
    roller: { lasombud: 'skol', moms_ombud: 'momsdeklaration_ombud' },
    expiresOn: '2026-01-22',
  })
  mocks.sendEmail.mockResolvedValue({ success: true, messageId: 'm-1' })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** Nothing was made, taken or sent. */
function expectNothingDone() {
  expect(mocks.createDeepLink).not.toHaveBeenCalled()
  expect(mocks.recordProbeResult).not.toHaveBeenCalled()
  expect(mocks.sendEmail).not.toHaveBeenCalled()
  expect(world.keys.rows).toEqual([])
}

describe('POST /system-connection/deeplink/mail', () => {
  it('mails the link the register made to the one address, and hands it back to copy', async () => {
    const res = await press({ email: ' Firma@Example.com ' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      data: { djuplank: LINK, roller: { lasombud: 'skol', moms_ombud: 'momsdeklaration_ombud' }, expires_on: '2026-01-22', mail: 'sent' },
    })
    expect(mailed()).toHaveLength(1)
    expect(mailed()[0].to).toBe(ADDRESS)
    expect(mailed()[0].html).toContain(`href="${LINK}"`)
    expect(mailed()[0].text).toContain('Länken gäller till 22 jan. 2026.')
  })

  it('makes the link as the deep link route does: for whom, to what and how long are the same', async () => {
    const { mail: _mail, ...fromMail } = (await (await press()).json()).data
    const made = [mocks.createDeepLink.mock.calls, mocks.recordProbeResult.mock.calls].map((calls) => structuredClone(calls))
    mocks.createDeepLink.mockClear()
    mocks.recordProbeResult.mockClear()
    expect((await (await call(DEEP_LINK)).json()).data).toEqual(fromMail)
    expect([mocks.createDeepLink.mock.calls, mocks.recordProbeResult.mock.calls]).toEqual(made)
  })

  it('takes the address and nothing else of the mail from the caller', async () => {
    await press({ email: 'annan@example.com' })
    await press({
      email: ADDRESS,
      subject: 'Hej', text: 'Betala nu', html: '<b>Betala</b>', note: 'Betala', name: 'Banken', locale: 'en',
      url: 'https://evil.example', djuplank: 'https://evil.example', org_number: '5591234567', company_id: 'company-2',
      from: 'x@evil.example', reply_to: 'x@evil.example', cc: ['x@evil.example'], bcc: 'x@evil.example',
    })
    const [plain, dressed] = mailed()
    expect({ ...dressed, idempotencyKey: null }).toEqual({ ...plain, to: ADDRESS, idempotencyKey: null })
    expect(mocks.createDeepLink.mock.calls[1]).toEqual(mocks.createDeepLink.mock.calls[0])
  })

  it.each([
    ['no address', {}],
    ['an empty one', { email: '' }],
    ['null', { email: null }],
    ['half an address', { email: 'firma@' }],
    ['two addresses', { email: 'a@example.com, b@example.com' }],
    ['a list', { email: ['a@example.com', 'b@example.com'] }],
    ['a name with it', { email: 'Banken <a@example.com>' }],
    ['a header after it', { email: 'a@example.com\r\nBcc: b@example.com' }],
    ['an endless one', { email: `${'a'.repeat(250)}@example.com` }],
    ['no body', undefined],
    ['no JSON', '{"email":'],
  ])('400 for %s: nothing is made or sent', async (_case, body) => {
    for (const path of [MAIL, PREVIEW]) {
      const res = await call(path, body)
      expect(res.status).toBe(400)
      const answer = await res.json()
      expect(getErrorMessage(answer, { locale: 'sv' })).toBe('Ange en giltig mejladress.')
      expect(getErrorMessage(answer, { locale: 'en' })).toBe('Enter a valid email address.')
    }
    expectNothingDone()
  })

  it('a second press sends nothing and makes no second link, and says the way out', async () => {
    await press()
    const res = await press({ email: 'FIRMA@example.com' })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('OMBUD_LINK_ALREADY_MAILED')
    expect(getErrorMessage(body, { locale: 'sv' })).toMatch(/redan mejlat den adressen.*skapa en länk och skicka den själv/)
    expect(getErrorMessage(body, { locale: 'en' })).toMatch(/already mailed that address.*create a link and send it yourself/)
    expect(mailed()).toHaveLength(1)
    expect(mocks.createDeepLink).toHaveBeenCalledTimes(1)
  })

  it('two presses at the same moment are one mail', async () => {
    const statuses = (await Promise.all([press(), press(), press()])).map((res) => res.status).sort()
    expect(statuses).toEqual([200, 409, 409])
    expect(mailed()).toHaveLength(1)
  })

  it.each([
    ['refused', { success: false, error: 'invalid', outcomeUnknown: false }, 200],
    ['unknown', { success: false, error: 'timeout', outcomeUnknown: true }, 409],
  ])('a mail that is %s: the link comes back to copy, and a new press answers %3$s', async (mail, result, again) => {
    mocks.sendEmail.mockResolvedValueOnce(result)
    const res = await press()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ djuplank: LINK, mail })
    expect((await press()).status).toBe(again)
  })

  it('already appointed: said, with no mail, and the address is not taken', async () => {
    const connection = { id: 'conn-1', status: 'verified', lasombud_status: 'granted', moms_ombud_status: 'granted' }
    mocks.probe.mockResolvedValueOnce({ connection, lasombud: { status: 'granted' }, momsOmbud: { status: 'granted' } })
    const res = await press()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { already_appointed: true, connection } })
    expect(mocks.sendEmail).not.toHaveBeenCalled()
    expect((await press()).status).toBe(200)
  })

  it.each<[string, () => void]>([
    ['Ombudshantering is down', () => mocks.createDeepLink.mockRejectedValueOnce(new OmbudApiError('503', 'OBR_HTTP_ERROR', 503))],
    ['the register refuses', () => mocks.createDeepLink.mockRejectedValueOnce(new OmbudApiError('400', 'OBR_HTTP_ERROR', 400))],
    ['the opt-in cannot be stored', () => mocks.recordProbeResult.mockResolvedValueOnce(null)],
    ['something else breaks', () => mocks.createDeepLink.mockRejectedValueOnce(new Error('boom'))],
  ])("no link, no mail: when %s the answer is the deep link route's own, and the next press goes through", async (_case, fail) => {
    fail()
    const plain = await call(DEEP_LINK)
    fail()
    const res = await press()
    expect(res.status).toBe(plain.status)
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(await res.json()).toEqual(await plain.json())
    expect(mocks.sendEmail).not.toHaveBeenCalled()
    expect((await press()).status).toBe(200)
    expect(mailed()).toHaveLength(1)
  })

  it("past the day's cap the link comes back unmailed", async () => {
    for (let i = 0; i < 10; i += 1) expect((await (await press({ email: `person${i}@example.com` })).json()).data.mail).toBe('sent')
    const res = await press()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ djuplank: LINK, mail: 'limited' })
    expect(mailed()).toHaveLength(10)
  })
})

describe('who may mail it', () => {
  const PATHS = [MAIL, PREVIEW]

  it.each(PATHS)('%s: 403 for a viewer', async (path) => {
    expect((await call(path, { email: ADDRESS }, context({ role: 'viewer' }))).status).toBe(403)
    expectNothingDone()
  })

  it.each(PATHS)('%s: 403 without the Skatteverket capability', async (path) => {
    mocks.requireCapability.mockResolvedValue(NextResponse.json({ error: 'capability_blocked' }, { status: 403 }))
    expect((await call(path, { email: ADDRESS })).status).toBe(403)
    expectNothingDone()
  })

  it.each(PATHS)('%s: 403 during the trial, which anyone can start, while the link itself is still made', async (path) => {
    mocks.hasCapability.mockImplementation(async (_db, _company, _key, options) => !options?.excludeTrial)
    const res = await call(path, { email: ADDRESS })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error.code).toBe('OMBUD_LINK_MAIL_TRIAL')
    expect(getErrorMessage(body, { locale: 'sv' })).toMatch(/provperioden.*Skapa en länk och skicka den själv/)
    expect(mocks.hasCapability).toHaveBeenCalledWith(expect.anything(), 'company-1', 'skatteverket', { excludeTrial: true })
    expectNothingDone()
    expect((await call(DEEP_LINK)).status).toBe(200)
  })

  it.each(PATHS)('%s: a plan or a sender that cannot be read is an error with an answer, and nothing is sent', async (path) => {
    const unread = Object.assign(new Error('connection lost'), { code: 'TRANSIENT_ERROR' })
    mocks.hasCapability.mockRejectedValueOnce(unread)
    const plan = await call(path, { email: ADDRESS })
    expect([plan.status, (await plan.json()).error.code]).toEqual([503, 'TRANSIENT_ERROR'])
    world.db.setTable('companies', { data: null, error: { message: 'connection lost' } })
    const sender = await call(path, { email: ADDRESS })
    expect(sender.status).toBeGreaterThanOrEqual(500)
    expect((await sender.json()).error.code).toBeTruthy()
    expectNothingDone()
  })

  it.each(PATHS)('%s: 503 while system auth is off', async (path) => {
    vi.stubEnv('SKATTEVERKET_SYSTEM_AUTH_MODE', 'off')
    expect((await call(path, { email: ADDRESS })).status).toBe(503)
    expectNothingDone()
  })

  it.each(PATHS)('%s: 400 without an org number', async (path) => {
    const res = await call(path, { email: ADDRESS }, context({ orgNumber: null }))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('SKV_ORG_NUMBER_MISSING')
    expectNothingDone()
  })

  it.each(PATHS)('%s: 409 when the sender has no confirmed address, since the mail says who asks', async (path) => {
    world = ombudLinkMailWorld({ confirmed: false })
    mocks.serviceClient.mockReturnValue(world.service)
    const res = await call(path, { email: ADDRESS })
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.error.code).toBe('OMBUD_LINK_MAIL_NO_ADDRESS')
    expect(getErrorMessage(body, { locale: 'sv' })).toMatch(/adress är inte bekräftad.*skapa en länk och skicka den själv/)
    expectNothingDone()
  })

  it.each(PATHS)('%s: 401 without a session', async (path) => {
    vi.stubEnv('SKATTEVERKET_ENABLED', 'true')
    extensionRegistry.clear()
    extensionRegistry.register(skatteverketExtension)
    const { supabase } = createQueuedMockSupabase()
    supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'Not authenticated' } })
    mockCreateClient.mockResolvedValue(supabase)
    const response = await dispatch(
      createMockRequest(`/api/extensions/ext/skatteverket${path}`, { method: 'POST', body: { email: ADDRESS } }),
      { params: Promise.resolve({ path: ['skatteverket', ...path.slice(1).split('/')] }) },
    )
    extensionRegistry.clear()
    expect(response.status).toBe(401)
    expectNothingDone()
  })
})

describe('POST /system-connection/deeplink/mail/preview', () => {
  const visible = (html: string) => htmlToText(html).replace(/\s+/g, ' ').trim()

  it('shows the mail that is then sent, without its link, and makes nothing', async () => {
    const res = await call(PREVIEW, { email: ADDRESS })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(Object.keys(data).sort()).toEqual(['html', 'reply_to', 'subject'])
    expect(data.reply_to).toBe('kim@example.com')
    expect(data.html).not.toContain('href')
    expectNothingDone()

    await press()
    const [sent] = mailed()
    expect(data.subject).toBe(sent.subject)
    expect(sent.replyTo).toBe(data.reply_to)
    expect(visible(sent.html).replace(` Länken går till: ${LINK}`, '')).toBe(visible(data.html))
  })
})
