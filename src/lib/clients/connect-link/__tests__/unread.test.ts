import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { setBankFeedConnectForTests, type BankFeedConnect } from '@/lib/bank-feed/connect'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { createTableMockSupabase } from '@/tests/helpers'

// A link ends for good, with a mail to its sender, once nothing it asks for
// can be offered. A read that failed for a moment used to count as that: the
// client's link was dead when the database came back.

const mocks = vi.hoisted(() => ({ doneMail: vi.fn(), reminderMail: vi.fn() }))
vi.mock('../mail', () => ({
  sendClientLinkDoneMail: (...a: unknown[]) => mocks.doneMail(...a),
  sendClientLinkReminderMail: (...a: unknown[]) => mocks.reminderMail(...a),
}))
vi.mock('@/lib/attribution/acting-byra', () => ({ actingByraName: async () => 'Byrån' }))
vi.mock('@/lib/skatteverket/enabled', () => ({ isSkatteverketEnabled: () => true }))
vi.mock('@/lib/skatteverket/ombud-access', () => ({
  isSkatteverketOmbudEnabled: async () => true,
  getSkatteverketOmbudAppointment: async () => ({ state: 'none', predatesOptIn: false }),
}))

import type { ClientLinkRow } from '../links'
import { runClientLinkReminders } from '../reminders'
import type { ClientLinkStep } from '../steps'
import { buildClientLinkView } from '../view'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const GRANTS = 'rpc:company_capability_grant_rows'
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log } as never

const linkFor = (steps: ClientLinkStep[]) =>
  ({
    id: 'link-1',
    team_id: 'team-1',
    company_id: COMPANY,
    created_by: 'user-1',
    steps,
    recipient_email: null,
    mail_sent_at: null,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    revoked_at: null,
    reminder_token_hashes: [],
    reminders_sent: 0,
    skatteverket_confirmed_at: null,
    finished_at: null,
  }) as unknown as ClientLinkRow

/** A company on a paid plan with no bank yet, and a link from its owner. */
function database(steps: ClientLinkStep[], answers: Record<string, { data?: unknown; error?: unknown }> = {}) {
  const db = createTableMockSupabase({
    bank_connections: { count: 0 },
    client_connect_identities: { count: 0 },
    companies: { data: { name: 'Exempel AB' } },
    company_settings: { data: { is_sandbox: false } },
    company_members: { data: { role: 'owner' } },
    'rpc:byra_task_clients_for': { data: [{ team_id: 'team-1', company_id: COMPANY }] },
    [GRANTS]: { data: [{ capability_key: 'any', expires_at: null, source: 'stripe', team_id: null }] },
    client_connect_links: (calls) => ({ data: calls.some((c) => c.method === 'update') ? [{ id: 'link-1' }] : [linkFor(steps)] }),
    ...answers,
  })
  return { service: db.supabase as unknown as SupabaseClient, ended: () => db.payloads('client_connect_links', 'update').length > 0 }
}

beforeEach(() => {
  vi.clearAllMocks()
  setBankFeedConnectForTests({} as BankFeedConnect)
  vi.stubEnv('OPENPAYMENTS_READING_COMPANY_IDS', '*')
})
afterEach(() => {
  vi.unstubAllEnvs()
  setBankFeedConnectForTests(undefined)
})

const UNREAD: ReadonlyArray<readonly [string, ClientLinkStep[], string]> = [
  ["the company's plan", ['bank', 'skatteverket'], GRANTS],
  ["the sender's role", ['bank'], 'company_members'],
]

describe.each(UNREAD)('a link while %s cannot be read', (_what, steps, table) => {
  it.each(RESOLVER_FAILURES)('says to try again and does not end: %s', async (_case, error) => {
    const db = database(steps, { [table]: { error } })
    await expect(buildClientLinkView(db.service, linkFor(steps), null, log)).rejects.toMatchObject({ code: 'TRANSIENT_ERROR' })
    expect(db.ended()).toBe(false)
    expect(mocks.doneMail).not.toHaveBeenCalled()
  })

  it('is left for the next run by the hourly job', async () => {
    const db = database(steps, { [table]: { error: RESOLVER_FAILURES[0][1] } })
    expect(await runClientLinkReminders(db.service, log)).toEqual({ considered: 1, sent: 0, finished: 0, skipped: 1 })
    expect(db.ended()).toBe(false)
    expect(mocks.doneMail).not.toHaveBeenCalled()
  })
})

describe('a link whose reads were answered', () => {
  it('is open while a step is left', async () => {
    const db = database(['bank', 'skatteverket'])
    const view = await buildClientLinkView(db.service, linkFor(['bank', 'skatteverket']), null, log)
    expect(view).toMatchObject({ finished: false, steps: [{ state: 'open' }, { state: 'open' }] })
    expect(db.ended()).toBe(false)
  })

  it.each([
    ['the company has no plan', { [GRANTS]: { data: [] } }],
    ['the sender is a plain member', { company_members: { data: { role: 'member' } } }],
    ['the sender has left the company', { company_members: { data: null } }],
  ])('still ends when %s: the step cannot be offered', async (_why, answers) => {
    const db = database(['bank'], answers)
    expect(await buildClientLinkView(db.service, linkFor(['bank']), null, log)).toMatchObject({ finished: true })
    expect(db.ended()).toBe(true)
    expect(mocks.doneMail).toHaveBeenCalledTimes(1)
  })
})
