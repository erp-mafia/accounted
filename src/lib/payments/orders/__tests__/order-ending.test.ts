import { describe, expect, it } from 'vitest'
import { createRowsMockSupabase } from '@/tests/helpers'
import sv from '@/messages/sv.json'
import en from '@/messages/en.json'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { PERMANENT_SIGNING_FAILURES } from '../failed-payment-reason'
import { paymentOrderEndings, signingFailureCode, type PaymentOrderCancelledBy } from '../order-ending'

/**
 * Each case is a history as the code that moves payments writes it. The mock
 * applies the reads' filters to whole rows, so an event the reads leave out is
 * not seen here either.
 */
interface Event {
  company_id?: string
  payment_order_id: string | null
  batch_id: string | null
  event_type: string
  to_status: string | null
  detail: Record<string, unknown>
  occurred_at: string
}

const t = (hhmm: string) => `2026-12-20T${hhmm}:00+00:00`

/** An event of the order itself. */
const own = (event_type: string, at: string, rest: Partial<Event> = {}): Event => ({ payment_order_id: 'o1', batch_id: null, to_status: null, detail: {}, ...rest, event_type, occurred_at: t(at) })
/** An event of a signing: it names no order. */
const ofSigning = (event_type: string, at: string, detail: Record<string, unknown>, batch_id = 'b1'): Event => ({ payment_order_id: null, batch_id, event_type, to_status: null, detail, occurred_at: t(at) })

const sent = (at: string, batch_id = 'b1') => own('submitted', at, { batch_id, to_status: 'submitted' })
const signedAgain = (at: string, batch_id: string) => own('rebatched', at, { batch_id })
const signedAgainHere = (at: string) => own('rebatched', at, { batch_id: 'b1', detail: { same_signing: true } })
const personAsked = (at: string) => own('cancel_requested', at)
const askedForClosedInvoice = (at: string) => own('cancel_requested', at, { batch_id: 'b1', detail: { source: 'invoice_closed', answer: 'too_late' } })
/** The bank did not confirm a cancel: with a reason and the signing when Accounted asked for it by stopping one, with neither after a person's. */
const notConfirmed = (at: string, reason?: string, batch_id = 'b1') => own('error', at, { batch_id: reason ? batch_id : null, detail: { code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'not_cancelled', ...(reason ? { reason } : {}) } })
const letGo = (at: string, reason: string, batch_id = 'b1') => own('released', at, { batch_id, to_status: 'approved', detail: { reason } })
const cancelledHere = (at: string, detail: Record<string, unknown> = {}) => own('cancelled', at, { to_status: 'cancelled', detail })
const bankMoved = (at: string, to_status: string, messages?: readonly string[]) => own('status_changed', at, { to_status, detail: messages ? { messages } : {} })
const bankIdStarted = (at: string, batch_id?: string) => ofSigning('signing_started', at, { method: 'qr' }, batch_id)
const bankIdFailed = (at: string, code = 'SCA_FAILED', batch_id?: string) => ofSigning('error', at, { code, stage: 'signing' }, batch_id)
const startRefused = (at: string, code: string) => ofSigning('error', at, { code, stage: 'start' })
const secondBankIdFailed = (at: string, code: string) => ofSigning('error', at, { code, stage: 'second_signature' })
/** The status sync gave up on a BankID the bank had not ended after an hour. */
const givenUp = (at: string, bank_id: 'pending' | 'unreadable' = 'pending') => ofSigning('error', at, { code: 'SIGNING_ABANDONED', bank_id })

async function endingOf(status: string, history: readonly Event[]) {
  const { supabase } = createRowsMockSupabase({
    payment_order_events: history.map((event, i) => ({ id: `e${String(i).padStart(5, '0')}`, company_id: 'company-1', ...event })),
  })
  return (await paymentOrderEndings(supabase as never, 'company-1', [{ id: 'o1', status }])).get('o1') ?? null
}

type Case = [name: string, history: Event[], cancelledBy: PaymentOrderCancelledBy | null, failure: [code: string, at: string] | null]

