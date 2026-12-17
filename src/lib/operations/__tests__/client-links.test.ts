/**
 * client-links.send: a firm's own portal sends the client connect link. The
 * send's rules are tested in lib/clients/connect-link/__tests__/send.test.ts;
 * here the door: who may send for the client, the dry run and the answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '../types'

const send = vi.hoisted(() => vi.fn())
vi.mock('@/lib/clients/connect-link/send', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/clients/connect-link/send')>()
  return { ...actual, sendClientLink: (...a: unknown[]) => send(...a) }
})

import { clientLinksSend } from '../client-links'

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const mock = createTableMockSupabase()
const ctx: OperationContext = { supabase: mock.supabase as never, companyId: COMPANY_ID, userId: 'user-1', log: createLogger('test') }
const INPUT = { email: 'anna@exempel.se', note: null }

beforeEach(() => {
  vi.clearAllMocks()
  mock.reset()
  mock.setTable('rpc:byra_task_clients_for', { data: [{ team_id: 'team-1', company_id: COMPANY_ID }] })
})

describe('client-links.send', () => {
  it('refuses a key user who is not in the firm the client belongs to, or only reads it', async () => {
    mock.setTable('rpc:byra_task_clients_for', { data: [] })
    const outcome = await clientLinksSend.run(ctx, INPUT, { dryRun: false } as never)
    expect(outcome).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(send).not.toHaveBeenCalled()
  })

  it('sends as the key user for the client and the firm, and answers the link', async () => {
    send.mockResolvedValue({ ok: true, data: { url: 'https://app.test/anslut/x', expires_at: '2027-01-15T10:00:00Z', email_sent: true, steps: ['bank'] } })
    const outcome = await clientLinksSend.run(ctx, INPUT, { dryRun: false } as never)
    expect(outcome).toEqual({ ok: true, data: { url: 'https://app.test/anslut/x', expires_at: '2027-01-15T10:00:00Z', email_sent: true, steps: ['bank'] }, created: true })
    expect(send).toHaveBeenCalledWith(mock.supabase, mock.supabase, { teamId: 'team-1', companyId: COMPANY_ID, userId: 'user-1' }, INPUT, expect.anything(), { dryRun: false })
  })

  it('answers the steps on a dry run and makes no link', async () => {
    send.mockResolvedValue({ ok: true, data: { url: null, expires_at: null, email_sent: false, steps: ['kyc', 'skatteverket'] } })
    const outcome = await clientLinksSend.run(ctx, INPUT, { dryRun: true } as never)
    expect(outcome).toEqual({ ok: true, dryRun: true, preview: { url: null, expires_at: null, email_sent: false, steps: ['kyc', 'skatteverket'] } })
    expect(send).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), INPUT, expect.anything(), { dryRun: true })
  })

  it('passes a refusal through', async () => {
    send.mockResolvedValue({ ok: false, code: 'CLIENT_LINK_NOTHING_TO_ASK' })
    expect(await clientLinksSend.run(ctx, INPUT, { dryRun: false } as never)).toEqual({ ok: false, code: 'CLIENT_LINK_NOTHING_TO_ASK' })
  })
})
