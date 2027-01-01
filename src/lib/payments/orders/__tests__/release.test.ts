import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, type TableMockResolver } from '@/tests/helpers'
import type { ProviderPaymentState } from '@/lib/payments/initiation/provider'
import { cancelAndRelease, followPayment } from '../release'
import type { PaymentOrderBatchRow, PaymentOrderRow } from '../types'
import { batch, eventsTable, fakeProvider, holdSigning, order, rowsTable, waitingOrder, type HistoryEvent } from './fixtures'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
const actor = { userId: null, log: log as never }
/** The clock stands still: the cases are made when the file is read, and one that runs seconds later has not aged. */
const NOW = Date.parse('2026-12-29T12:00:00Z')
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.clearAllMocks()
  db = createTableMockSupabase()
})
afterEach(() => vi.useRealTimers())

const RCVD: ProviderPaymentState = { providerStatus: 'RCVD', status: 'submitted', messages: [] }
const PDNG: ProviderPaymentState = { providerStatus: 'PDNG', status: 'submitted', messages: [] }
const CANC: ProviderPaymentState = { providerStatus: 'CANC', status: 'cancelled', messages: [] }
const RJCT: ProviderPaymentState = { providerStatus: 'RJCT', status: 'rejected', messages: [] }
const ACTC: ProviderPaymentState = { providerStatus: 'ACTC', status: 'accepted', messages: [] }
/** As the adapter reads a refusal with a reason (connect.ts). */
const rejectedFor = (code: string): ProviderPaymentState => ({ ...RJCT, messages: [code], refusalCode: code })

