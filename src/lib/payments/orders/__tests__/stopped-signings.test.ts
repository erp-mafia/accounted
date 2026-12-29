import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SendEmailOptions, SendEmailResult } from '@/lib/email/service'
import type { Logger } from '@/lib/logger'
import { createRowsMockSupabase, createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const sendEmail = vi.fn<(options: SendEmailOptions) => Promise<SendEmailResult>>()
const isConfigured = vi.fn(() => true)
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ sendEmail, isConfigured }) }))

import { LARGE_SIGNING_SEK, QUIET_MINUTES, REPORT_WINDOW_HOURS, reportStoppedSignings } from '../stopped-signings'
import type { PaymentOrderBatchRow } from '../types'
import { batch, COMPANY, order, rowsTable, USER } from './fixtures'

const NOW = new Date('2026-10-20T10:30:00Z')
const SUPPORT = 'support@example.se'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger

const minutesAgo = (minutes: number, now = NOW) => new Date(now.getTime() - minutes * 60_000).toISOString()

type Event = { id: string; company_id: string; batch_id: string; payment_order_id: string | null; event_type: string; detail: Record<string, unknown>; occurred_at: string }

/** A signing with its one payment and its history, as the signing leaves them: `codes` on the signing itself, the payment let go. */
function signing(id: string, startedMinutesAgo: number, overrides: Partial<PaymentOrderBatchRow> = {}, codes: string[] = ['SCA_FAILED']) {
  const company = overrides.company_id ?? COMPANY
  const at = minutesAgo(startedMinutesAgo)
  const row = batch({
    id,
    status: 'failed',
    signing_target: 'payment',
    order_count: 1,
    total_amount: 1200,
    signer_user_id: USER,
    provider_authorisation_id: `auth-${id}`,
    stop_reported_at: null,
    created_at: at,
    updated_at: at,
    ...overrides,
  })
  const event = (n: number, payment_order_id: string | null, event_type: string, detail: Record<string, unknown>): Event => ({
    id: `${id}-${n}`, company_id: company, batch_id: id, payment_order_id, event_type, detail, occurred_at: at,
  })
  return {
    row,
    order: order(`o-${id}`, { company_id: company, requested_execution_date: '2026-10-21' }),
    events: [
      event(0, `o-${id}`, 'submitted', {}),
      ...codes.map((code, n) => event(n + 1, null, 'error', { code, stage: 'signing' })),
      ...(row.status === 'failed' ? [event(9, `o-${id}`, 'released', { reason: codes[0], cancelled_payment_id: `pay-${id}` })] : []),
    ],
  }
}

/** The database: reads filter and sort as PostgREST does, a write compares and sets on the rows held here. */
function database(signings: Array<ReturnType<typeof signing>>) {
  const held = {
    payment_order_batches: signings.map((s) => s.row as unknown as Record<string, unknown>),
    payment_orders: signings.map((s) => s.order as unknown as Record<string, unknown>),
    payment_order_events: signings.flatMap((s) => s.events as unknown as Array<Record<string, unknown>>),
  }
  const reads = createRowsMockSupabase(held)
  const table = (name: keyof typeof held): TableMockResolver => (calls) => {
    if (calls.some((c) => c.method === 'update')) return rowsTable(held[name])(calls)
    let chain = reads.supabase.from(name) as unknown as Record<string, (...args: unknown[]) => unknown>
    for (const { method, args } of calls) chain = chain[method]!(...args) as typeof chain
    return new Promise((resolve, reject) => (chain as unknown as PromiseLike<{ data: unknown }>).then(resolve, reject))
  }
  const db = createTableMockSupabase({
    payment_order_batches: table('payment_order_batches'),
    payment_orders: table('payment_orders'),
    payment_order_events: table('payment_order_events'),
    companies: { data: { name: 'Bygg & Co AB', org_number: '5560000001' } },
    company_members: { data: [{ user_id: USER }] },
    profiles: { data: [{ id: USER, email: 'signer@example.se', deleted_at: null }] },
  })
  return { db, reportedAt: (id: string) => held.payment_order_batches.find((r) => r.id === id)?.stop_reported_at }
}

const run = (db: ReturnType<typeof database>['db'], now = NOW) => reportStoppedSignings(db.supabase as unknown as SupabaseClient, log, now)

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', SUPPORT)
  isConfigured.mockReturnValue(true)
  sendEmail.mockResolvedValue({ success: true, messageId: 'msg-1' })
})
afterEach(() => vi.unstubAllEnvs())

