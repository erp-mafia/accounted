import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  connections: vi.fn(),
  create: vi.fn(),
  describe: vi.fn(),
  mail: vi.fn(),
  admin: vi.fn(),
}))
vi.mock('../steps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../steps')>()
  return { ...actual, readCompanyConnections: (...a: unknown[]) => mocks.connections(...a) }
})
vi.mock('../links', () => ({
  createClientLink: (...a: unknown[]) => mocks.create(...a),
  describeClientLink: (...a: unknown[]) => mocks.describe(...a),
  isCompanyAdmin: (...a: unknown[]) => mocks.admin(...a),
  latestClientLinks: vi.fn(),
}))
vi.mock('../mail', () => ({ sendClientLinkInviteMail: (...a: unknown[]) => mocks.mail(...a) }))
vi.mock('../sitting', () => ({ linkAnswered: vi.fn() }))

import { sendClientLink } from '../send'

const session = createTableMockSupabase()
const service = createTableMockSupabase()
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() } as never
const SCOPE = { teamId: 'team-1', companyId: 'company-1', userId: 'user-1' }

beforeEach(() => {
  vi.clearAllMocks()
  session.reset()
  service.reset()
  session.setTable('byra_client_kyc', { data: null, count: 0 })
  session.setTable('client_connect_identities', { data: null, count: 0 })
  mocks.admin.mockResolvedValue(true)
  service.setTable('client_connect_links', { data: null, count: 0 })
  mocks.connections.mockResolvedValue({ bank: 'open', skatteverket: 'open', kivra: 'unavailable' })
  mocks.create.mockImplementation(async (input: { steps: string[] }) => ({
    link: { id: 'link-1', company_id: 'company-1', team_id: 'team-1', created_by: 'user-1', steps: input.steps, expires_at: '2027-01-15T10:00:00Z' },
    token: 't',
    url: 'https://app.test/anslut/t',
  }))
  mocks.describe.mockResolvedValue({ companyName: 'Ditt Bolag AB', requester: 'Byrån AB' })
  mocks.mail.mockResolvedValue(true)
})

describe('sendClientLink', () => {
  it('asks by default for everything missing that can be offered, and the question without a kundkännedom record', async () => {
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)
    expect(outcome).toEqual({ ok: true, data: { url: 'https://app.test/anslut/t', expires_at: '2027-01-15T10:00:00Z', email_sent: true, steps: ['kyc', 'bank', 'skatteverket'] } })
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ steps: ['kyc', 'bank', 'skatteverket'], recipientEmail: 'anna@example.se' }))
    expect(mocks.mail).toHaveBeenCalledWith(expect.objectContaining({ email: 'anna@example.se', url: 'https://app.test/anslut/t', requester: 'Byrån AB' }))
  })

  it('drops a chosen step that cannot be offered for the company here', async () => {
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', steps: ['kivra', 'bank'], note: null }, log)
    expect(outcome.ok && outcome.data.steps).toEqual(['bank'])
  })

  it('leaves the bank out for a sender who is no owner or admin, chosen or not', async () => {
    mocks.admin.mockResolvedValue(false)
    const byDefault = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)
    expect(byDefault.ok && byDefault.data.steps).toEqual(['kyc', 'skatteverket'])
    const chosen = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', steps: ['bank', 'skatteverket'], note: null }, log)
    expect(chosen.ok && chosen.data.steps).toEqual(['skatteverket'])
  })

  it('does not ask the question again when the client answered it on an earlier link', async () => {
    session.setTable('client_connect_identities', { data: null, count: 1 })
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)
    expect(outcome.ok && outcome.data.steps).toEqual(['bank', 'skatteverket'])
  })

  it('refuses an eleventh link to the client within 24 hours', async () => {
    service.setTable('client_connect_links', { data: null, count: 10 })
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)
    expect(outcome).toMatchObject({ ok: false, code: 'RATE_LIMITED', details: { limit: 10 } })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('makes no link in a sandbox, whose client is made up, nor when the sandbox flag cannot be read', async () => {
    service.setTable('company_settings', { data: { is_sandbox: true } })
    expect(await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)).toEqual({ ok: false, code: 'SANDBOX_BLOCKED' })
    service.setTable('company_settings', { data: null, error: { message: 'boom' } })
    expect(await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log, { dryRun: true })).toEqual({ ok: false, code: 'SANDBOX_BLOCKED' })
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.mail).not.toHaveBeenCalled()
  })

  it('makes no link when nothing is left to ask', async () => {
    mocks.connections.mockResolvedValue({ bank: 'connected', skatteverket: 'appointed', kivra: 'unavailable' })
    session.setTable('byra_client_kyc', { data: null, count: 1 })
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: null }, log)
    expect(outcome).toEqual({ ok: false, code: 'CLIENT_LINK_NOTHING_TO_ASK' })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('still answers the link when the mail did not go out, so the byrå can copy it', async () => {
    mocks.mail.mockResolvedValue(false)
    const outcome = await sendClientLink(session.supabase as never, service.supabase as never, SCOPE, { email: 'anna@example.se', note: 'Hej' }, log)
    expect(outcome.ok && outcome.data).toMatchObject({ email_sent: false, url: 'https://app.test/anslut/t' })
  })
})