const answer = (cancelled_by: PaymentOrderCancelledBy | null, failure: Case[3]) =>
  cancelled_by || failure ? { cancelled_by, last_signing_failure: failure && { code: failure[0], at: t(failure[1]) } } : null

describe('who cancelled a cancelled payment, and how its latest BankID ended', () => {
  it.each<Case>([
    // CANC is the bank's answer to this cancel too. The failed BankID belongs to the earlier signing.
    ['a person, while the BankID of a new signing waited',
      [sent('13:47'), bankIdStarted('13:47'), bankIdFailed('13:50'), letGo('13:51', 'SCA_FAILED'), sent('14:54', 'b2'), bankIdStarted('14:55', 'b2'), personAsked('14:56'), cancelledHere('14:57', { provider_payment_id: 'p2' })],
      'person', null],
    ['a person, after a BankID that ended unsigned',
      [sent('13:47'), bankIdStarted('13:47'), bankIdFailed('13:50'), letGo('13:51', 'SCA_FAILED'), cancelledHere('14:10')],
      'person', ['SCA_FAILED', '13:50']],
    // The BankID a person's cancel left open ends unsigned because of it, whether the bank confirmed the cancel or not.
    ['a person, the BankID ending unsigned after their cancel',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), cancelledHere('14:02'), bankIdFailed('14:05')],
      'person', null],
    ['a person, the BankID ending unsigned before the bank confirmed their cancel',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), bankIdFailed('14:03'), cancelledHere('14:04')],
      'person', null],
    ['a person, though Accounted asked the bank again when the BankID had ended',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), notConfirmed('14:02'), bankIdFailed('14:05'), notConfirmed('14:06', 'SCA_FAILED'), bankMoved('14:20', 'cancelled')],
      'person', null],
    // Signed again over the same bank payment: the cancel the bank had not confirmed is still what closed it.
    ['a person, the payment put in a new signing before the bank carried their cancel out',
      [sent('14:00'), personAsked('14:02'), notConfirmed('14:02'), signedAgain('14:10', 'b2'), bankMoved('14:20', 'cancelled')],
      'person', null],
    ['a person, asking twice, the BankID left open by the first having ended unsigned between',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), notConfirmed('14:02'), bankIdFailed('14:05'), notConfirmed('14:06', 'SCA_FAILED'), personAsked('14:30'), cancelledHere('14:30')],
      'person', null],
    ['a person, the bank having refused to start the BankID they tried after asking',
      [sent('14:00'), bankIdStarted('14:01'), givenUp('15:10'), personAsked('15:20'), notConfirmed('15:20'), startRefused('15:30', 'DEBTOR_ACCOUNT_INVALID'), bankMoved('15:40', 'cancelled')],
      'person', ['DEBTOR_ACCOUNT_INVALID', '15:30']],
    // The bank had not answered the cancel when the payment was seen signed: it confirmed it, and the order had moved on.
    ['a person, the payment seen signed before the bank answered their cancel',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), bankMoved('14:03', 'accepted'), bankMoved('14:20', 'cancelled')],
      'person', null],
    ['a person, before the other payments of the signing got their second signature',
      [sent('14:00'), bankIdStarted('14:01'), bankMoved('14:03', 'awaiting_second_signer'), personAsked('14:30'), cancelledHere('14:30'), bankIdStarted('15:00'), secondBankIdFailed('15:02', 'SIGNING_SESSION_EXPIRED')],
      'person', null],
    ['a person, who asked once the payment was signed',
      [sent('14:00'), bankIdStarted('14:01'), bankMoved('14:03', 'accepted'), personAsked('15:00'), notConfirmed('15:00'), bankMoved('15:20', 'cancelled')],
      'person', null],
    ['at the bank, nobody here having asked', [sent('14:00'), bankMoved('14:20', 'cancelled')], 'at_bank', null],
    ['at the bank, Accounted having asked for another payment of the signing',
      [sent('14:00'), { ...notConfirmed('14:06', 'PSU_RIGHTS_MISSING'), payment_order_id: 'o2' }, bankMoved('14:20', 'cancelled')],
      'at_bank', null],
    ['at the bank, a person having cancelled an earlier payment of the order',
      [sent('13:00'), personAsked('13:05'), letGo('13:06', 'SCA_FAILED'), sent('14:00', 'b2'), bankMoved('14:20', 'cancelled')],
      'at_bank', null],
    // What was asked before the payment was signed stopped nothing: the bank took the payment.
    ['at the bank, a person having asked before it was signed',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), notConfirmed('14:02'), bankMoved('14:03', 'accepted'), bankMoved('18:00', 'cancelled')],
      'at_bank', null],
    ['at the bank, a person having got no answer to their cancel and signed it after all',
      [sent('14:00'), personAsked('14:02'), bankIdStarted('14:10'), bankMoved('14:11', 'accepted'), bankMoved('18:00', 'cancelled')],
      'at_bank', null],
    ['at the bank, a person having asked before the first of two signatures',
      [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), notConfirmed('14:02'), bankMoved('14:03', 'awaiting_second_signer'), bankMoved('18:00', 'cancelled')],
      'at_bank', null],
    ['at the bank, before the BankID was seen to end unsigned',
      [sent('14:00'), bankIdStarted('14:01'), bankMoved('14:04', 'cancelled'), bankIdFailed('14:05', 'SIGNING_SESSION_PSU_CANCELLED')],
      'at_bank', ['SIGNING_SESSION_PSU_CANCELLED', '14:05']],
    ['at the bank, before the other payments of the signing got their second signature',
      [sent('14:00'), bankIdStarted('14:01'), bankMoved('14:03', 'awaiting_second_signer'), bankMoved('14:30', 'cancelled'), bankIdStarted('15:00'), secondBankIdFailed('15:02', 'SIGNING_SESSION_EXPIRED')],
      'at_bank', null],
    ['Accounted, the invoice having closed', [sent('14:00'), askedForClosedInvoice('14:05'), bankMoved('14:20', 'cancelled')], 'accounted', null],
    ['Accounted, stopping the signing its BankID ended unsigned in',
      [sent('14:00'), bankIdStarted('14:01'), bankIdFailed('14:05'), notConfirmed('14:06', 'SCA_FAILED'), bankMoved('14:20', 'cancelled')],
      'accounted', ['SCA_FAILED', '14:05']],
    // They went on to sign the payment after all, and it is the new BankID that ended unsigned.
    ['Accounted, a person having asked before the BankID that ended unsigned',
      [sent('14:00'), personAsked('14:02'), notConfirmed('14:02'), signedAgain('14:10', 'b2'), bankIdStarted('14:10', 'b2'), bankIdFailed('14:12', 'SIGNING_SESSION_EXPIRED', 'b2'), notConfirmed('14:12', 'SIGNING_SESSION_EXPIRED', 'b2'), bankMoved('14:20', 'cancelled')],
      'accounted', ['SIGNING_SESSION_EXPIRED', '14:12']],
    // Here the bank refused for good to start the new one: only the stop of the signing has its code.
    ['Accounted, stopping the signing the bank refused for good to start after a person had asked',
      [sent('14:00'), startRefused('14:01', 'DEBTOR_ACCOUNT_INVALID'), personAsked('14:02'), notConfirmed('14:02'), notConfirmed('14:10', 'PSU_RIGHTS_MISSING'), bankMoved('14:20', 'cancelled')],
      'accounted', ['PSU_RIGHTS_MISSING', '14:10']],
  ])('%s', async (_name, history, cancelledBy, failure) => {
    expect(await endingOf('cancelled', history)).toEqual(answer(cancelledBy, failure))
  })

  // release_payment_order writes both in one transaction: the same time, in any order.
  it.each([['released first', false], ['cancelled first', true]])('the bank refused for good to start BankID, and the invoice was paid meanwhile: %s', async (_name, reversed) => {
    const together = [letGo('14:01', 'PSU_RIGHTS_MISSING'), cancelledHere('14:01', { reason: 'invoice_paid' })]
    expect(await endingOf('cancelled', [sent('14:00'), ...(reversed ? together.reverse() : together)])).toEqual(answer('accounted', ['PSU_RIGHTS_MISSING', '14:01']))
  })

  // The bank refused one payment of a signing, so the BankID failed and Accounted asked for the cancel of them all.
  // The refused one keeps the bank's reason when it is closed, and that is why it ended, whoever asked.
  it.each([
    ['refused, Accounted having asked', [], ['FORMAT_ERROR'], 'at_bank', ['PAYMENT_FAILED', '14:04']],
    ['refused, a person having asked', [personAsked('14:03')], ['CREDITOR_ACCOUNT_FLAGGED', 'CREDITOR_ACCOUNT_INVALID'], 'at_bank', ['PAYMENT_FAILED', '14:04']],
    // The other payments of that signing: a warning, or how the signing ended, refuses none of them.
    ['with a warning, Accounted having asked', [], ['CREDITOR_ACCOUNT_FLAGGED'], 'accounted', ['PAYMENT_FAILED', '14:04']],
    ['for how the signing ended, a person having asked', [personAsked('14:03')], ['PAYMENT_FAILED'], 'person', null],
  ] as const)('a payment the bank closed %s', async (_name, asked, messages, cancelledBy, failure) => {
    const history = [sent('14:00'), bankIdStarted('14:01'), ...asked, bankIdFailed('14:04', 'PAYMENT_FAILED'), notConfirmed('14:05', 'PAYMENT_FAILED'), bankMoved('14:10', 'cancelled', messages)]
    expect(await endingOf('cancelled', history)).toEqual(answer(cancelledBy, failure && [...failure]))
  })

  it.each([
    [{ reason: 'invoice_paid' }, 'accounted'],
    [{ reason: 'invoice_missing' }, 'accounted'],
    [{ reason: 'amount_exceeds_remaining' }, 'accounted'],
    [{ reason: 'salary_run_recalled' }, 'accounted'],
    [{ reason: 'earlier_pay_answered' }, 'accounted'],
    [{ replaced_by_new_draft: true }, 'accounted'],
    [{ reason: 'UNSIGNED_AT_BANK_NOT_CANCELLABLE', released_unsigned: true }, 'person'],
    [{ resolution: 'not_at_bank', by: 'person' }, 'person'],
    [{}, 'person'],
  ] as const)('a cancel made here with %o was made by %s', async (detail, expected) => {
    expect(await endingOf('cancelled', [cancelledHere('10:00', detail)])).toEqual({ cancelled_by: expected, last_signing_failure: null })
  })
})