/** The person cancelled in the BankID app, one of the codes that say how a BankID ended. */
const CANCELLED = 'SIGNING_SESSION_PSU_CANCELLED'
/** A signing-level error: how its BankID ended, by default with the bank's word that it failed. */
const ended = (code: string, minutes: number, stage = 'signing'): HistoryEvent => ({ event_type: 'error', payment_order_id: null, detail: { code, stage }, occurred_at: ago(minutes) })
/** The cancel of o1's payment that the bank did not confirm, when its signing stopped, and what it answered instead. */
const kept = (reason: string, minutes: number, answer = 'not_cancelled', provider_status: string | null = 'RCVD'): HistoryEvent => ({
  event_type: 'error', provider_status, detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', provider_payment_id: 'pay-1', reason, answer }, occurred_at: ago(minutes),
})
const stopped = (code: string, minutes: number, stage?: string): HistoryEvent[] => [ended(code, minutes, stage), kept(code, minutes)]
const sent = (minutes: number): HistoryEvent => ({ event_type: 'submitted', occurred_at: ago(minutes) })
/** Put in this signing with its payment, out of another. */
const movedFrom = (from_batch_id: string, minutes: number): HistoryEvent => ({ event_type: 'rebatched', detail: { from_batch_id }, occurred_at: ago(minutes) })
const askedToCancel = (minutes: number, detail: Record<string, unknown> = {}): HistoryEvent => ({ event_type: 'cancel_requested', batch_id: null, detail, occurred_at: ago(minutes) })
/** A person's cancel of o1's payment that the bank did not confirm (lifecycle.ts): it names neither the signing nor a reason. */
const askedInVain = (minutes: number, answer: string, provider_status: string): HistoryEvent[] => [
  askedToCancel(minutes),
  { event_type: 'error', batch_id: null, provider_status, detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', provider_payment_id: 'pay-1', answer }, occurred_at: ago(minutes) },
]
/** The status sync asked about the BankID after its person had left, and this is the bank's code for it. */
const toldLater = (provider_code: string | null, minutes: number): HistoryEvent[] => [
  { event_type: 'error', payment_order_id: null, detail: { code: 'SIGNING_ABANDONED', provider_code }, occurred_at: ago(minutes) },
  kept('SIGNING_ABANDONED', minutes),
]

/** The status sync gave up on a BankID nobody told it the end of, and somebody asked for it to be signed again. */
const neverHeardOf = (bank_id: 'pending' | 'unreadable'): HistoryEvent[] => [
  { event_type: 'error', payment_order_id: null, detail: { code: 'SIGNING_ABANDONED', bank_id }, occurred_at: ago(600) },
  kept('SIGNING_EXPIRED', 500, 'too_late'),
]
const TAX: Partial<PaymentOrderRow> = { purpose: 'skattekonto', supplier_invoice_id: null }
const MANUAL: Partial<PaymentOrderRow> = { purpose: 'manual', supplier_invoice_id: null }
/** An order of the company changed by hand or, for the tax account, by more tax added to its day (create_skattekonto_payment_order). */
const edited = (payment_order_id: string, reason: string, minutes: number): HistoryEvent => ({ event_type: 'edited', payment_order_id, batch_id: null, detail: { reason }, occurred_at: ago(minutes) })
/** Refused before its BankID, that long ago: no event says when it stopped, and its row has been written since (the mail to support, stop_reported_at). */
const refusedAtStart = (minutes: number): Partial<PaymentOrderBatchRow> => ({ signing_started_at: null, created_at: ago(minutes + 1), updated_at: ago(1) })
/** A signing whose BankID was started just before an hour ago. */
const AN_HOUR_AGO: Partial<PaymentOrderBatchRow> = { signing_started_at: ago(61) }

interface Case {
  when: string
  bank: ProviderPaymentState
  history: HistoryEvent[]
  signing?: Partial<PaymentOrderBatchRow>
  order?: Partial<PaymentOrderRow>
  /** Other payments of the company, made as many minutes ago. */
  others?: Array<Partial<PaymentOrderRow> & { made: number }>
}

/** o1 stands submitted with its payment in a signing that stopped, and the bank says where the payment is. */
async function read({ bank, history, signing, order: own, others = [] }: Omit<Case, 'when'>) {
  const events = eventsTable(history)
  const before = events.rows.length
  db.setTable('payment_order_events', events.answer)
  const o1 = waitingOrder('o1', 1, own)
  const rest = others.map(({ made, ...row }, i) => order(`other-${i}`, { ...own, created_at: ago(made), ...row }))
  holdSigning(db, batch({ status: 'failed', signing_target: 'payment', order_count: 1, signing_started_at: ago(5), updated_at: ago(5), ...signing }), [o1, ...rest], events.rows)
  const status = await followPayment(db.supabase as never, actor, { ...o1 }, bank)
  const releases = db.findCalls('rpc:release_payment_order', 'rpc').map(([args]) => args as Record<string, unknown>)
  return { o1, status, releases, written: events.rows.slice(before) as Array<HistoryEvent> }
}

describe('followPayment, of a payment that a stopped signing kept', () => {
  it.each<Case & { reason: string }>([
    { when: 'the bank has rejected it', bank: RJCT, history: stopped(CANCELLED, 3), reason: CANCELLED },
    { when: 'the bank has cancelled it', bank: CANC, history: stopped('DAILY_PAYMENT_LIMIT_EXCEEDED', 3), reason: 'DAILY_PAYMENT_LIMIT_EXCEEDED' },
    { when: 'the bank has rejected it with how its signing failed', bank: rejectedFor('SIGNING_SESSION_EXPIRED'), history: stopped('SIGNING_SESSION_EXPIRED', 3), reason: 'SIGNING_SESSION_EXPIRED' },
    { when: 'the bank has rejected it with the same word that its signing failed with, which says nothing of either', bank: rejectedFor('BANK_SERVICE_UNAVAILABLE'), history: stopped('BANK_SERVICE_UNAVAILABLE', 3), reason: 'BANK_SERVICE_UNAVAILABLE' },
    { when: 'the bank has rejected it, a moment after a stop without a reason', bank: RJCT, history: stopped('RAW', 0.5), reason: 'RAW' },
    { when: 'the bank has rejected it because the person cancelled', bank: rejectedFor('PAYMENT_PSU_CANCELLED'), history: stopped('SCA_FAILED', 1), reason: 'SCA_FAILED' },
    { when: 'the bank has rejected it, though nobody knows how its BankID ended', bank: RJCT, history: neverHeardOf('unreadable'), signing: { signing_started_at: ago(700) }, reason: 'SIGNING_EXPIRED' },
    { when: 'the bank holds it unsigned and the person cancelled the BankID', bank: RCVD, history: stopped(CANCELLED, 0), reason: CANCELLED },
    { when: 'the bank holds it as pending and the BankID ran out', bank: PDNG, history: stopped('AUTHENTICATION_SESSION_EXPIRED', 0), reason: 'AUTHENTICATION_SESSION_EXPIRED' },
    { when: 'the bank holds it unsigned and will not let the person sign', bank: RCVD, history: stopped('PSU_RIGHTS_MISSING', 0), reason: 'PSU_RIGHTS_MISSING' },
    { when: 'the bank holds it unsigned and takes no payments from its account', bank: RCVD, history: stopped('DEBTOR_ACCOUNT_INVALID', 0), reason: 'DEBTOR_ACCOUNT_INVALID' },
    { when: 'the bank holds it unsigned and lets the person sign nothing from here', bank: RCVD, history: stopped('PSU_OPEN_BANKING_RIGHTS_MISSING', 0), reason: 'PSU_OPEN_BANKING_RIGHTS_MISSING' },
    { when: 'the bank said that the BankID failed and gave no reason within two minutes', bank: RCVD, history: stopped('SCA_FAILED', 2), reason: 'SCA_FAILED' },
    { when: 'the status sync recorded that the BankID failed', bank: RCVD, history: toldLater(CANCELLED, 1), reason: 'SIGNING_ABANDONED' },
    { when: 'the status sync recorded that the BankID failed, without a code', bank: RCVD, history: toldLater(null, 3), reason: 'SIGNING_ABANDONED' },
    { when: 'no BankID of it was ever started', bank: RCVD, history: [kept('KYC_INVALID', 0)], signing: { signing_started_at: null }, reason: 'KYC_INVALID' },
    {
      when: 'only a payment made before it came from another signing',
      bank: RCVD,
      history: [sent(60), movedFrom('batch-0', 50), sent(10), ...stopped(CANCELLED, 0)],
      reason: CANCELLED,
    },
    { when: 'a person asked to cancel it before they signed it again', bank: RCVD, history: [sent(60), askedToCancel(50), { event_type: 'rebatched', detail: { same_signing: true }, occurred_at: ago(5) }, ...stopped(CANCELLED, 1)], reason: CANCELLED },
    { when: 'Accounted asked to cancel it for a closed invoice, which the database reads again', bank: RCVD, history: [sent(60), ...stopped(CANCELLED, 40), askedToCancel(20, { source: 'invoice_closed' })], signing: { signing_started_at: ago(45) }, reason: CANCELLED },
    { when: 'it pays tax and stopped less than a day ago', bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: TAX, reason: CANCELLED },
    {
      when: 'it is a manual payment, and one made before its BankID has been signed since: that one was ordered beside it',
      bank: RCVD,
      history: stopped(CANCELLED, 60),
      signing: AN_HOUR_AGO,
      order: MANUAL,
      others: [{ made: 62, status: 'accepted', submitted_at: ago(30), signed_at: ago(29) }],
      reason: CANCELLED,
    },
    {
      when: 'it pays tax, and what was made since then pays something else or came to nothing',
      bank: RCVD,
      history: stopped(CANCELLED, 60),
      signing: AN_HOUR_AGO,
      order: TAX,
      others: [{ made: 62 }, { made: 59, status: 'cancelled' }, { made: 58, status: 'rejected' }, { made: 57, purpose: 'supplier_invoice' }, { made: 56, company_id: 'company-2' }],
      reason: CANCELLED,
    },
    { when: 'it is a manual payment, and another was made to somebody else', bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: MANUAL, others: [{ made: 5, payee_bankgiro: '53016226' }], reason: CANCELLED },
    { when: 'it pays an invoice, whatever else is paid to the same account', bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, others: [{ made: 5 }], reason: CANCELLED },
    {
      when: 'it pays tax, and an older payment was only added to before its BankID, or moved to another day since',
      bank: RCVD,
      history: [edited('other-0', 'amount_added', 90), edited('other-0', 'date', 30), { ...edited('other-0', 'amount_added', 30), company_id: 'company-2' }, ...stopped(CANCELLED, 60)],
      signing: AN_HOUR_AGO,
      order: TAX,
      others: [{ made: 600 }],
      reason: CANCELLED,
    },
    { when: 'it was refused before its BankID less than a day ago', bank: CANC, history: [kept('PSU_RIGHTS_MISSING', 23 * 60)], signing: refusedAtStart(23 * 60), reason: 'PSU_RIGHTS_MISSING' },
    { when: 'the call that stopped its signing never got to ask the bank to cancel it', bank: RCVD, history: [ended(CANCELLED, 5)], signing: { signing_started_at: ago(6) }, reason: CANCELLED },
    {
      when: 'the bank took no other BankID on it an hour ago, and had refused one more than a day before that',
      bank: CANC,
      history: [ended('BANK_SERVICE_UNAVAILABLE', 26 * 60, 'start'), ended('PAYMENT_SIGNING_NOT_REPEATABLE', 60, 'restart')],
      signing: { signing_started_at: ago(30 * 60), created_at: ago(30 * 60) },
      reason: 'BANK_SERVICE_UNAVAILABLE',
    },
    { when: 'the bank took no other BankID on it an hour ago, in a signing made long before', bank: CANC, history: [ended('PAYMENT_SIGNING_NOT_REPEATABLE', 60, 'restart')], signing: { signing_started_at: ago(30 * 60), created_at: ago(30 * 60) }, reason: 'SIGNING_STOPPED' },
  ])('sends the order back to be signed when $when', async ({ reason, ...given }) => {
    const { o1, status, releases } = await read(given)

    expect(status).toBe('approved')
    expect(releases).toEqual([expect.objectContaining({ p_order_id: 'o1', p_batch_id: 'batch-1', p_provider_payment_id: 'pay-1', p_provider_status: given.bank.providerStatus, p_reason: reason, p_user_id: null })])
    expect(o1).toMatchObject({ status: 'approved', batch_id: null, provider_payment_id: null })
  })

  it.each<Case>([
    ...['RAW', 'HTTP_404', '400', 'FORMAT_ERROR', 'BANK_SERVICE_UNAVAILABLE', 'AUTHENTICATION_SESSION_ONGOING', 'KYC_INVALID', 'PSU_CREDENTIALS_INVALID'].map((code) => ({
      when: `what the bank answered about its BankID says nothing of how that ended (${code})`,
      bank: RCVD,
      history: stopped(code, 60),
      signing: AN_HOUR_AGO,
    })),
    ...['PSU_RIGHTS_MISSING', 'PSU_OPEN_BANKING_RIGHTS_MISSING', 'DEBTOR_ACCOUNT_INVALID', 'KYC_INVALID', '400'].map((code) => ({
      when: `the bank refused the status sync's question about its BankID, which may be signed (${code})`,
      bank: RCVD,
      history: toldLater(code, 60),
      signing: { signing_started_at: ago(80) },
    })),
    { when: 'its BankID could not be read', bank: RCVD, history: neverHeardOf('unreadable'), signing: { signing_started_at: ago(700) } },
    { when: "its BankID never ended by the bank's word", bank: RCVD, history: neverHeardOf('pending'), signing: { signing_started_at: ago(700) } },
    {
      when: 'only another company, another signing or a payment has a BankID that ended in its history',
      bank: RCVD,
      history: [{ ...ended(CANCELLED, 3), company_id: 'company-2' }, { ...ended(CANCELLED, 3), batch_id: 'batch-0' }, { ...ended(CANCELLED, 3), payment_order_id: 'o1' }, kept(CANCELLED, 3)],
    },
    { when: 'nobody followed its BankID', bank: RCVD, history: stopped('ORDER_MOVED_DURING_SIGNING_START', 60, 'start'), signing: { signing_started_at: ago(60) } },
    { when: 'the bank refused a later start for good, and never said how the BankID before it ended', bank: RCVD, history: stopped('PSU_RIGHTS_MISSING', 60, 'start'), signing: AN_HOUR_AGO },
    { when: 'the bank would start no second BankID on it', bank: RCVD, history: [ended('PAYMENT_SIGNING_NOT_REPEATABLE', 60, 'restart')], signing: { signing_started_at: null } },
    { when: 'only a BankID before the last start failed', bank: RCVD, history: [ended(CANCELLED, 20), ...stopped('ORDER_MOVED_DURING_SIGNING_START', 10, 'start')], signing: { signing_started_at: ago(10) } },
    {
      when: 'its BankID may still be signed, though the reason of the stop was read on another payment',
      bank: RCVD,
      history: [...stopped('UNEXPECTED_ERROR', 10, 'start'), { ...ended('PSU_RIGHTS_MISSING', 9), detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing', read_from: 'payment' } }],
      signing: { signing_started_at: ago(10) },
    },
    { when: 'the bank gave no reason for the stop, less than two minutes ago', bank: RCVD, history: stopped('SCA_FAILED', 1.9) },
    { when: 'it came from another signing, whose BankID may have signed it', bank: RCVD, history: [sent(90), movedFrom('batch-0', 62), ...stopped(CANCELLED, 60)], signing: AN_HOUR_AGO },
    { when: 'a person asked to cancel it, and nobody knows how its BankID ended', bank: RCVD, history: [sent(700), ...neverHeardOf('unreadable'), askedToCancel(5)], signing: { signing_started_at: ago(700) } },
    { when: 'the call that stopped its signing has yet to ask the bank to cancel it', bank: RCVD, history: [ended(CANCELLED, 4.9)] },
    { when: 'that call has yet to write in its history that it stopped, long after it was made', bank: RCVD, history: [], signing: { signing_started_at: null, created_at: ago(60), updated_at: ago(4.9) } },
    { when: 'that call has yet to do so, and only a person asked before it, in vain', bank: RCVD, history: [sent(60), ...askedInVain(2, 'too_late', 'RCVD'), ended(CANCELLED, 1)] },
    { when: 'that call has yet to write what the bank, which cancelled it, answered', bank: CANC, history: [ended(CANCELLED, 1)] },
    { when: 'the bank only repeats what it answered a cancel with that it wants signed', bank: ACTC, history: [ended(CANCELLED, 1), kept(CANCELLED, 1, 'needs_authorisation', 'ACTC')] },
    { when: 'it only repeats what it answered a person with, and nobody knows how the BankID ended', bank: ACTC, history: [sent(700), ...neverHeardOf('unreadable'), ...askedInVain(5, 'needs_authorisation', 'ACTC')], signing: { signing_started_at: ago(700) } },
    { when: 'it may be repeating that answer, which is yet to be written', bank: ACTC, history: [ended(CANCELLED, 1)] },
    { when: 'it may be repeating that answer, which never arrived', bank: ACTC, history: [ended(CANCELLED, 3), kept(CANCELLED, 3, 'no_answer', null)] },
    { when: 'the bank has validated a payment it held unsigned when it wanted the cancel signed', bank: ACTC, history: [ended(CANCELLED, 3), kept(CANCELLED, 3, 'needs_authorisation')] },
    { when: 'the bank has validated a payment no BankID was started for', bank: ACTC, history: [kept('KYC_INVALID', 3)], signing: { signing_started_at: null } },
    { when: 'it stopped more than a day ago: it may have been paid another way', bank: RCVD, history: stopped(CANCELLED, 24 * 60 + 1), signing: { signing_started_at: ago(24 * 60 + 2) } },
    { when: 'it pays tax, and another payment to the tax account was made since it stopped', bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: TAX, others: [{ made: 59, status: 'draft' }] },
    { when: 'it is a manual payment, and another was made to the same account since it stopped', bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: MANUAL, others: [{ made: 59, status: 'executed' }] },
    { when: 'it is a manual payment made again before the bank was asked, and answered that its BankID had ended', bank: RCVD, history: toldLater(CANCELLED, 3), signing: { signing_started_at: ago(25) }, order: MANUAL, others: [{ made: 10, status: 'accepted' }] },
    { when: 'it pays tax, and more tax was added to another day before the bank was asked', bank: RCVD, history: [...toldLater(CANCELLED, 3), edited('other-0', 'amount_added', 10)], signing: { signing_started_at: ago(25) }, order: TAX, others: [{ made: 600 }] },
    { when: 'it is a manual payment that was refused before its BankID, and made again since', bank: RCVD, history: [kept('PSU_RIGHTS_MISSING', 60)], signing: refusedAtStart(60), order: MANUAL, others: [{ made: 30 }] },
    { when: 'it pays tax, and more tax was added since to a payment for another day, made long before', bank: RCVD, history: [...stopped(CANCELLED, 60), edited('other-0', 'amount_added', 30)], signing: AN_HOUR_AGO, order: TAX, others: [{ made: 600 }] },
    { when: 'its signing has not stopped: Signera igen signs it', bank: RCVD, history: stopped(CANCELLED, 3), signing: { status: 'created' } },
    { when: 'its signing was signed', bank: RCVD, history: stopped(CANCELLED, 3), signing: { signed_at: ago(4) } },
  ])('leaves it with its payment, and with what the bank last said of it, when $when', async (given) => {
    const { o1, status, releases } = await read(given)

    expect(status).toBe('submitted')
    expect(releases).toEqual([])
    expect(o1).toMatchObject({ status: 'submitted', batch_id: 'batch-1', provider_payment_id: 'pay-1', provider_status: given.bank.providerStatus, provider_status_at: ago(0) })
  })

  it('finds the one made in its place among more payments than one answer of the database holds', async () => {
    const others = Array.from({ length: 1001 }, (_, i) => ({ made: 59, payee_bankgiro: i === 1000 ? '50501055' : '53016226' }))
    const given = { bank: RCVD, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: MANUAL }

    expect((await read({ ...given, others })).status).toBe('submitted')
    expect((await read({ ...given, others: others.slice(0, 1000) })).status).toBe('approved')
  })

  it('asks for the ones that more tax was added to once each, no more at a time than an address holds', async () => {
    const others = Array.from({ length: 150 }, (_, i) => ({ made: 600, status: i === 149 ? ('draft' as const) : ('cancelled' as const) }))
    const added = [40, 20].flatMap((minutes) => others.map((_, i) => edited(`other-${i}`, 'amount_added', minutes)))
    const given = { bank: RCVD, history: [...stopped(CANCELLED, 60), ...added], signing: AN_HOUR_AGO, order: TAX }

    expect((await read({ ...given, others })).status).toBe('submitted')

    const asked = db.findCalls('payment_orders', 'in').map(([, ids]) => ids as string[])
    expect(asked.map((ids) => ids.length)).toEqual([100, 50])
    expect(new Set(asked.flat()).size).toBe(150)
  })

  it.each<Case & { to: PaymentOrderRow['status']; code?: string }>([
    { when: 'it refused what is in the payment', bank: rejectedFor('CREDITOR_ACCOUNT_INVALID'), history: stopped('RAW', 3), to: 'rejected', code: 'CREDITOR_ACCOUNT_INVALID' },
    { when: 'it ended the payment for a reason of its own', bank: rejectedFor('OCR_REF_INVALID'), history: stopped('RAW', 3), to: 'rejected', code: 'OCR_REF_INVALID' },
    { when: 'a person had asked to cancel it', bank: CANC, history: [sent(60), askedToCancel(5), ...stopped(CANCELLED, 3)], to: 'cancelled' },
    { when: 'Accounted had asked to cancel it for a closed invoice', bank: CANC, history: [...stopped(CANCELLED, 40), askedToCancel(20, { source: 'invoice_closed' })], to: 'cancelled' },
    { when: 'it stopped more than a day ago', bank: RJCT, history: stopped(CANCELLED, 24 * 60 + 1), to: 'rejected' },
    { when: 'it was refused before its BankID more than a day ago', bank: CANC, history: [kept('PSU_RIGHTS_MISSING', 24 * 60 + 1)], signing: refusedAtStart(24 * 60 + 1), to: 'cancelled' },
    {
      when: 'it is a manual payment whose signing the bank took no other BankID on, and it was made again since',
      bank: CANC,
      history: [ended('PAYMENT_SIGNING_NOT_REPEATABLE', 60, 'restart')],
      signing: { signing_started_at: ago(90), created_at: ago(90) },
      order: MANUAL,
      others: [{ made: 30 }],
      to: 'cancelled',
    },
    { when: "its signing is not the company's", bank: RJCT, history: stopped(CANCELLED, 1), signing: { company_id: 'company-2' }, to: 'rejected' },
    { when: 'it pays tax and has been paid again since', bank: RJCT, history: stopped(CANCELLED, 60), signing: AN_HOUR_AGO, order: TAX, others: [{ made: 59 }], to: 'rejected' },
    { when: 'it accepted the payment after all', bank: { providerStatus: 'ACSP', status: 'accepted', messages: [] }, history: stopped(CANCELLED, 3), to: 'accepted' },
    { when: 'it pays a payment whose cancel it wanted signed', bank: { providerStatus: 'ACSP', status: 'accepted', messages: [] }, history: [ended(CANCELLED, 3), kept(CANCELLED, 3, 'needs_authorisation', 'ACTC')], to: 'accepted' },
    { when: 'it was too late to cancel the payment, which it has validated', bank: ACTC, history: [ended(CANCELLED, 3), kept(CANCELLED, 3, 'too_late', 'ACTC')], to: 'accepted' },
    { when: 'it has validated the payment, and nobody knows how its BankID ended', bank: ACTC, history: neverHeardOf('unreadable'), signing: { signing_started_at: ago(700) }, to: 'accepted' },
    { when: 'it has validated the payment, whose BankID in an earlier signing may have signed it', bank: ACTC, history: [sent(90), movedFrom('batch-0', 62), ended(CANCELLED, 60), kept(CANCELLED, 60, 'no_answer', null)], signing: AN_HOUR_AGO, to: 'accepted' },
  ])("ends the order with the bank's answer when $when", async ({ to, code, ...given }) => {
    const { o1, status, releases } = await read(given)

    expect(status).toBe(to)
    expect(releases).toEqual([])
    expect(o1).toMatchObject({ status: to, batch_id: 'batch-1', provider_payment_id: 'pay-1', provider_error_code: code ?? null })
  })

  it('ends it as cancelled when a person asked for that, once the bank only holds it unsigned', async () => {
    const { o1, status, releases } = await read({ bank: RCVD, history: [sent(60), askedToCancel(5), ...stopped(CANCELLED, 3)] })

    expect(status).toBe('cancelled')
    expect(releases).toEqual([])
    expect(o1).toMatchObject({ status: 'cancelled', provider_status: 'RCVD', provider_payment_id: 'pay-1' })
  })

  it.each([
    ['PSU_RIGHTS_MISSING', 'PSU_RIGHTS_MISSING'],
    ['PAYMENT_PSU_CANCELLED', 'RAW'],
  ])("keeps the reason a payment carries as its signing's, once, when the bank stopped that without one (%s)", async (code, reason) => {
    const { releases, written } = await read({ bank: rejectedFor(code), history: stopped('RAW', 1) })

    expect(releases).toEqual([expect.objectContaining({ p_reason: reason })])
    const learned = expect.objectContaining({ payment_order_id: null, batch_id: 'batch-1', event_type: 'error', detail: { code, stage: 'signing', read_from: 'payment' } })
    expect(written).toEqual([learned, expect.objectContaining({ event_type: 'provider_cancelled' }), expect.objectContaining({ event_type: 'released' })])
  })

  it('keeps no code of a payment that says no more than the stop did', async () => {
    const { releases, written } = await read({ bank: rejectedFor('PAYMENT_FAILED'), history: stopped('RAW', 1) })

    expect(releases).toHaveLength(1)
    expect(written.map((event) => event.event_type)).toEqual(['provider_cancelled', 'released'])
  })

  it("lets the signing's next payment go for that reason too, within the day counted from the stop itself", async () => {
    // The first payment's reason was read 23 hours after the stop; it says why, not when.
    const history = [...stopped('RAW', 25 * 60), { ...ended('PSU_RIGHTS_MISSING', 2 * 60), detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing', read_from: 'payment' } }]
    expect(await read({ bank: rejectedFor('PSU_RIGHTS_MISSING'), history })).toMatchObject({ status: 'rejected', releases: [] })

    const sameDay = [...stopped('RAW', 3 * 60), { ...ended('PSU_RIGHTS_MISSING', 2 * 60), detail: { code: 'PSU_RIGHTS_MISSING', stage: 'signing', read_from: 'payment' } }]
    const { status, releases, written } = await read({ bank: RJCT, history: sameDay })
    expect(status).toBe('approved')
    expect(releases).toEqual([expect.objectContaining({ p_reason: 'PSU_RIGHTS_MISSING' })])
    expect(written.map((event) => event.event_type)).toEqual(['provider_cancelled', 'released'])
  })

  it('throws, and leaves the order where it is, when the release cannot be written or its history cannot be read', async () => {
    const o1 = waitingOrder('o1', 1)
    holdSigning(db, batch({ status: 'failed', signing_started_at: ago(5) }), [o1])
    db.setTable('payment_order_events', eventsTable(stopped(CANCELLED, 3)).answer)
    db.setTable('rpc:release_payment_order', { data: null, error: { message: 'connection lost' } })
    await expect(followPayment(db.supabase as never, actor, { ...o1 }, RJCT)).rejects.toThrow()

    db.setTable('payment_order_events', { data: null, error: { message: 'connection lost' } })
    await expect(followPayment(db.supabase as never, actor, { ...o1 }, RJCT)).rejects.toMatchObject({ message: 'connection lost' })
    expect(o1).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1' })
  })

  it.each<{ what: string; table: 'payment_order_batches' | 'payment_order_events' | 'payment_orders'; read: (chain: Parameters<TableMockResolver>[0]) => boolean }>([
    { what: 'its signing', table: 'payment_order_batches', read: () => true },
    { what: "its signing's own history", table: 'payment_order_events', read: (chain) => chain.some(({ method, args }) => method === 'is' && args[0] === 'payment_order_id') },
    { what: 'its own history', table: 'payment_order_events', read: (chain) => chain.some(({ method, args }) => method === 'eq' && args[0] === 'payment_order_id') },
    { what: 'what was made since', table: 'payment_orders', read: (chain) => chain.some(({ method, args }) => method === 'gt' && args[0] === 'created_at') },
    { what: 'what was added to since', table: 'payment_order_events', read: (chain) => chain.some(({ method, args }) => method === 'eq' && args[1] === 'edited') },
    { what: 'the payment that was added to', table: 'payment_orders', read: (chain) => chain.some(({ method, args }) => method === 'in' && args[0] === 'id') },
  ])('never lets it go when $what cannot be read', async ({ table, read: isRead }) => {
    const o1 = waitingOrder('o1', 1, TAX)
    const orders = [o1, order('older', { ...TAX, created_at: ago(600), status: 'cancelled' })]
    // Read in full, it goes back to be signed: the payment that was added to has been cancelled.
    const history = eventsTable([...stopped(CANCELLED, 60), edited('older', 'amount_added', 30)])
    const signing = batch({ status: 'failed', ...AN_HOUR_AGO })
    holdSigning(db, signing, orders, history.rows)
    const held = { payment_order_batches: rowsTable([signing]), payment_orders: rowsTable(orders), payment_order_events: history.answer }
    for (const name of Object.keys(held) as Array<keyof typeof held>) db.setTable(name, held[name])
    let asked = 0
    db.setTable(table, (chain) => {
      if (!isRead(chain)) return held[table](chain)
      asked += 1
      return { data: null, error: { message: 'connection lost' } }
    })

    await expect(followPayment(db.supabase as never, actor, { ...o1 }, RCVD)).rejects.toMatchObject({ message: 'connection lost' })

    expect(asked).toBe(1)
    expect(o1).toMatchObject({ status: 'submitted', provider_payment_id: 'pay-1' })
    db.setTable(table, held[table])
    expect(await followPayment(db.supabase as never, actor, { ...o1 }, RCVD)).toBe('approved')
  })
})

describe('cancelAndRelease', () => {
  it.each<[string, Partial<PaymentOrderRow>]>([
    ['has been signed', { status: 'accepted' }],
    ['is in another signing', { batch_id: 'batch-2' }],
    ['nobody knows whether the bank has', { outcome_unknown_at: ago(0) }],
  ])('asks the bank for nothing when the order, read again, %s', async (_, now) => {
    const provider = fakeProvider()
    holdSigning(db, batch(), [waitingOrder('o1', 1, now)])

    expect(await cancelAndRelease(db.supabase as never, { ...actor, companyId: waitingOrder('o1', 1).company_id }, provider, {} as never, 'batch-1', waitingOrder('o1', 1), 'SIGNING_STOPPED')).toBe('moved')
    expect(provider.cancelPayment).not.toHaveBeenCalled()
  })
})
