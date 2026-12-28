import { describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { mayPaySkatteverket } from '@/lib/bookkeeping/skatteverket-payment'
import { UNANSWERED_SIGNING_MINUTES, type NotFoundAtBankFields } from '../status'
import {
  isSkattekontoPaymentUnderway,
  readSkattekontoBankRows,
  SKATTEKONTO_CREDIT_WINDOW_DAYS,
  skattekontoBankRowCovers,
  skattekontoDuplicateRank,
  skattekontoPaymentsCovering,
  type SkattekontoCredit,
  type SkattekontoPaymentOrderCover,
  type SkattekontoPaymentSigning,
} from '../skattekonto-underway'

const FETCHED = Date.parse('2026-10-16T05:00:00Z')
const NOW = Date.parse('2026-10-16T10:00:00Z')
const minutesBefore = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString()

/** The bank has never lost it. */
const FOUND = { provider_payment_id: null, provider_status_at: null, provider_not_found_at: null }

/** What orders that all go out in time cover: the statuses, the signing and the deposits alone decide. */
function covering(
  orders: Array<Omit<SkattekontoPaymentOrderCover, 'requested_execution_date' | keyof NotFoundAtBankFields> & Pick<NotFoundAtBankFields, 'status'> & Partial<NotFoundAtBankFields>>,
  fetchedAtMs: number | null,
  nowMs: number,
  credits?: readonly SkattekontoCredit[] | null,
): number {
  return skattekontoPaymentsCovering(
    orders.map((order) => ({ ...FOUND, ...order, requested_execution_date: '2026-09-01' })),
    '2026-12-14',
    fetchedAtMs,
    nowMs,
    credits,
  )
}

/** A signing nobody finished, started `minutes` before NOW. */
const openSigning = (minutes: number) => ({ status: 'awaiting_signature', signing_started_at: minutesBefore(minutes) })

describe('skattekontoPaymentsCovering', () => {
  it('counts orders on their way and executed ones the saldo cannot show yet, never a draft', () => {
    const orders = [
      { amount: '1000.10', status: 'approved', executed_at: null, signing: null },
      { amount: 200, status: 'awaiting_signature', executed_at: null, signing: openSigning(5) },
      { amount: 300, status: 'executed', executed_at: '2026-10-16T08:00:00Z', signing: null }, // after the fetch: counts
      { amount: 400, status: 'executed', executed_at: '2026-10-15T08:00:00Z', signing: null }, // before the fetch: already in the saldo
      { amount: 500, status: 'draft', executed_at: null, signing: null },
    ]
    expect(covering(orders, FETCHED, NOW)).toBe(1500.1)
  })

  it('without a snapshot counts only the orders on their way', () => {
    const orders = [
      { amount: 100, status: 'accepted', executed_at: null, signing: null },
      { amount: 300, status: 'executed', executed_at: '2026-10-16T08:00:00Z', signing: null },
    ]
    expect(covering(orders, null, NOW)).toBe(100)
    expect(covering([], FETCHED, NOW)).toBe(0)
  })

  describe('a payment waiting for its BankID (crm#1721)', () => {
    const waiting = (signing: { status: string; signing_started_at: string | null } | null) => [
      { amount: 5000, status: 'awaiting_signature', executed_at: null, signing },
    ]

    it('counts while its signing can still finish', () => {
      expect(covering(waiting(openSigning(1)), FETCHED, NOW)).toBe(5000)
      expect(covering(waiting(openSigning(UNANSWERED_SIGNING_MINUTES - 1)), FETCHED, NOW)).toBe(5000)
    })

    it('stops counting once its signing started UNANSWERED_SIGNING_MINUTES ago, so the shortfall shows again', () => {
      expect(covering(waiting(openSigning(UNANSWERED_SIGNING_MINUTES)), FETCHED, NOW)).toBe(0)
      // Eight days on, as the reported payment stood.
      expect(covering(waiting(openSigning(8 * 24 * 60)), FETCHED, NOW)).toBe(0)
    })

    it('reads the signing the same whether the embed comes back as an object or a one-row array', () => {
      const asArray = [{ amount: 5000, status: 'awaiting_signature', executed_at: null, signing: [openSigning(1)] }]
      expect(covering(asArray, FETCHED, NOW)).toBe(5000)
      const staleArray = [{ amount: 5000, status: 'awaiting_signature', executed_at: null, signing: [openSigning(UNANSWERED_SIGNING_MINUTES)] }]
      expect(covering(staleArray, FETCHED, NOW)).toBe(0)
      expect(covering([{ amount: 5000, status: 'awaiting_signature', executed_at: null, signing: [] }], FETCHED, NOW)).toBe(0)
    })

    it('counts nothing when no signing of it is known to have started', () => {
      expect(covering(waiting(null), FETCHED, NOW)).toBe(0)
      expect(covering(waiting({ status: 'awaiting_signature', signing_started_at: null }), FETCHED, NOW)).toBe(0)
      expect(covering(waiting({ status: 'created', signing_started_at: 'not a date' }), FETCHED, NOW)).toBe(0)
    })

    it('lets a read that saw the signing finish win at any age: signed while the bank confirms it, or moved on', () => {
      const old = minutesBefore(8 * 24 * 60)
      // The BankID finalised and the bank still answers RCVD (isBankConfirming).
      expect(covering(waiting({ status: 'signed', signing_started_at: old }), FETCHED, NOW)).toBe(5000)
      expect(covering(waiting({ status: 'awaiting_second_signer', signing_started_at: old }), FETCHED, NOW)).toBe(5000)
      // A read moved the order on: its old signing no longer matters.
      const read = [
        { amount: 5000, status: 'accepted', executed_at: null, signing: openSigning(8 * 24 * 60) },
        { amount: 700, status: 'awaiting_second_signer', executed_at: null, signing: openSigning(8 * 24 * 60) },
        { amount: 300, status: 'executed', executed_at: '2026-10-16T08:00:00Z', signing: openSigning(8 * 24 * 60) },
      ]
      expect(covering(read, FETCHED, NOW)).toBe(6000)
    })

    it('measures the window from the signing start alone: every later run whose read failed finds the same start and the same answer', () => {
      const order = { ...FOUND, status: 'awaiting_signature', requested_execution_date: '2026-10-16', signing: openSigning(UNANSWERED_SIGNING_MINUTES - 10) }
      // A failed read writes nothing, so each run past the start sees this same row.
      const runs = [0, 5, 9, 10, 15, 60, 24 * 60].map((minutesLater) => isSkattekontoPaymentUnderway(order, NOW + minutesLater * 60_000))
      expect(runs).toEqual([true, true, true, false, false, false, false])
    })
  })

  describe('a payment a stopped signing kept at the bank unsigned', () => {
    // The case: the BankID ended unsigned, the bank did not confirm the cancel
    // the stop asked for, so the order stays submitted with its payment id in a
    // failed signing (isKeptInStoppedSigning), days after it was made.
    const stopped = { status: 'failed', signing_started_at: minutesBefore(8 * 24 * 60) }
    const kept = {
      ...FOUND,
      amount: '7500.00',
      requested_execution_date: '2026-10-09',
      status: 'submitted',
      executed_at: null,
      provider_payment_id: 'pay-1',
      outcome_unknown_at: null,
      batch_id: 'signing-1',
      signing: stopped,
    }

    it('covers nothing: nothing signs it any more and the bank pays nothing unsigned, so the shortfall shows again', () => {
      expect(isSkattekontoPaymentUnderway(kept, NOW)).toBe(false)
      expect(covering([kept], FETCHED, NOW)).toBe(0)
      expect(covering([{ ...kept, signing: [stopped] }], FETCHED, NOW)).toBe(0)
      expect(covering([kept], null, NOW)).toBe(0)
    })

    it('covers its amount once the bank does not find it: it has probably left, whatever its signing says', () => {
      const lost = { ...kept, provider_status_at: '2026-10-08T06:00:00Z', provider_not_found_at: '2026-10-08T07:00:00Z' }
      const covers = (order: typeof lost) => skattekontoPaymentsCovering([order], '2026-12-14', FETCHED, NOW)
      expect(isSkattekontoPaymentUnderway(lost, NOW)).toBe(true)
      expect(covers(lost)).toBe(7500)
      // The bank answered about it since: the answer decides again.
      expect(covers({ ...lost, provider_status_at: '2026-10-08T08:00:00Z' })).toBe(0)
    })

    it('covers its amount when it may be signed all the same, for as long as one the bank does not find does', () => {
      const beside = (overrides: Partial<SkattekontoPaymentOrderCover> = {}) => isSkattekontoPaymentUnderway({ ...kept, maybe_signed: true, ...overrides }, NOW)
      expect(beside()).toBe(true)
      expect(beside({ requested_execution_date: '2026-10-06' })).toBe(false)
      expect(beside({ status: 'draft' })).toBe(false)
    })

    it.each(['submitted', 'accepted'])('no longer covers it once the saldo must show a payment of its day, %s as far as we know', (status) => {
      const lost = { ...kept, status, provider_status_at: '2026-10-05T06:00:00Z', provider_not_found_at: '2026-10-05T07:00:00Z' }
      const paidOn = (day: string) => isSkattekontoPaymentUnderway({ ...lost, requested_execution_date: day }, NOW)
      expect(SKATTEKONTO_CREDIT_WINDOW_DAYS).toBe(10)
      expect(paidOn('2026-10-07')).toBe(true)
      expect(paidOn('2026-10-06')).toBe(false)
    })

    it('leaves every other payment of a stopped signing as it counts today', () => {
      // Not at the bank yet, or its create's answer lost (settled with Hantera): not the kept reading.
      expect(covering([{ ...kept, provider_payment_id: null }], FETCHED, NOW)).toBe(7500)
      expect(covering([{ ...kept, outcome_unknown_at: '2026-10-09T09:00:00Z' }], FETCHED, NOW)).toBe(7500)
      // A status the bank gives later moves it on: then it pays, and counts.
      expect(covering([{ ...kept, status: 'accepted' }], FETCHED, NOW)).toBe(7500)
      expect(covering([{ ...kept, status: 'executed', executed_at: '2026-10-16T08:00:00Z' }], FETCHED, NOW)).toBe(7500)
    })
  })
})

describe('skattekontoPaymentsCovering: a payment at the bank unsigned with nobody in its signing', () => {
  // Betalningar offers Signera igen on it (isSignableAgain), and nothing else
  // asks anyone to: the order is submitted, its payment received at the bank
  // (RCVD), its signing created.
  const unsigned = (signing: Omit<SkattekontoPaymentSigning, 'status'>, overrides: Partial<SkattekontoPaymentOrderCover> = {}) => ({
    amount: '7500.00',
    status: 'submitted',
    executed_at: null,
    provider_payment_id: 'pay-1',
    outcome_unknown_at: null,
    batch_id: 'signing-1',
    signing: { status: 'created', ...signing },
    ...overrides,
  })
  /** The bank refused the start, so no BankID of the signing ever began. */
  const neverStarted = (minutes: number) => ({ signing_started_at: null, created_at: minutesBefore(minutes) })
  /** Its BankID began and the bank never said how it ended: the status sync put the payment back to submitted. */
  const neverAnswered = (minutes: number) => ({ signing_started_at: minutesBefore(minutes), created_at: minutesBefore(minutes + 1) })

  it.each([
    ['the bank refused to start its BankID', neverStarted],
    ['the bank never said how its BankID ended', neverAnswered],
  ])('covers nothing once the signing is UNANSWERED_SIGNING_MINUTES old, so the shortfall shows again (%s)', (_why, made) => {
    expect(covering([unsigned(made(UNANSWERED_SIGNING_MINUTES - 1))], FETCHED, NOW)).toBe(7500)
    expect(covering([unsigned(made(UNANSWERED_SIGNING_MINUTES))], FETCHED, NOW)).toBe(0)
    // The day after, as the reported payments stood.
    expect(covering([unsigned(made(18 * 60))], FETCHED, NOW)).toBe(0)
    expect(covering([unsigned(made(18 * 60))], null, NOW)).toBe(0)
    expect(covering([unsigned(made(18 * 60), { signing: [{ status: 'created', ...made(18 * 60) }] })], FETCHED, NOW)).toBe(0)
  })

  it('counts again while a new BankID of it is open, and once it is signed', () => {
    const again = (status: string, signingStatus: string) =>
      unsigned(neverStarted(18 * 60), { status, signing: { status: signingStatus, signing_started_at: minutesBefore(1), created_at: minutesBefore(18 * 60) } })
    expect(covering([again('awaiting_signature', 'awaiting_signature')], FETCHED, NOW)).toBe(7500)
    expect(covering([again('awaiting_signature', 'signed')], FETCHED, NOW)).toBe(7500)
    expect(covering([again('accepted', 'signed')], FETCHED, NOW)).toBe(7500)
  })

  it('keeps counting one that is on its way to the bank, or whose answer from the bank was lost, whatever its age', () => {
    expect(covering([unsigned(neverStarted(18 * 60), { provider_payment_id: null })], FETCHED, NOW)).toBe(7500)
    expect(covering([unsigned(neverStarted(18 * 60), { outcome_unknown_at: minutesBefore(18 * 60) })], FETCHED, NOW)).toBe(7500)
  })
})

describe('skattekontoPaymentsCovering: the day a payment goes out', () => {
  // Monday 14 December is the due date; the charge of 18 January is the next.
  const DUE = '2026-12-14'
  const THURSDAY_BEFORE = Date.parse('2026-12-10T13:00:00Z')
  const payment = (day: string, overrides: Partial<SkattekontoPaymentOrderCover> = {}): SkattekontoPaymentOrderCover[] => [
    { ...FOUND, amount: '1800.00', status: 'accepted', requested_execution_date: day, executed_at: null, signing: null, ...overrides },
  ]

  it('covers a charge due on that day or later, never one due before it', () => {
    expect(skattekontoPaymentsCovering(payment('2026-12-11'), DUE, null, THURSDAY_BEFORE)).toBe(1800)
    expect(skattekontoPaymentsCovering(payment('2026-12-14'), DUE, null, THURSDAY_BEFORE)).toBe(1800)
    expect(skattekontoPaymentsCovering(payment('2026-12-15'), DUE, null, THURSDAY_BEFORE)).toBe(0)
    // January's payment, signed in December: it covers January's charge.
    expect(skattekontoPaymentsCovering(payment('2027-01-14'), DUE, null, THURSDAY_BEFORE)).toBe(0)
    expect(skattekontoPaymentsCovering(payment('2027-01-14'), '2027-01-18', null, THURSDAY_BEFORE)).toBe(1800)
  })

  it('counts each payment for itself', () => {
    expect(skattekontoPaymentsCovering([...payment('2026-12-11', { amount: 950 }), ...payment('2027-01-14')], DUE, null, THURSDAY_BEFORE)).toBe(950)
  })

  it('covers a charge it can no longer reach in time when a payment made now goes out no sooner', () => {
    // Made on the due date itself, it goes out on the next banking day: asking again would pay twice.
    expect(skattekontoPaymentsCovering(payment('2026-12-15'), DUE, null, Date.parse('2026-12-14T13:00:00Z'))).toBe(1800)
    expect(skattekontoPaymentsCovering(payment('2026-12-16'), DUE, null, Date.parse('2026-12-14T13:00:00Z'))).toBe(0)
  })

  it('reads a due date on a weekend as the banking day after it', () => {
    expect(skattekontoPaymentsCovering(payment('2026-12-14'), '2026-12-12', null, THURSDAY_BEFORE)).toBe(1800)
    expect(skattekontoPaymentsCovering(payment('2026-12-15'), '2026-12-12', null, THURSDAY_BEFORE)).toBe(0)
  })

  it('does not ask an executed payment for its day, nor any payment when no due date is named', () => {
    const executed = payment('2026-12-18', { status: 'executed', executed_at: '2026-12-10T12:00:00Z' })
    expect(skattekontoPaymentsCovering(executed, DUE, Date.parse('2026-12-10T08:00:00Z'), THURSDAY_BEFORE)).toBe(1800)
    expect(skattekontoPaymentsCovering(payment('2027-01-14'), null, null, THURSDAY_BEFORE)).toBe(1800)
  })
})

describe('skattekontoDuplicateRank', () => {
  it('puts a payment the bank pays first, one signed and not yet out before one executed, then one waiting for a person', () => {
    const ranked = [
      { id: 'waiting', pays: false, status: 'approved' },
      { id: 'paid', pays: true, status: 'executed' },
      { id: 'at-bank-unsigned', pays: false, status: 'submitted' },
      { id: 'signed', pays: true, status: 'accepted' },
    ].sort((a, b) => skattekontoDuplicateRank(a) - skattekontoDuplicateRank(b))
    expect(ranked.map((p) => p.id)).toEqual(['signed', 'paid', 'waiting', 'at-bank-unsigned'])
  })
})

describe('skattekontoPaymentsCovering: an executed payment Skatteverket has not booked yet', () => {
  // The case reported: the bank executed the payment at 02:46 on the 10th, the
  // saldo was fetched at 09:00 the same day and still lacked it, since
  // Skatteverket books a deposit days after the bank day.
  const EXECUTED = '2026-12-10T01:46:05Z'
  const FETCHED_AFTER = Date.parse('2026-12-10T08:00:00Z')
  const NOW_10TH = Date.parse('2026-12-10T13:00:00Z')
  const paid = [{ amount: '36012.00', status: 'executed', executed_at: EXECUTED, signing: null }]

  it('covers its amount until its deposit is booked, though it executed before the saldo was fetched', () => {
    expect(covering(paid, FETCHED_AFTER, NOW_10TH, [])).toBe(36012)
  })

  it('stops covering once Skatteverket has booked a deposit of the same amount on or after the bank day', () => {
    const booked = [{ transaktionsdatum: '2026-12-14', belopp_skatteverket: '36012.00' }]
    expect(covering(paid, FETCHED_AFTER, Date.parse('2026-12-14T12:00:00Z'), booked)).toBe(0)
  })

  it('does not take a deposit of another amount, a charge, or one booked before the bank day for it', () => {
    const other = [
      { transaktionsdatum: '2026-12-11', belopp_skatteverket: 36000 },
      { transaktionsdatum: '2026-12-11', belopp_skatteverket: -36012 },
      { transaktionsdatum: '2026-12-09', belopp_skatteverket: 36012 },
    ]
    expect(covering(paid, FETCHED_AFTER, NOW_10TH, other)).toBe(36012)
  })

  it('lets one deposit answer one payment: two of the same amount and one booked deposit leave one covering', () => {
    const two = [
      { amount: 5000, status: 'executed', executed_at: '2026-12-08T01:46:00Z', signing: null },
      { amount: 5000, status: 'executed', executed_at: '2026-12-09T01:46:00Z', signing: null },
    ]
    expect(covering(two, FETCHED_AFTER, NOW_10TH, [{ transaktionsdatum: '2026-12-09', belopp_skatteverket: 5000 }])).toBe(5000)
  })

  it(`takes it as in the saldo ${SKATTEKONTO_CREDIT_WINDOW_DAYS} days after the bank day, deposit seen or not`, () => {
    const nowLate = Date.parse(`2026-12-${10 + SKATTEKONTO_CREDIT_WINDOW_DAYS}T12:00:00Z`)
    expect(covering(paid, FETCHED_AFTER, nowLate, [])).toBe(0)
    expect(covering(paid, FETCHED_AFTER, nowLate - 24 * 3600_000, [])).toBe(36012)
  })

  it('without the booked rows counts it only when executed after the fetch, as before', () => {
    expect(covering(paid, FETCHED_AFTER, NOW_10TH)).toBe(0)
    expect(covering(paid, FETCHED_AFTER, NOW_10TH, null)).toBe(0)
    expect(covering(paid, Date.parse('2026-12-10T00:00:00Z'), NOW_10TH, null)).toBe(36012)
  })

  it('counts a payment executed after the fetch once, deposits read or not', () => {
    expect(covering(paid, Date.parse('2026-12-10T00:00:00Z'), NOW_10TH, [])).toBe(36012)
  })

  it('without a snapshot still counts no executed payment', () => {
    expect(covering(paid, null, NOW_10TH, [])).toBe(0)
  })
})

describe('two equal payments close together', () => {
  it('each find their own deposit, whatever order the deposits are read in', () => {
    const paid = (day: string) => ({ amount: 1089, status: 'executed', executed_at: `${day}T07:00:00Z`, signing: null })
    const deposits = [
      { transaktionsdatum: '2026-12-14', belopp_skatteverket: 1089 },
      { transaktionsdatum: '2026-12-09', belopp_skatteverket: 1089 },
    ]
    const now = Date.parse('2026-12-15T12:00:00Z')
    const fetched = Date.parse('2026-12-15T05:00:00Z')
    expect(covering([paid('2026-12-08'), paid('2026-12-11')], fetched, now, deposits)).toBe(0)
    expect(covering([paid('2026-12-08'), paid('2026-12-11')], fetched, now, [...deposits].reverse())).toBe(0)
  })
})

describe('skattekontoBankRowCovers: a payment made outside the app', () => {
  const row = (date: string, amount: number, over: Record<string, unknown> = {}) => ({
    date,
    value_date: null,
    amount,
    merchant_name: null,
    original_description: 'OCR 1234567890',
    description: 'OCR 1234567890',
    counterparty_account: '5050-1055',
    ...over,
  })
  const order = (over: Partial<SkattekontoPaymentOrderCover>): SkattekontoPaymentOrderCover => ({
    ...FOUND,
    amount: '5000.00',
    status: 'executed',
    requested_execution_date: '2026-12-09',
    executed_at: '2026-12-09T08:00:00Z',
    signing: null,
    ...over,
  })
  const now = Date.parse('2026-12-11T12:00:00Z')

  it('covers its amount from its bank day until Skatteverket books the deposit', () => {
    const covers = skattekontoBankRowCovers([row('2026-12-10', -36012)], [], now, null)
    const fetched = Date.parse('2026-12-11T05:00:00Z')
    const covered = (credits: SkattekontoCredit[]) => skattekontoPaymentsCovering(covers, null, fetched, now, credits)
    expect(covered([])).toBe(36012)
    expect(covered([{ transaktionsdatum: '2026-12-11', belopp_skatteverket: '36012.00' }])).toBe(0)
    // The same on the day it left the bank, whatever hour the saldo was fetched.
    const sameDay = (credits: SkattekontoCredit[]) =>
      skattekontoPaymentsCovering(covers, null, Date.parse('2026-12-10T05:00:00Z'), Date.parse('2026-12-10T12:00:00Z'), credits)
    expect(sameDay([])).toBe(36012)
    expect(sameDay([{ transaktionsdatum: '2026-12-10', belopp_skatteverket: 36012 }])).toBe(0)
  })

  it('is told by Skatteverket\'s name or its bankgiro, and never by money in', () => {
    const covers = skattekontoBankRowCovers(
      [
        row('2026-12-10', -900, { counterparty_account: '123-4567', description: 'Kortköp', original_description: 'Kortköp' }),
        row('2026-12-10', 800, { description: 'SKATTEVERKET' }),
        row('2026-12-10', -700, { counterparty_account: null, description: 'SKATTEVERKET' }),
      ],
      [],
      now,
      null,
    )
    expect(covers.map((c) => c.amount)).toEqual([700])
  })

  it("is told by the company's own OCR when the row says nothing else", () => {
    const text = { counterparty_account: null, description: '1655446688087', original_description: '1655446688087' }
    const rows = [row('2026-12-10', -700, text)]
    expect(skattekontoBankRowCovers(rows, [], now, '1655446688087').map((c) => c.amount)).toEqual([700])
    expect(skattekontoBankRowCovers(rows, [], now, '1655771133592')).toEqual([])
    expect(skattekontoBankRowCovers(rows, [], now, null)).toEqual([])
  })

  it('adds nothing for the bank row of the app\'s own order, executed or still on its way', () => {
    const rows = [row('2026-12-10', -5000), row('2026-12-11', -5000)]
    // The first row is the order's own; the second is another payment.
    expect(skattekontoBankRowCovers(rows, [order({})], now, null).map((c) => c.requested_execution_date)).toEqual(['2026-12-11'])
    expect(skattekontoBankRowCovers([rows[0]!], [order({ status: 'accepted', executed_at: null, requested_execution_date: '2026-12-10' })], now, null)).toEqual([])
    // Another amount, or another week, is another payment.
    expect(skattekontoBankRowCovers([row('2026-12-10', -5001), row('2026-12-13', -5000)], [order({})], now, null)).toHaveLength(2)
  })

  it('knows the order\'s row by the day the bank was asked to pay, however late the app saw it paid', () => {
    const seenLate = order({ requested_execution_date: '2026-12-10', executed_at: '2026-12-15T08:00:00Z' })
    expect(skattekontoBankRowCovers([row('2026-12-10', -5000)], [seenLate], now, null)).toEqual([])
    // The bank paid a few days after the day asked for, or booked it later with the right value date.
    expect(skattekontoBankRowCovers([row('2026-12-13', -5000)], [seenLate], now, null)).toEqual([])
    expect(skattekontoBankRowCovers([row('2026-12-14', -5000, { value_date: '2026-12-11' })], [seenLate], now, null)).toEqual([])
    // Days before the day asked for, it is another payment.
    expect(skattekontoBankRowCovers([row('2026-12-07', -5000)], [seenLate], now, null)).toHaveLength(1)
  })

  it('pairs two equal payments whatever order they are read in', () => {
    const first = order({ requested_execution_date: '2026-12-08', executed_at: '2026-12-08T08:00:00Z' })
    const second = order({ requested_execution_date: '2026-12-11', executed_at: '2026-12-11T08:00:00Z' })
    const rows = [row('2026-12-10', -5000), row('2026-12-12', -5000)]
    expect(skattekontoBankRowCovers(rows, [first, second], now, null)).toEqual([])
    expect(skattekontoBankRowCovers(rows, [second, first], now, null)).toEqual([])
  })

  it('tells a payment made in the bank from an equal one made here days later', () => {
    const here = order({ requested_execution_date: '2026-12-10', executed_at: '2026-12-10T08:00:00Z' })
    for (const day of ['2026-12-07', '2026-12-09', '2026-12-11']) {
      const rows = [row(day, -5000), row('2026-12-10', -5000)].sort((a, b) => a.date.localeCompare(b.date))
      expect(skattekontoBankRowCovers(rows, [here], now, null).map((c) => c.requested_execution_date), day).toEqual([day])
    }
  })

  it('counts the payment made instead of an order whose BankID nobody finished', () => {
    const unfinished = (minutes: number) =>
      order({
        status: 'awaiting_signature',
        executed_at: null,
        requested_execution_date: '2026-12-10',
        signing: { status: 'awaiting_signature', signing_started_at: new Date(now - minutes * 60_000).toISOString() },
      })
    expect(skattekontoBankRowCovers([row('2026-12-10', -5000)], [unfinished(UNANSWERED_SIGNING_MINUTES + 1)], now, null)).toHaveLength(1)
    // While the signing can still finish, the row may be its own.
    expect(skattekontoBankRowCovers([row('2026-12-10', -5000)], [unfinished(1)], now, null)).toEqual([])
  })

  it('reads the company\'s SEK rows out, booked or not but never ignored, as far back as a deposit may be missing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: [row('2026-12-14', -100), row('2026-12-10', -36012)] })
    // Read newest first, so that the cap would leave out the oldest; answered earliest first.
    const read = await readSkattekontoBankRows(supabase as never, 'company-1', '2026-12-17', '1655446688087')
    expect(read.map((r) => r.date)).toEqual(['2026-12-10', '2026-12-14'])
    expect(findCalls('transactions', 'order')[0]).toEqual(['date', { ascending: false }])
    expect(findCalls('transactions', 'limit')).toEqual([[500]])
    expect(findCalls('transactions', 'eq')).toEqual([['company_id', 'company-1'], ['currency', 'SEK'], ['is_ignored', false]])
    expect(findCalls('transactions', 'lt')).toEqual([['amount', 0]])
    expect(findCalls('transactions', 'gte')).toEqual([['date', '2026-12-07']])
    expect(findCalls('transactions', 'lte')).toEqual([['date', '2026-12-17']])
    // Only rows that may pay Skatteverket leave the database.
    expect(findCalls('transactions', 'or')).toEqual([[mayPaySkatteverket('1655446688087')]])

    enqueue({ data: null, error: { message: 'timeout' } })
    await expect(readSkattekontoBankRows(supabase as never, 'company-1', '2026-12-17', null)).rejects.toBeDefined()
  })
})