describe('how the latest BankID of a payment that is not cancelled ended', () => {
  it.each<[...Case, status: string]>([
    ['the bank gave no reason', [sent('13:47'), bankIdStarted('13:47'), bankIdFailed('13:50'), letGo('13:51', 'SCA_FAILED')], null, ['SCA_FAILED', '13:50'], 'approved'],
    ['a new BankID has started', [sent('13:47'), startRefused('13:48', 'DEBTOR_ACCOUNT_INVALID'), bankIdStarted('13:49')], null, null, 'awaiting_signature'],
    ['it was put in a new signing', [sent('13:40'), bankIdFailed('13:50'), signedAgain('14:00', 'b2')], null, null, 'submitted'],
    // A restart the bank never answered started no BankID, so there is nothing newer to tell.
    ['a restart of the same signing started a BankID', [sent('13:40'), bankIdFailed('13:50'), signedAgainHere('14:00'), bankIdStarted('14:00')], null, null, 'submitted'],
    ['not when that restart started none', [sent('13:40'), bankIdFailed('13:50'), signedAgainHere('14:00')], null, ['SCA_FAILED', '13:50'], 'submitted'],
    ['a person asked for its cancel, and it still stands', [sent('14:00'), bankIdStarted('14:01'), personAsked('14:02'), notConfirmed('14:02'), bankIdFailed('14:05')], null, ['SCA_FAILED', '14:05'], 'submitted'],
    ['nobody finished it', [sent('14:00'), bankIdStarted('14:01'), givenUp('15:10')], null, ['SIGNING_ABANDONED', '15:10'], 'submitted'],
    // Not read is not known: somebody may have signed.
    ['it could not be read', [sent('14:00'), bankIdStarted('14:01'), givenUp('15:10', 'unreadable')], null, null, 'submitted'],
    ['it was signed after all', [sent('14:00'), bankIdStarted('14:01'), givenUp('15:10'), bankMoved('15:20', 'awaiting_second_signer')], null, null, 'awaiting_second_signer'],
    ['the second signatory\'s ended unsigned', [sent('14:00'), bankIdStarted('14:01'), bankMoved('14:03', 'awaiting_second_signer'), bankIdStarted('15:00'), secondBankIdFailed('15:02', 'SIGNING_SESSION_EXPIRED')], null, ['SIGNING_SESSION_EXPIRED', '15:02'], 'awaiting_second_signer'],
    ['the bank refused to start it, twice', [sent('14:00'), startRefused('14:01', 'DEBTOR_ACCOUNT_INVALID'), startRefused('14:05', 'DEBTOR_ACCOUNT_INVALID')], null, ['DEBTOR_ACCOUNT_INVALID', '14:05'], 'submitted'],
    // The signing is stopped at once, and only its orders carry the code.
    ['the bank refused for good to start it', [sent('14:00'), letGo('14:01', 'PSU_RIGHTS_MISSING')], null, ['PSU_RIGHTS_MISSING', '14:01'], 'approved'],
    ['the bank takes no payments from the account', [sent('14:00'), letGo('14:01', 'DEBTOR_ACCOUNT_INVALID')], null, ['DEBTOR_ACCOUNT_INVALID', '14:01'], 'approved'],
    ['the bank refused for good to start it and kept the payment', [sent('14:00'), notConfirmed('14:01', 'PSU_RIGHTS_MISSING')], null, ['PSU_RIGHTS_MISSING', '14:01'], 'submitted'],
    ['it was put in a new signing after the bank refused for good to start it', [sent('14:00'), notConfirmed('14:01', 'PSU_RIGHTS_MISSING'), signedAgain('14:10', 'b2')], null, null, 'submitted'],
    ['it was sent to the bank anew after the bank refused for good to start it', [sent('14:00'), letGo('14:01', 'PSU_RIGHTS_MISSING'), sent('15:00', 'b2')], null, null, 'submitted'],
    ['it failed for good', [sent('14:00'), bankIdStarted('14:01'), bankIdFailed('14:02', 'KYC_INVALID'), letGo('14:03', 'KYC_INVALID')], null, ['KYC_INVALID', '14:02'], 'approved'],
    ['none was started, the signing being stopped', [sent('14:00'), letGo('14:01', 'SIGNING_STOPPED')], null, null, 'approved'],
  ])('%s', async (_name, history, cancelledBy, failure, status) => {
    expect(await endingOf(status, history)).toEqual(answer(cancelledBy, failure))
  })
})

