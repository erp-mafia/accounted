import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextResponse } from 'next/server'

vi.mock('@/lib/extensions/registry', () => ({
  extensionRegistry: { get: vi.fn() },
}))
vi.mock('@/lib/auth/api-keys', () => ({
  createServiceClientNoCookies: vi.fn().mockReturnValue({}),
}))
vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: vi.fn().mockReturnValue(null),
}))
vi.mock('@/extensions/general/mail/lib/mail-reader', () => ({
  runMailReader: vi.fn(),
}))
vi.mock('@/extensions/general/mail/lib/connect-mail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/mail/lib/connect-mail')>()),
  isMailConnectConfigured: vi.fn().mockReturnValue(true),
}))
vi.mock('@/extensions/general/mail/lib/google-oauth', () => ({
  isGoogleMailConfigured: vi.fn().mockReturnValue(true),
}))
vi.mock('@/extensions/general/mail/lib/mail-push', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/mail/lib/mail-push')>()),
  renewWatches: vi.fn(),
}))

import { GET } from '../route'
import { extensionRegistry } from '@/lib/extensions/registry'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { verifyCronSecret } from '@/lib/auth/cron'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { runMailReader } from '@/extensions/general/mail/lib/mail-reader'
import { isMailConnectConfigured } from '@/extensions/general/mail/lib/connect-mail'
import { PUSH_FALLBACK, renewWatches } from '@/extensions/general/mail/lib/mail-push'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const fileReceivedMail = vi.fn()
const receivedMailFromEml = vi.fn()

function makeRequest() {
  return new Request('http://localhost/api/extensions/mail/reader/cron', {
    headers: { authorization: 'Bearer synthetic-cron-secret' },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
  vi.mocked(verifyCronSecret).mockReturnValue(null)
  vi.mocked(isMailConnectConfigured).mockReturnValue(true)
  vi.mocked(extensionRegistry.get).mockImplementation(async (id: string) =>
    id === 'invoice-inbox'
      ? ({ id, services: { fileReceivedMail, receivedMailFromEml } } as never)
      : ({ id } as never),
  )
  vi.mocked(runMailReader).mockResolvedValue({
    companies: 1,
    mailboxes: 1,
    held: 0,
    waiting: 0,
    watched: 0,
    listed: 3,
    chosen: 1,
    alreadyHandled: 0,
    filed: 1,
    notFiled: 0,
    givenUp: 0,
    acknowledged: 3,
    paused: 0,
    errors: 0,
    stopped: null,
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
})

describe('GET /api/extensions/mail/reader/cron', () => {
  it('returns 401 when the cron secret is rejected', async () => {
    vi.mocked(verifyCronSecret).mockReturnValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
    const response = await GET(makeRequest())
    expect(response.status).toBe(401)
    expect(runMailReader).not.toHaveBeenCalled()
  })

  it('answers 200 skipped when the mail extension is not in the registry', async () => {
    vi.mocked(extensionRegistry.get).mockResolvedValue(undefined)
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    const response = await GET(makeRequest())
    expect(response.status).toBe(200)
    expect(runMailReader).not.toHaveBeenCalled()
  })

  it('with the switch off reads nothing: no client, no Inkorg lookup, no run', async () => {
    const response = await GET(makeRequest())
    expect(response.status).toBe(200)
    expect((await response.json()).data).toEqual({ skipped: 'no_company' })
    expect(createServiceClientNoCookies).not.toHaveBeenCalled()
    expect(extensionRegistry.get).not.toHaveBeenCalledWith('invoice-inbox')
    expect(runMailReader).not.toHaveBeenCalled()
  })

  it('takes `*` as every company: the run walks the consented mailboxes, not a list of ids', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '*')
    const response = await GET(makeRequest())
    expect(response.status).toBe(200)
    expect((await response.json()).data).toMatchObject({ filed: 1, stopped: null })
    const [run] = vi.mocked(runMailReader).mock.calls[0]
    expect(run.companyIds).toBe('all')
    expect(renewWatches).not.toHaveBeenCalled()
  })

  it('with `*` and push on, makes the watches of every company too', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '*')
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(renewWatches).mockResolvedValue({ watched: 0, failed: 0, notSetUp: 0, stopped: null })
    await GET(makeRequest())
    const [, renewal] = vi.mocked(renewWatches).mock.calls[0]
    expect(renewal.companyIds).toBe('all')
    expect(vi.mocked(runMailReader).mock.calls[0][0].companyIds).toBe('all')
  })

  it('reads nothing without a connector key', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    vi.mocked(isMailConnectConfigured).mockReturnValue(false)
    const response = await GET(makeRequest())
    expect((await response.json()).data).toEqual({ skipped: 'no_connector' })
    expect(runMailReader).not.toHaveBeenCalled()
  })

  it('runs for the companies the variable and the table switch on, with the Inkorg from the registry', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    setCompanyFeatureRows([{ company_id: OTHER, feature_key: 'mail_reader' }])
    const response = await GET(makeRequest())
    expect(response.status).toBe(200)
    expect((await response.json()).data).toMatchObject({ filed: 1, stopped: null })
    const [run] = vi.mocked(runMailReader).mock.calls[0]
    expect(run.companyIds).toEqual([COMPANY, OTHER])
    expect(run.services).toEqual({ fileReceivedMail, receivedMailFromEml })
    expect(run.deadlineAt).toBeGreaterThan(Date.now())
    // Push off: no watch is made, and every mailbox is read as before.
    expect(run.pushFallback).toBeNull()
    expect(run.push).toBe(false)
    expect(renewWatches).not.toHaveBeenCalled()
  })

  it('with push on, makes or renews the watches first and leaves watched mailboxes to their announcements', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(renewWatches).mockResolvedValue({ watched: 1, failed: 0, notSetUp: 0, stopped: null })
    const response = await GET(makeRequest())
    expect((await response.json()).data).toMatchObject({ filed: 1, watches: { watched: 1, failed: 0, notSetUp: 0, stopped: null } })
    const [, renewal] = vi.mocked(renewWatches).mock.calls[0]
    expect(renewal.companyIds).toEqual([COMPANY])
    const [run] = vi.mocked(runMailReader).mock.calls[0]
    expect(run.pushFallback).toEqual(PUSH_FALLBACK)
    expect(run.push).toBe(true)
    expect(vi.mocked(renewWatches).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(runMailReader).mock.invocationCallOrder[0])
  })
})