describe('reportStoppedSignings', () => {
  it('mails support once about a company stopped twice in a row, with why and the ids to ask the bank by', async () => {
    const { db, reportedAt } = database([signing('second', 20), signing('first', 40, { provider_batch_id: 'basket-1' }, ['DEBTOR_ACCOUNT_INVALID'])])

    expect(await run(db)).toEqual({ considered: 1, reported: 1, errors: 0 })

    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [mail] = sendEmail.mock.calls[0]!
    expect(mail.to).toBe(SUPPORT)
    expect(mail.subject).toMatch(/bankbetalningar\] Signeringen stoppas: Bygg & Co AB$/)
    // Nobody at the company is written to, and an answer goes nowhere near them.
    expect(mail.replyTo).toBeUndefined()
    expect(mail.text).toContain('stoppats 2 gånger i rad')
    expect(mail.text).toContain('Organisationsnummer: 5560000001')
    expect(mail.text).toContain('Signerat av: signer@example.se')
    const stops = mail.text!.split('\n').filter((line) => line.startsWith('- '))
    expect(stops).toHaveLength(2)
    expect(stops[0]).toMatch(/^- 2026-10-20 12:10 \| ESSESESS \| 1 betalning, 1\s200\skr \| betaldag 2026-10-21 \| SCA_FAILED \| signering second \| betalning hos banken pay-second \| auktorisation auth-second$/)
    expect(stops[1]).toContain('DEBTOR_ACCOUNT_INVALID | signering first | betalning hos banken pay-first | korg basket-1')
    expect(mail.html).toContain('Bygg &amp; Co AB')
    // Claimed on the first stop of the streak, so a later one finds it.
    expect(reportedAt('first')).toBe(NOW.toISOString())
    expect(reportedAt('second')).toBeNull()

    expect((await run(db)).reported).toBe(0)
    expect(sendEmail).toHaveBeenCalledTimes(1)
  })

  it('says nothing about one stop, and at once about one of half a million kronor', async () => {
    const small = database([signing('one', 20, { total_amount: LARGE_SIGNING_SEK - 1 })])
    expect((await run(small.db)).reported).toBe(0)

    const large = database([signing('one', 20, { total_amount: LARGE_SIGNING_SEK })])
    expect((await run(large.db)).reported).toBe(1)
    expect(sendEmail.mock.calls[0]![0].text).toContain('Signeringen av en stor betalning har stoppats.')
  })

  it('counts from the last signing that was signed', async () => {
    const signed = signing('signed', 30, { status: 'signed', signed_at: minutesAgo(30) }, [])
    const broken = database([signing('after', 20), signed, signing('before', 40)])
    expect((await run(broken.db)).reported).toBe(0)

    // A streak told about before that signature says nothing about the next one.
    const next = database([signing('b', 20), signing('a', 25), signed, signing('told', 40, { stop_reported_at: minutesAgo(35) })])
    expect((await run(next.db)).reported).toBe(1)
    expect(next.reportedAt('a')).toBe(NOW.toISOString())
  })

  it('counts a signing that waits for its second signer as signed', async () => {
    const { db } = database([signing('after', 20), signing('two', 30, { status: 'awaiting_second_signer' }, []), signing('before', 40)])
    expect((await run(db)).reported).toBe(0)
  })

  it.each(['SIGNING_ABANDONED', 'SIGNING_SESSION_PSU_CANCELLED', 'AUTHENTICATION_SESSION_PSU_CANCELLED', 'SIGNING_SESSION_EXPIRED', 'AUTHENTICATION_SESSION_EXPIRED'])(
    'neither counts a signing the person ended (%s) nor lets it end the streak',
    async (code) => {
      const alone = database([signing('left', 20, {}, [code]), signing('stopped', 40)])
      expect((await run(alone.db)).reported).toBe(0)

      const between = database([signing('second', 20), signing('left', 30, {}, [code]), signing('first', 40)])
      expect((await run(between.db)).reported).toBe(1)
      expect(sendEmail.mock.calls[0]![0].text).not.toContain('signering left')
    },
  )

  it('counts payments refused in a signing that never started, not one made and left', async () => {
    const refused = signing('refused', 20, { status: 'created', provider_authorisation_id: null }, [])
    refused.order = { ...refused.order, batch_id: 'refused', status: 'rejected', provider_payment_id: 'pay-refused', provider_error_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' }
    const known = database([refused, signing('first', 40)])
    expect((await run(known.db)).reported).toBe(1)
    expect(sendEmail.mock.calls[0]![0].text).toContain('DAILY_PAYMENT_LIMIT_EXCEEDED | signering refused | betalning hos banken pay-refused')

    const left = database([signing('left', 20, { status: 'created', provider_authorisation_id: null }, []), signing('first', 40)])
    expect((await run(left.db)).reported).toBe(0)
  })

  it('names what a held payment and a payment let go were stopped for', async () => {
    const held = signing('held', 20, {}, [])
    held.events = [
      { ...held.events[0]!, id: 'h1', event_type: 'error', detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', reason: 'SCA_FAILED', provider_payment_id: 'pay-held' } },
      // Beside the payment the bank refused, the rest are let go for it.
      { ...held.events[0]!, id: 'h2', event_type: 'released', detail: { reason: 'SIGNING_STOPPED' } },
    ]
    const { db } = database([held, signing('first', 40)])

    await run(db)

    const [stop] = sendEmail.mock.calls[0]![0].text!.split('\n').filter((line) => line.startsWith('- '))
    expect(stop).toContain('| SCA_FAILED | signering held | betalning hos banken pay-held')
  })

  it('waits while somebody is still trying', async () => {
    const trying = database([signing('now', 2, { status: 'awaiting_signature' }, []), signing('second', 20), signing('first', 40)])
    expect((await run(trying.db)).reported).toBe(0)

    const justStopped = database([signing('second', QUIET_MINUTES - 1), signing('first', 40)])
    expect((await run(justStopped.db)).reported).toBe(0)
    expect((await run(justStopped.db, new Date(NOW.getTime() + 2 * 60_000))).reported).toBe(1)
  })

  it('leaves old history alone', async () => {
    const old = REPORT_WINDOW_HOURS * 60 + 1
    const { db } = database([signing('left', 20, {}, ['SIGNING_ABANDONED']), signing('second', old), signing('first', old + 20)])
    expect(await run(db)).toEqual({ considered: 1, reported: 0, errors: 0 })
  })

  it('sends nothing when another run claims the streak first', async () => {
    const { db } = database([signing('second', 20), signing('first', 40)])
    const read = db.supabase.from.getMockImplementation()!
    db.supabase.from.mockImplementation((table: string) => {
      const chain = read(table) as Record<string, (...args: unknown[]) => unknown>
      return table === 'payment_order_batches' ? { select: chain.select, update: () => createTableMockSupabase({ claim: { data: [] } }).supabase.from('claim') } : chain
    })

    expect(await run(db)).toEqual({ considered: 1, reported: 0, errors: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
  })

  it('tries again after a mail the provider refused, and never after one that may have gone out', async () => {
    const refused = database([signing('second', 20), signing('first', 40)])
    sendEmail.mockResolvedValueOnce({ success: false, error: 'rate limited', outcomeUnknown: false })
    expect((await run(refused.db)).reported).toBe(0)
    expect(refused.reportedAt('first')).toBeNull()
    expect((await run(refused.db)).reported).toBe(1)

    const unknown = database([signing('second', 20), signing('first', 40)])
    sendEmail.mockClear()
    sendEmail.mockResolvedValueOnce({ success: false, error: 'timeout' })
    await run(unknown.db)
    await run(unknown.db)
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(unknown.reportedAt('first')).toBe(NOW.toISOString())
  })

  it('claims nothing without a mail service, nor on a self-hosted installation that names no support address', async () => {
    isConfigured.mockReturnValue(false)
    const { db, reportedAt } = database([signing('second', 20), signing('first', 40)])
    expect((await run(db)).reported).toBe(0)
    expect(reportedAt('first')).toBeNull()

    isConfigured.mockReturnValue(true)
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true')
    vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', '')
    expect((await run(db)).reported).toBe(0)
    expect(sendEmail).not.toHaveBeenCalled()

    vi.stubEnv('SUPPORT_RECIPIENT_EMAIL', 'operator@example.org')
    expect((await run(db)).reported).toBe(1)
    expect(sendEmail.mock.calls[0]![0].to).toBe('operator@example.org')
  })

  it('goes on with the next company when one cannot be reported', async () => {
    const { db } = database([
      signing('second', 20), signing('first', 40),
      signing('second-2', 20, { company_id: 'company-2' }), signing('first-2', 40, { company_id: 'company-2' }),
    ])
    db.setTable('companies', [{ data: null, error: { message: 'timeout' } }, { data: { name: 'Nästa AB', org_number: null } }])

    expect(await run(db)).toEqual({ considered: 2, reported: 1, errors: 1 })
    expect(sendEmail.mock.calls[0]![0].subject).toContain('Nästa AB')
  })
})