describe('the reads', () => {
  it('reads no history for orders whose answer is on the row', async () => {
    const { supabase, findCalls } = createRowsMockSupabase({ payment_order_events: [] })
    const statuses = ['executed', 'accepted', 'rejected', 'failed']

    const endings = await paymentOrderEndings(supabase as never, 'company-1', statuses.map((status) => ({ id: status, status })))

    expect(endings.size).toBe(0)
    expect(findCalls('payment_order_events', 'select')).toEqual([])
  })

  it('reads a long list a slice of ids at a time, so they fit in the query string', async () => {
    const orders = Array.from({ length: ID_READ_CHUNK + 50 }, (_, i) => ({ id: `o${i}`, status: 'cancelled' }))
    const events = orders.flatMap(({ id }) => [
      { id: `${id}-1`, company_id: 'company-1', ...sent('10:00', `signing-${id}`), payment_order_id: id },
      { id: `${id}-2`, company_id: 'company-1', ...bankIdFailed('10:05', 'SCA_FAILED', `signing-${id}`) },
      { id: `${id}-3`, company_id: 'company-1', ...cancelledHere('11:00'), payment_order_id: id },
    ])
    const { supabase, findCalls } = createRowsMockSupabase({ payment_order_events: events })

    const endings = await paymentOrderEndings(supabase as never, 'company-1', orders)

    const slices = findCalls('payment_order_events', 'in').filter(([column]) => column !== 'event_type').map(([column, ids]) => [column, (ids as string[]).length])
    expect(slices).toEqual([['payment_order_id', ID_READ_CHUNK], ['payment_order_id', 50], ['batch_id', ID_READ_CHUNK], ['batch_id', 50]])
    expect([...endings.values()]).toEqual(orders.map(() => ({ cancelled_by: 'person', last_signing_failure: { code: 'SCA_FAILED', at: t('10:05') } })))
  })

  it('reads a long history past the 1000 rows of one answer, in this company only', async () => {
    const asked = Array.from({ length: 1000 }, () => notConfirmed('10:00', 'SCA_FAILED'))
    const elsewhere = [personAsked('10:30'), bankIdFailed('10:30')].map((event) => ({ ...event, company_id: 'company-2' }))

    expect(await endingOf('cancelled', [sent('09:00'), ...asked, ...elsewhere, bankMoved('11:00', 'cancelled')])).toEqual({ cancelled_by: 'accounted', last_signing_failure: null })
  })
})

