import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { runBudget } from '@/lib/api/run-budget'
import type { SendEmailOptions, SendEmailResult } from '@/lib/email/service'
import type { Logger } from '@/lib/logger'
import { createRowsMockSupabase, createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'

const sendEmail = vi.fn<(options: SendEmailOptions) => Promise<SendEmailResult>>()
const isConfigured = vi.fn(() => true)
vi.mock('@/lib/email/service', () => ({ getEmailService: async () => ({ sendEmail, isConfigured }) }))

import { UNANSWERED_SIGNING_MINUTES } from '../status'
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
    order: order(`o-${id}`, { company_id: company, amount: Number(row.total_amount), requested_execution_date: '2026-10-21' }),
    events: [
      event(0, `o-${id}`, 'submitted', {}),
      ...codes.map((code, n) => event(n + 1, null, 'error', { code, stage: 'signing' })),
      ...(row.status === 'failed' ? [event(9, `o-${id}`, 'released', { reason: codes[0], cancelled_payment_id: `pay-${id}` })] : []),
    ],
  }
}

/** The bank ended the signing's payment, seen by the status sync alone: on the payment's row, and one event that names no reason. */
function closes(s: ReturnType<typeof signing>, minutes: number, status: 'rejected' | 'cancelled', provider_error_code: string | null) {
  s.order = { ...s.order, batch_id: s.row.id, status, provider_payment_id: `pay-${s.row.id}`, provider_status_at: minutesAgo(minutes), provider_error_code }
  adds(s, minutes, 'payment', 'status_changed', {})
  Object.assign(s.events.at(-1)!, { to_status: status, provider_status: status === 'rejected' ? 'RJCT' : 'CANC' })
  return s
}

/** One more event of a signing: on the signing itself, or on its payment. */
function adds(s: ReturnType<typeof signing>, minutes: number, on: 'signing' | 'payment', event_type: string, detail: Record<string, unknown>) {
  s.events.push({
    id: `${s.row.id}-added-${s.events.length}`, company_id: s.row.company_id, batch_id: s.row.id, payment_order_id: on === 'payment' ? s.order.id : null, event_type, detail, occurred_at: minutesAgo(minutes),
  })
  return s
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
    // Copies, as a database answers: what a run has read does not follow what another writes.
    return new Promise((resolve, reject) => (chain as unknown as PromiseLike<{ data: object[] }>).then(({ data }) => resolve({ data: data.map((row) => ({ ...row })) }), reject))
  }
  const db = createTableMockSupabase({
    payment_order_batches: table('payment_order_batches'),
    payment_orders: table('payment_orders'),
    payment_order_events: table('payment_order_events'),
    companies: { data: { name: 'Bygg & Co AB', org_number: '5560000001' } },
    company_members: { data: [{ user_id: USER }] },
    profiles: { data: [{ id: USER, email: 'signer@example.se', deleted_at: null }] },
  })
  const rowOf = (id: string) => held.payment_order_batches.find((r) => r.id === id)!
  return { db, rowOf, reportedAt: (id: string) => rowOf(id).stop_reported_at }
}

const mailText = () => sendEmail.mock.calls[0]![0].text!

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

    expect(await run(db)).toEqual({ considered: 1, reported: 1, deferred: 0, errors: 0 })

    expect(sendEmail).toHaveBeenCalledTimes(1)
    const [mail] = sendEmail.mock.calls[0]!
    expect(mail.to).toBe(SUPPORT)
    expect(mail.subject).toMatch(/bankbetalningar\] Signeringen stoppas: Bygg & Co AB$/)
    // Nobody at the company is written to, and an answer goes nowhere near them.
    expect(mail.replyTo).toBeUndefined()
    expect(mail.text).toContain('stoppats 2 gånger')
    // The organisation number of an enskild firma is a personal number.
    expect(mail.text).toContain(`Företags-id: ${COMPANY}`)
    expect(mail.text! + mail.html).not.toContain('5560000001')
    expect(mail.text).toContain('Startad av: signer@example.se')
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

  it('goes by when it signed, not by how old the signing it signed was, nor by when the status sync heard of it', async () => {
    // Left for days and signed after two others had stopped.
    const old = signing('old', 3000, { status: 'signed', signing_started_at: minutesAgo(17), signed_at: minutesAgo(16) }, [])
    expect((await run(database([signing('second', 20), signing('first', 40), old]).db)).reported).toBe(0)

    // Signed before they stopped, on a tab closed at once: found by the status sync after them.
    const late = signing('late', 50, { status: 'signed', signing_started_at: minutesAgo(50), signed_at: minutesAgo(16) }, [])
    expect((await run(database([signing('second', 20), signing('first', 40), late]).db)).reported).toBe(1)

    // Signed before they stopped, and its second signatory opened a BankID after them.
    const waiting = signing('waiting', 60, { status: 'awaiting_second_signer', signing_started_at: minutesAgo(17), signed_at: minutesAgo(58) }, [])
    expect((await run(database([signing('second', 20), signing('first', 40), waiting]).db)).reported).toBe(1)
  })

  describe('of half a million kronor or more, stopped before something else was signed', () => {
    const LARGE = { total_amount: LARGE_SIGNING_SEK }
    const signed = (minutes = 18, overrides: Partial<PaymentOrderBatchRow> = {}) =>
      signing(`signed-${minutes}`, minutes, { status: 'signed', signing_started_at: minutesAgo(minutes), signed_at: minutesAgo(minutes), ...overrides }, [])

    it('is told about all the same, once', async () => {
      const { db, reportedAt } = database([signed(), signing('large', 20, LARGE), signing('small', 25)])
      expect((await run(db)).reported).toBe(1)
      expect(mailText()).toContain('Signeringen av en stor betalning har stoppats.')
      expect(mailText()).not.toContain('signering small')
      expect(reportedAt('large')).toBe(NOW.toISOString())

      // Nor again after the next signature, stopped once more before it or not.
      const again = signing('large', 40, { ...LARGE, stop_reported_at: minutesAgo(30) })
      adds(again, 22, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
      expect((await run(database([signed(), again]).db)).reported).toBe(0)
    })

    it.each([
      { signedSince: 'half of it, whatever payments that was', by: signed(18, { total_amount: LARGE_SIGNING_SEK / 2 }), reported: 0 },
      { signedSince: 'less than half', by: signed(18, { total_amount: LARGE_SIGNING_SEK / 2 - 0.01 }), reported: 1 },
      { signedSince: 'as much in another currency', by: signed(18, { ...LARGE, currency: 'EUR' }), reported: 1 },
      { signedSince: 'as much, but before it stopped', by: signed(21, LARGE), reported: 1 },
    ])('is told about by what was signed since: $signedSince', async ({ by, reported }) => {
      expect((await run(database([by, signing('large', 20, LARGE)]).db)).reported).toBe(reported)
    })

    it('is not once half of it was signed in several signings', async () => {
      const quarter = { total_amount: LARGE_SIGNING_SEK / 4 }
      expect((await run(database([signed(17, quarter), signed(18, quarter), signing('large', 20, LARGE)]).db)).reported).toBe(0)
    })

    it('is not once it stopped more than a day ago, though it counts while nothing has been signed since', async () => {
      const old = () => signing('large', REPORT_WINDOW_HOURS * 60 + 1, LARGE)
      expect((await run(database([signing('one', 16), signed(), old()]).db)).reported).toBe(0)
      expect((await run(database([signing('one', 16), old()]).db)).reported).toBe(1)
      expect(mailText()).toContain('stoppats 2 gånger')
    })

    it('is large in kronor', async () => {
      expect((await run(database([signing('large', 20, { ...LARGE, currency: 'JPY' })]).db)).reported).toBe(0)
    })
  })

  it('claims a signing again that an earlier streak began with, unless another run has', async () => {
    const claimedOnce = () => {
      const left = signing('left', 3000, { status: 'created', stop_reported_at: minutesAgo(2900) }, [])
      adds(left, 3000, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
      adds(left, 40, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
      return database([signing('second', 20), left, signing('signed', 2000, { status: 'signed', signed_at: minutesAgo(2000) }, [])])
    }
    const raced = claimedOnce()
    raced.db.setTable('companies', () => {
      raced.rowOf('left').stop_reported_at = minutesAgo(0)
      return { data: { name: 'Bygg & Co AB' } }
    })
    expect((await run(raced.db)).reported).toBe(0)
    expect(sendEmail).not.toHaveBeenCalled()

    const { db, reportedAt } = claimedOnce()
    expect((await run(db)).reported).toBe(1)
    expect(reportedAt('left')).toBe(NOW.toISOString())
    expect(mailText()).toContain('stoppats 2 gånger')
  })

  it('leaves the streak in the log before the mail, for a run that ends between them', async () => {
    const { db } = database([signing('second', 20), signing('first', 40)])
    sendEmail.mockImplementationOnce(async () => {
      expect(log.warn).toHaveBeenCalledWith('signings of a company keep stopping', { companyId: COMPANY, batchId: 'first', stops: 2 })
      return { success: true, messageId: 'msg-1' }
    })
    expect((await run(db)).reported).toBe(1)
  })

  it.each(['SIGNING_ABANDONED', 'SIGNING_SESSION_PSU_CANCELLED', 'AUTHENTICATION_SESSION_PSU_CANCELLED', 'PAYMENT_PSU_CANCELLED', 'SIGNING_SESSION_EXPIRED', 'AUTHENTICATION_SESSION_EXPIRED'])(
    'neither counts a signing the person ended (%s) nor lets it end the streak',
    async (code) => {
      const alone = database([signing('left', 20, {}, [code]), signing('stopped', 40)])
      expect((await run(alone.db)).reported).toBe(0)

      const between = database([signing('second', 20), signing('left', 30, {}, [code]), signing('first', 40)])
      expect((await run(between.db)).reported).toBe(1)
      expect(sendEmail.mock.calls[0]![0].text).not.toContain('signering left')
    },
  )

  it.each([
    ['the reason the bank gave', 'PAYMENT_FAILED', 1],
    ['no reason', null, 1],
    ['that the person cancelled', 'SIGNING_SESSION_PSU_CANCELLED', 0],
  ])('reads a BankID the status sync saw fail as the bank ended it: %s', async (_what, provider_code, reported) => {
    const seen = signing('seen', 20, {}, [])
    adds(seen, 20, 'signing', 'error', { code: 'SIGNING_ABANDONED', provider_code })
    adds(seen, 20, 'payment', 'released', { reason: 'SIGNING_ABANDONED', cancelled_payment_id: 'pay-seen' })
    const { db } = database([seen, signing('first', 40)])

    expect((await run(db)).reported).toBe(reported)
    if (reported) expect(mailText()).toContain(`| ${provider_code ?? 'SCA_FAILED'} | signering seen`)
  })

  it('counts every time the bank refused to start one signing, also after the person had left it', async () => {
    const again = signing('again', 300, { status: 'created', provider_authorisation_id: null }, [])
    adds(again, 200, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'pending' })
    adds(again, 30, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
    const once = database([again])
    expect((await run(once.db)).reported).toBe(0)

    adds(again, 20, 'signing', 'error', { code: 'SERVICE_BLOCKED', stage: 'start' })
    const twice = database([again])
    expect((await run(twice.db)).reported).toBe(1)
    expect(mailText()).toContain('stoppats 2 gånger')
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 \(stoppad 2 gånger\) .*FORMAT_ERROR, SERVICE_BLOCKED \| signering again/m)
  })

  it.each(['PSU_RIGHTS_MISSING', 'DEBTOR_ACCOUNT_INVALID'])('counts a start refused with %s once, though every payment let go for it says so, and also after the person had left it', async (reason) => {
    const refused = signing('refused', 300, {}, [])
    refused.events = refused.events.filter(({ event_type }) => event_type !== 'released')
    adds(refused, 200, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'pending' })
    adds(refused, 20, 'payment', 'released', { reason, cancelled_payment_id: 'pay-1' })
    adds(refused, 20, 'payment', 'error', { code: 'BANK_CANCEL_NOT_CONFIRMED', reason, provider_payment_id: 'pay-2' })
    expect((await run(database([refused]).db)).reported).toBe(0)
    expect((await run(database([refused, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toContain('stoppats 2 gånger')
  })

  describe('stopped without a reason, which the bank gave later on the payment it kept', () => {
    /** The reason read then is the signing's, and the payment let go for it is left at the bank unsigned. */
    const told = (id: string, startedMinutesAgo: number, reason: string) => {
      const s = signing(id, startedMinutesAgo)
      s.events = s.events.filter(({ event_type }) => event_type !== 'released')
      adds(s, startedMinutesAgo - 2, 'signing', 'error', { code: reason, stage: 'signing', read_from: 'payment' })
      return adds(s, startedMinutesAgo - 2, 'payment', 'released', { reason, unsigned_payment_id: `left-${id}` })
    }

    it('is one stop, for that reason, and names the payment left there', async () => {
      const once = database([told('one', 20, 'PSU_RIGHTS_MISSING')])
      expect((await run(once.db)).reported).toBe(0)

      const twice = database([told('two', 20, 'PSU_RIGHTS_MISSING'), told('one', 40, 'PSU_RIGHTS_MISSING')])
      expect((await run(twice.db)).reported).toBe(1)
      expect(mailText()).toContain('stoppats 2 gånger')
      // By when the BankID ended, not by when the reason came.
      expect(mailText()).toMatch(/2026-10-20 12:10 \| .* \| SCA_FAILED, PSU_RIGHTS_MISSING \| signering two \| betalning hos banken left-two/)
    })

    it('is no stop when the reason is that the person ended it', async () => {
      const { db } = database([told('two', 20, 'AUTHENTICATION_SESSION_PSU_CANCELLED'), told('one', 40, 'SIGNING_SESSION_EXPIRED')])
      expect((await run(db)).reported).toBe(0)
    })
  })

  it('counts neither a refusal the same press answered with new payments, nor payments let go because the invoice was paid', async () => {
    const expired = signing('expired', 25, {}, [])
    adds(expired, 25, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
    adds(expired, 25, 'payment', 'released', { reason: 'SIGNING_EXPIRED', cancelled_payment_id: 'pay-old' })
    const anew = signing('anew', 20)
    adds(anew, 25, 'payment', 'recreated_after_expired_signing', { previous_batch_id: 'expired', provider_code: 'FORMAT_ERROR' })
    const paid = signing('paid', 30, { status: 'created' }, [])
    adds(paid, 28, 'payment', 'released', { reason: 'INVOICE_CLOSED', cancelled_payment_id: 'pay-paid' })

    expect((await run(database([anew, expired, paid]).db)).reported).toBe(0)

    // The new ones were stopped too, and so was another before them.
    expect((await run(database([anew, expired, paid, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).not.toContain('signering expired')
    expect(mailText()).not.toContain('signering paid')
  })

  it('names why a payment was never made, and when', async () => {
    const unsent = signing('unsent', 300, {}, [])
    unsent.events = unsent.events.filter(({ event_type }) => event_type !== 'released')
    adds(unsent, 20, 'payment', 'released', { reason: 'CREATE_NOT_SENT', code: 'SERVICE_BLOCKED' })
    await run(database([unsent, signing('first', 40)]).db)
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 .*\| CREATE_NOT_SENT, SERVICE_BLOCKED \| signering unsent/m)
  })

  it('counts a signing whose payment was refused, or may have been made, before any BankID, by when that was', async () => {
    const refused = signing('refused', 300, { status: 'created', provider_authorisation_id: null }, [])
    refused.order = { ...refused.order, batch_id: 'refused', status: 'failed', provider_error_code: 'FORMAT_ERROR' }
    adds(refused, 20, 'payment', 'error', { code: 'FORMAT_ERROR', stage: 'create' })
    const unknown = signing('unknown', 200, { status: 'created', provider_authorisation_id: null }, [])
    adds(unknown, 30, 'payment', 'outcome_unknown', { code: 'SERVICE_UNAVAILABLE' })
    expect((await run(database([unknown, refused]).db)).reported).toBe(1)
    const [latest, before] = mailText().split('\n').filter((line) => line.startsWith('- '))
    expect(latest).toMatch(/^- 2026-10-20 12:10 .*\| FORMAT_ERROR \| signering refused/)
    expect(before).toMatch(/^- 2026-10-20 12:00 .*\| SERVICE_UNAVAILABLE \| signering unknown/)
  })

  it('counts a signing the bank takes no more BankID for', async () => {
    const over = signing('over', 300, {}, [])
    over.events = over.events.filter(({ event_type }) => event_type !== 'released')
    adds(over, 200, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'pending' })
    adds(over, 20, 'signing', 'error', { code: 'PAYMENT_SIGNING_NOT_REPEATABLE', stage: 'restart', provider_code: 'FORMAT_ERROR' })
    expect((await run(database([over, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toContain('PAYMENT_SIGNING_NOT_REPEATABLE, FORMAT_ERROR | signering over')
  })

  // Nothing else is on record of them within the window.
  it.each([
    { bank: 'rejected', code: null, what: 'ingen orsak angiven', reported: 1 },
    { bank: 'cancelled', code: 'FORMAT_ERROR', what: 'FORMAT_ERROR', reported: 1 },
    { bank: 'cancelled', code: null, what: '', reported: 0 },
    { bank: 'rejected', code: 'PAYMENT_PSU_CANCELLED', what: '', reported: 0 },
  ] as const)('reads payments that the bank $bank ($code) while the signing was open by when it said so', async ({ bank, code, what, reported }) => {
    const closed = closes(signing('closed', 300, { status: bank }, []), 20, bank, code)
    expect((await run(database([closed, signing('first', REPORT_WINDOW_HOURS * 60 + 100)]).db)).reported).toBe(reported)
    if (reported) expect(mailText()).toMatch(new RegExp(`^- 2026-10-20 12:10 .*${what} \\| signering closed`, 'm'))
  })

  it('counts them too in a signing the person had left once and started again, but not twice when its BankID failed', async () => {
    const again = closes(signing('again', 300, { status: 'rejected', signing_started_at: minutesAgo(25) }, []), 20, 'rejected', 'DAILY_PAYMENT_LIMIT_EXCEEDED')
    again.events.splice(1, 0, ...adds(signing('again', 300, { status: 'rejected' }, []), 200, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'pending' }).events.slice(1))
    expect((await run(database([again, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 .*DAILY_PAYMENT_LIMIT_EXCEEDED \| signering again/m)

    const failed = closes(signing('failed', 25, { signing_started_at: minutesAgo(25) }), 20, 'rejected', 'PSU_RIGHTS_MISSING')
    expect((await run(database([failed]).db)).reported).toBe(0)

    // Nor when the person ended the second BankID.
    const left = closes(signing('left', 300, { status: 'rejected', signing_started_at: minutesAgo(25) }), 20, 'rejected', 'PAYMENT_PSU_CANCELLED')
    expect((await run(database([left]).db)).reported).toBe(0)
  })

  it('counts a signing once, by the first of its payments that the bank closed', async () => {
    const DAY = 24 * 60
    const left = closes(signing('left', 3 * DAY, { status: 'rejected', order_count: 2 }, []), 2 * DAY, 'rejected', null)
    const other = closes(signing('other', 3 * DAY, { status: 'rejected' }, []), 20, 'rejected', null)
    other.order.batch_id = 'left'
    for (const event of other.events) event.batch_id = 'left'
    const signed = signing('signed', DAY, { status: 'signed', signed_at: minutesAgo(DAY) }, [])
    expect((await run(database([signing('one', 40), signed, left, other]).db)).reported).toBe(0)

    // Started again after that one, it stopped with the next.
    Object.assign(left.row, { signing_started_at: minutesAgo(25) })
    left.events.splice(1, 0, ...adds(signing('left', 3 * DAY, {}, []), 2 * DAY + 5, 'signing', 'error', { code: 'SCA_FAILED', stage: 'signing' }).events.slice(-1))
    expect((await run(database([signing('one', 40), signed, left, other]).db)).reported).toBe(1)
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 .*signering left/m)
  })

  it('counts an expired signing pressed again whose cancel the bank did not confirm', async () => {
    const expired = signing('expired', 60, {}, [])
    expired.events = expired.events.filter(({ event_type }) => event_type !== 'released')
    adds(expired, 45, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'unreadable' })
    adds(expired, 20, 'payment', 'error', { code: 'BANK_CANCEL_NOT_CONFIRMED', reason: 'SIGNING_EXPIRED', provider_payment_id: 'pay-expired' })
    expect((await run(database([expired, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toContain('BANK_CANCEL_NOT_CONFIRMED | signering expired')
  })

  it('goes by the payments the bank closed, not by one of the same signing that it still reads', async () => {
    const half = closes(signing('half', 300, { status: 'created', order_count: 2 }, []), 20, 'rejected', 'CREDITOR_ACCOUNT_INVALID')
    const waiting = signing('waiting', 300, { status: 'created' }, [])
    waiting.order = { ...waiting.order, batch_id: 'half', status: 'submitted', provider_payment_id: 'pay-2', provider_status_at: minutesAgo(1) }
    waiting.events[0]!.batch_id = 'half'
    expect((await run(database([half, waiting, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 .*CREDITOR_ACCOUNT_INVALID \| signering half/m)
  })

  it('leaves out only the refusal that press met, not an earlier one for another reason', async () => {
    const refused = signing('refused', 100, {}, [])
    refused.events = refused.events.filter(({ event_type }) => event_type !== 'released')
    adds(refused, 100, 'signing', 'error', { code: 'SERVICE_BLOCKED', stage: 'start' })
    // The bank already had a BankID on them, which leaves no refused start behind.
    const anew = signing('anew', 20)
    adds(anew, 21, 'payment', 'recreated_after_expired_signing', { previous_batch_id: 'refused', provider_code: 'SERVICE_INVALID' })
    expect((await run(database([anew, refused]).db)).reported).toBe(1)
    expect(mailText()).toContain('SERVICE_BLOCKED | signering refused')
  })

  it('counts payments that the bank closed long after nobody could say how their BankID ended by when it closed them', async () => {
    const left = closes(adds(signing('left', 3000, {}, []), 2900, 'signing', 'error', { code: 'SIGNING_ABANDONED', bank_id: 'unreadable' }), 20, 'rejected', null)
    left.events = left.events.filter(({ event_type }) => event_type !== 'released')
    expect((await run(database([left, signing('first', 40)]).db)).reported).toBe(1)
    expect(mailText()).toMatch(/^- 2026-10-20 12:10 .*signering left/m)
  })

  it('counts a payment closed by the bank in the signing it was in, and none that a person cancelled', async () => {
    const closed = closes(signing('closed', 200, { status: 'rejected' }, []), 20, 'rejected', null)
    // In this one before it was moved to that.
    const before = signing('before', 300, { status: 'cancelled' }, [])
    before.events[0]!.payment_order_id = closed.order.id
    expect((await run(database([before, closed]).db)).reported).toBe(0)

    const cancelled = closes(signing('cancelled', 200, { status: 'created' }, []), 20, 'cancelled', 'PSU_RIGHTS_MISSING')
    cancelled.order.cancelled_by = USER
    expect((await run(database([cancelled, signing('first', 40)]).db)).reported).toBe(0)
  })

  it('counts a refusal of a payment abroad whose rate then ran out before the next press', async () => {
    const lapsed = signing('lapsed', 100, {}, [])
    lapsed.events = lapsed.events.filter(({ event_type }) => event_type !== 'released')
    adds(lapsed, 21, 'payment', 'released', { reason: 'SIGNING_EXPIRED', cancelled_payment_id: 'pay-old' })
    const anew = signing('anew', 20)
    adds(anew, 21, 'payment', 'recreated_after_expired_signing', { previous_batch_id: 'lapsed', provider_code: null })
    // Refused by nothing, it was not stopped: the press only made it anew.
    expect((await run(database([anew, lapsed]).db)).reported).toBe(0)

    adds(lapsed, 100, 'signing', 'error', { code: 'SERVICE_BLOCKED', stage: 'start' })
    lapsed.events.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
    expect((await run(database([anew, lapsed]).db)).reported).toBe(1)
  })

  it('counts payments refused in a signing that never started, not one made and left', async () => {
    const refused = signing('refused', 20, { status: 'created', provider_authorisation_id: null }, [])
    refused.order = { ...refused.order, batch_id: 'refused', status: 'rejected', provider_payment_id: 'pay-refused', provider_status_at: minutesAgo(20), provider_error_code: 'DAILY_PAYMENT_LIMIT_EXCEEDED' }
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
    const open = (minutes: number) =>
      database([signing('now', 300, { status: 'awaiting_signature', signing_started_at: minutesAgo(minutes) }, []), signing('second', 20), signing('first', 40)])
    expect((await run(open(UNANSWERED_SIGNING_MINUTES - 1).db)).reported).toBe(0)
    // By then no BankID is open. The bank just never said how it ended.
    expect((await run(open(UNANSWERED_SIGNING_MINUTES).db)).reported).toBe(1)

    const justMade = signing('made', QUIET_MINUTES - 1, { status: 'created' }, [])
    expect((await run(database([justMade, signing('second', 20), signing('first', 40)]).db)).reported).toBe(0)

    const pressedAgain = signing('second', 200, { status: 'created' }, [])
    adds(pressedAgain, QUIET_MINUTES - 1, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
    expect((await run(database([pressedAgain, signing('first', 240)]).db)).reported).toBe(0)

    const justStopped = database([signing('second', QUIET_MINUTES - 1), signing('first', 40)])
    expect((await run(justStopped.db)).reported).toBe(0)
    expect((await run(justStopped.db, new Date(NOW.getTime() + 2 * 60_000))).reported).toBe(1)
  })

  it('ends a streak told about with a signature it hears of after the mail, whenever that was made', async () => {
    const told = { stop_reported_at: minutesAgo(60) }
    const signed = (heard: number) => signing('signed', 90, { status: 'signed', signing_started_at: minutesAgo(90), signed_at: minutesAgo(heard) }, [])
    expect((await run(database([signing('new-2', 20), signing('new-1', 40), signed(55), signing('first', 100, told)]).db)).reported).toBe(1)
    expect((await run(database([signing('new-2', 20), signing('new-1', 40), signed(65), signing('first', 100, told)]).db)).reported).toBe(0)

    // Signed before the mail: what that told about is not counted again.
    expect((await run(database([signing('new', 20), signed(55), signing('second', 80), signing('first', 100, told)]).db)).reported).toBe(0)

    // Signed after the mail and before they stopped, though heard of after them.
    const late = signing('late', 50, { status: 'signed', signing_started_at: minutesAgo(50), signed_at: minutesAgo(16) }, [])
    expect((await run(database([signing('new-2', 20), signing('new-1', 40), late, signing('first', 100, told)]).db)).reported).toBe(1)
  })

  it('looks no further back than ninety days', async () => {
    const DAY = 24 * 60
    expect((await run(database([signing('new', 20), signing('old', 90 * DAY + 1)]).db)).reported).toBe(0)
    expect((await run(database([signing('new', 20), signing('old', 90 * DAY - 1)]).db)).reported).toBe(1)
  })

  it('leaves old history alone', async () => {
    const old = REPORT_WINDOW_HOURS * 60 + 1
    const { db } = database([signing('left', 20, {}, ['SIGNING_ABANDONED']), signing('second', old), signing('first', old + 20)])
    expect(await run(db)).toEqual({ considered: 1, reported: 0, deferred: 0, errors: 0 })
  })

  it('tells of a signing left for days once the bank refuses it again', async () => {
    const left = signing('left', 3000, { status: 'created', total_amount: LARGE_SIGNING_SEK }, [])
    adds(left, 20, 'signing', 'error', { code: 'FORMAT_ERROR', stage: 'start' })
    expect((await run(database([left]).db)).reported).toBe(1)
  })

  it('sends nothing when another run claims the streak first', async () => {
    const { db, rowOf } = database([signing('second', 20), signing('first', 40)])
    const others = minutesAgo(0)
    // Between this run's reads and its claim.
    db.setTable('companies', () => {
      rowOf('first').stop_reported_at = others
      return { data: { name: 'Bygg & Co AB' } }
    })

    expect(await run(db)).toEqual({ considered: 1, reported: 0, deferred: 0, errors: 0 })
    expect(sendEmail).not.toHaveBeenCalled()
    expect(rowOf('first').stop_reported_at).toBe(others)
  })

  it('leaves the companies it has no time for to the next run', async () => {
    const { db, reportedAt } = database([signing('second', 20), signing('first', 40)])
    const spent = runBudget(Date.now() - 1000, 0)
    expect(await reportStoppedSignings(db.supabase as unknown as SupabaseClient, log, NOW, spent)).toEqual({ considered: 1, reported: 0, deferred: 1, errors: 0 })
    expect(reportedAt('first')).toBeNull()
  })

  it('reads the newest first and no more than one run can take, however much a company has made', async () => {
    // As many signings as are read of one company, and one stopped before them.
    const { db } = database([signing('oldest', 400), ...Array.from({ length: 200 }, (_, n) => signing(`new-${n}`, 20 + n))])
    expect((await run(db)).reported).toBe(1)
    expect(mailText()).toContain('stoppats 200 gånger')
    expect(mailText()).not.toContain('signering oldest')

    // As many events as are read of a day, all after the last of another company: the runs before this one read that.
    sendEmail.mockClear()
    const busy = signing('busy', 20)
    for (let n = 0; n < 5_000; n += 1) adds(busy, 20, 'payment', 'error', { code: 'BANK_CANCEL_NOT_CONFIRMED' })
    const early = { company_id: 'company-2' }
    expect((await run(database([busy, signing('early-2', 600, early), signing('early-1', 640, early)]).db)).considered).toBe(1)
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
    db.setTable('companies', [{ data: null, error: { message: 'timeout' } }, { data: { name: 'Nästa AB' } }])

    expect(await run(db)).toEqual({ considered: 2, reported: 1, deferred: 0, errors: 1 })
    expect(sendEmail.mock.calls[0]![0].subject).toContain('Nästa AB')

    // Signings that cannot be read are an error, not a company without any.
    db.setTable('payment_order_batches', { data: null, error: { message: 'timeout' } })
    expect(await run(db)).toEqual({ considered: 2, reported: 0, deferred: 0, errors: 2 })
  })
})