describe('signingFailureCode', () => {
  it.each([
    [{ code: 'SCA_FAILED', stage: 'signing' }, 'SCA_FAILED'],
    [{ code: 'SIGNING_SESSION_PSU_CANCELLED', stage: 'second_signature' }, 'SIGNING_SESSION_PSU_CANCELLED'],
    [{ code: 'DEBTOR_ACCOUNT_INVALID', stage: 'start' }, 'DEBTOR_ACCOUNT_INVALID'],
    // Accounted's own: it ended the signing because a payment in it moved while BankID started.
    [{ code: 'ORDER_MOVED_DURING_SIGNING_START', stage: 'start' }, 'ORDER_MOVED_DURING_SIGNING_START'],
    // The status sync, when the bank said that the BankID failed: as the signing poll would have it.
    [{ code: 'SIGNING_ABANDONED', provider_code: 'SIGNING_SESSION_EXPIRED' }, 'SIGNING_SESSION_EXPIRED'],
    [{ code: 'SIGNING_ABANDONED', provider_code: null }, 'SCA_FAILED'],
    [{ code: 'SIGNING_ABANDONED', bank_id: 'pending' }, 'SIGNING_ABANDONED'],
    // Prose where the code should be may name a person: it is not given on.
    [{ code: 'Avbruten av Anna Andersson', stage: 'signing' }, 'SCA_FAILED'],
    [{ code: 'SIGNING_ABANDONED', provider_code: 'Avbruten av Anna Andersson' }, 'SCA_FAILED'],
    // Not how a BankID ended: a restart the bank refused, a payment it refused, an unconfirmed cancel.
    [{ code: 'PAYMENT_SIGNING_NOT_REPEATABLE', stage: 'restart' }, null],
    [{ code: 'FORMAT_ERROR', stage: 'payment_refused' }, null],
    [{ code: 'BANK_CANCEL_NOT_CONFIRMED', answer: 'no_answer' }, null],
  ] as const)('%o reads as %s', (detail, expected) => {
    expect(signingFailureCode(detail)).toBe(expected)
  })
})

describe('the lines on Betalningar', () => {
  // The page builds these keys from the answer, so a missing text would show the key, or a bare code.
  it.each([
    'cancelled_by_person',
    'cancelled_by_at_bank',
    'cancelled_by_accounted',
    'signing_failure_SIGNING_ABANDONED',
    'signing_failure_ORDER_MOVED_DURING_SIGNING_START',
    ...[...PERMANENT_SIGNING_FAILURES].map((code) => `provider_${code}`),
  ])('%s is in sv and en', (key) => {
    for (const messages of [sv, en]) expect((messages.bank_payments as Record<string, string>)[key]).toBeTruthy()
  })
})
