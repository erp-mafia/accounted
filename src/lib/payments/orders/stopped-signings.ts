/**
 * Companies whose payments keep stopping at the signing, told to the people
 * who run the service before the company has to tell them.
 *
 * A signing that ends without a signature is told to the person on screen and
 * on Betalningar, and nobody else heard of it: a company the bank refused time
 * after time was known here once it wrote in, or never, when it paid some
 * other way. Read from the history of the signings after every status sync,
 * so it holds whichever call ended them.
 *
 * Told about: a company stopped STOPS_IN_A_ROW times since it last signed, or
 * once with LARGE_SIGNING_SEK or more, unless it has signed at least half as
 * much since. What the person ended is no stop (cancelled in BankID, or left
 * until it ran out). Somebody who is still trying is left alone for
 * QUIET_MINUTES.
 *
 * Once per streak: the mail is claimed on the signing the streak began with
 * (payment_order_batches.stop_reported_at) before it goes out, so two runs
 * never both send it and a later stop finds the claim, for the HISTORY_DAYS
 * that signing is read. A signature ends the streak. A mail the provider
 * refused gives the claim back; one nobody can tell about keeps it, since a
 * second mail is worse than none.
 *
 * To the support address (lib/support.ts), except from a self-hosted
 * installation that names none of its own: the default is not its operator's.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { UNLIMITED_RUN, type RunBudget } from '@/lib/api/run-budget'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { getBranding } from '@/lib/branding/service'
import { timeOfDayStockholm, todayIsoStockholm } from '@/lib/dates/iso'
import { sendOutcome } from '@/lib/email/send-outcome'
import { getEmailService, type EmailService } from '@/lib/email/service'
import { escapeHtml, sanitizeSubjectLine } from '@/lib/email/user-text'
import { isSelfHosted } from '@/lib/env/public-flags'
import type { Logger } from '@/lib/logger'
import { sumOre } from '@/lib/money'
import { resolveMemberEmails } from '@/lib/notifications/member-email'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { getSupportRecipientEmail } from '@/lib/support'
import { chunk, formatCurrency } from '@/lib/utils'
import { BANKID_ENDED_BY_PERSON, PERMANENT_SIGNING_FAILURES, REASON_CODE } from './failed-payment-reason'
import { BANK_REFUSED_END_STATUSES } from './failed-payments'
import { isReasonReadLater, signingFailureCode } from './order-ending'
import { UNANSWERED_SIGNING_MINUTES } from './status'
import type { PaymentOrderBatchRow, PaymentOrderRow } from './types'

/** Stops since the last signature, before the company is told about. */
export const STOPS_IN_A_ROW = 2
/** One signing stopped with this much is told about at once. */
export const LARGE_SIGNING_SEK = 500_000
/** How long a company is left to try again after its last try. */
export const QUIET_MINUTES = 15
/** How long after the last stop it is still told about, so that a first run never mails about old history. */
export const REPORT_WINDOW_HOURS = 24
/** How far back a streak is followed, and how long a company is told about once at most. */
const HISTORY_DAYS = 90
/** The bank's payment ids named per signing: enough to ask about it, however many it holds. */
const PAYMENT_IDS_NAMED = 5
/**
 * What one run reads at most, the newest first, however much there is: far
 * more events than a day holds, and signings than a company makes in
 * HISTORY_DAYS. An event left out was read by the runs before.
 */
const EVENTS_READ = 5_000
const SIGNINGS_READ = 200

/** How a signing the person ended reads (signingFailureCode), also when the status sync gave up on a BankID nobody finished. */
const ENDED_BY_THE_PERSON: ReadonlySet<string> = new Set(['SIGNING_ABANDONED', ...BANKID_ENDED_BY_PERSON])

/** What payments are let go for that says nothing of why: another event does, or nothing was stopped. */
const NAMES_NO_REASON: ReadonlySet<string> = new Set(['SIGNING_STOPPED', 'SIGNING_ABANDONED', 'SIGNING_EXPIRED', 'INVOICE_CLOSED'])

const SIGNING_COLUMNS =
  'id, user_id, signer_user_id, status, signed_at, signing_started_at, total_amount, currency, order_count, provider_batch_id, provider_authorisation_id, stop_reported_at, created_at'

type Signing = Pick<
  PaymentOrderBatchRow,
  | 'id'
  | 'user_id'
  | 'signer_user_id'
  | 'status'
  | 'signed_at'
  | 'signing_started_at'
  | 'total_amount'
  | 'currency'
  | 'order_count'
  | 'provider_batch_id'
  | 'provider_authorisation_id'
  | 'stop_reported_at'
  | 'created_at'
>

const ORDER_COLUMNS =
  'id, batch_id, status, cancelled_by, provider_error_code, provider_payment_id, provider_status_at, requested_execution_date, debtor_snapshot'

type SignedOrder = Pick<
  PaymentOrderRow,
  | 'id'
  | 'batch_id'
  | 'status'
  | 'cancelled_by'
  | 'provider_error_code'
  | 'provider_payment_id'
  | 'provider_status_at'
  | 'requested_execution_date'
  | 'debtor_snapshot'
>

interface SigningEvent {
  batch_id: string
  payment_order_id: string | null
  event_type: string
  detail: Record<string, unknown> | null
  occurred_at: string
}

/** The events that tell of a stop; the rest only name the signing's payments. */
const TELLS_OF_A_STOP: ReadonlySet<string> = new Set(['error', 'released', 'outcome_unknown'])

/** A signing that was stopped, with what is known of why. */
interface Stopped {
  signing: Signing
  /** When, oldest first (stopTimes). */
  times: number[]
  /** The codes its history and its payments hold, in the order they came. */
  codes: string[]
  events: SigningEvent[]
  /** The payments it was to sign, as they stand now. */
  orders: SignedOrder[]
}

export interface StoppedSigningsReport {
  /** Companies with something stopped within the window. */
  considered: number
  /** Companies told about in this run. */
  reported: number
  /** Companies left for the next run: this one was out of time. */
  deferred: number
  errors: number
}

/** Why a signing stopped, as codes: what its events say, then what the bank closed its payments for. */
function codesOf(events: readonly SigningEvent[], closed: readonly SignedOrder[]): string[] {
  const told = events.flatMap(({ payment_order_id, event_type, detail }) => {
    if (!detail || !TELLS_OF_A_STOP.has(event_type)) return []
    // A payment let go, and a cancel the bank did not confirm, name what the signing was stopped for.
    if (event_type === 'released') return [detail.reason, detail.code]
    // An expired signing pressed again is stopped by that cancel itself.
    if (detail.code === 'BANK_CANCEL_NOT_CONFIRMED') return [detail.reason === 'SIGNING_EXPIRED' ? detail.code : detail.reason]
    return [(payment_order_id === null && signingFailureCode(detail)) || detail.code, detail.provider_code]
  })
  return [...new Set([...told, ...closed.map((order) => order.provider_error_code)])].filter(
    (code): code is string => typeof code === 'string' && REASON_CODE.test(code) && !NAMES_NO_REASON.has(code),
  )
}

const ENDS_UNPAID: ReadonlySet<string> = new Set(BANK_REFUSED_END_STATUSES)

/** The bank refused the payment, or closed it with a reason. One cancelled without any is somebody's cancel; one a person cancelled here may still hold the reason of an earlier stop. */
const closedByBank = ({ status, cancelled_by, provider_error_code }: SignedOrder) =>
  ENDS_UNPAID.has(status) && (status !== 'cancelled' || (!cancelled_by && provider_error_code !== null))

/**
 * When a signing was stopped, oldest first: at each BankID the bank failed or
 * refused to start, by the signing's own events. A start refused for good has
 * none, only the payments let go for it name it. Nor has a signing whose
 * payments the bank closed while its BankID was open: they tell when. One with
 * neither stopped once if its history says why (a payment never made, or one
 * nobody knows the fate of); one made and left says nothing. A reason read
 * later is that of the stop before it (isReasonReadLater). No stop is what
 * the person ended, nor a refusal (its code: madeAnewAfter) that the same press
 * answered by making the payments anew in another signing.
 */
function stopTimes(signing: Signing, events: readonly SigningEvent[], closed: readonly SignedOrder[], codes: readonly string[], madeAnewAfter: unknown): number[] {
  const attempts: Array<{ code: string; at: number }> = []
  for (const { payment_order_id, event_type, detail, occurred_at } of events) {
    if (!detail || !TELLS_OF_A_STOP.has(event_type)) continue
    if (payment_order_id === null) {
      // Under stage restart: the bank takes no more BankID on it (endUnrepeatableSigning).
      const code = signingFailureCode(detail) ?? (detail.stage === 'restart' ? String(detail.code) : null)
      const last = attempts.at(-1)
      if (code && last && isReasonReadLater(detail)) last.code = code
      else if (code) attempts.push({ code, at: Date.parse(occurred_at) })
    } else if (typeof detail.reason === 'string' && PERMANENT_SIGNING_FAILURES.has(detail.reason) && detail.reason !== attempts.at(-1)?.code) {
      attempts.push({ code: detail.reason, at: Date.parse(occurred_at) })
    }
  }
  const last = attempts.at(-1)
  if (last && last.code === madeAnewAfter) attempts.pop()
  const startedAt = latest([signing.signing_started_at])
  // The first payment to be closed tells when: the others may follow days later.
  const closings = closed.map((order) => latest([order.provider_status_at])).filter((at) => at > (last ? startedAt : 0))
  const code = codes.find((c) => ENDED_BY_THE_PERSON.has(c)) ?? ''
  if (!last && (codes.length > 0 || closed.length > 0)) {
    const told = events.find((event) => TELLS_OF_A_STOP.has(event.event_type))?.occurred_at
    attempts.push({ code, at: closings.length > 0 ? Math.min(...closings) : Date.parse(told ?? signing.created_at) })
  } else if (last && startedAt > last.at && closings.length > 0) {
    // Started again after the last of them.
    attempts.push({ code, at: Math.min(...closings) })
  }
  return attempts.filter(({ code }) => !ENDED_BY_THE_PERSON.has(code)).map(({ at }) => at)
}

/**
 * When a signing was signed, 0 for one that is not: when its BankID started,
 * since the status sync may hear of the signature long after others were
 * stopped. The BankID of a second signatory starts after it.
 */
const signedTime = ({ signed_at, signing_started_at }: Signing) => (signed_at ? Math.min(Date.parse(signed_at), Date.parse(signing_started_at ?? signed_at)) : 0)

const kronor = ({ currency, total_amount }: Signing) => (isKronorCurrency(currency) ? Number(total_amount) : 0)

const latest = (times: ReadonlyArray<string | null | undefined>) => Math.max(0, ...times.map((at) => (at ? Date.parse(at) : 0)))

/**
 * Whether a stop left much unsigned. What the company has signed since goes by
 * amount: the same bills are often paid by new payments, without the one that
 * stopped the rest.
 */
const isLarge = (signing: Signing, at: number, signings: readonly Signing[]) =>
  kronor(signing) >= LARGE_SIGNING_SEK && 2 * sumOre(signings.filter((other) => signedTime(other) > at).map(kronor)) < kronor(signing)

const lastOf = (times: readonly number[]) => times[times.length - 1]!

/** The companies with something in a signing refused, let go or in doubt within the window. */
async function companiesStopped(writer: SupabaseClient, now: Date): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string; company_id: string }>(
    ({ from, to }) =>
      writer
        .from('payment_order_events')
        .select('id, company_id')
        // TELLS_OF_A_STOP, and a payment the bank ended, which only the payment's own move may tell of.
        .or('event_type.in.(error,released,outcome_unknown),provider_status.in.(RJCT,CANC)')
        .gte('occurred_at', new Date(now.getTime() - REPORT_WINDOW_HOURS * 3_600_000).toISOString())
        .order('occurred_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    { maxRows: EVENTS_READ },
  )
  return [...new Set(rows.map((row) => row.company_id))]
}

/** Whether somebody is signing, or has just tried to. */
function isTrying({ status, created_at, signing_started_at }: Signing, now: Date): boolean {
  // Past UNANSWERED_SIGNING_MINUTES no BankID is open, though the bank may not have said how it ended.
  return now.getTime() - latest([created_at, signing_started_at]) < (status === 'awaiting_signature' ? UNANSWERED_SIGNING_MINUTES : QUIET_MINUTES) * 60_000
}

/** A company's stopped signings since it last signed one, the latest stop first; empty while it is still trying, and once the streak is told about. */
async function stoppedSince(writer: SupabaseClient, companyId: string, now: Date): Promise<Stopped[]> {
  const { data: made, error: madeError } = await writer
    .from('payment_order_batches')
    .select(SIGNING_COLUMNS)
    .eq('company_id', companyId)
    .gte('created_at', new Date(now.getTime() - HISTORY_DAYS * 86_400_000).toISOString())
    .order('created_at', { ascending: false })
    .limit(SIGNINGS_READ)
  if (madeError) throw madeError
  const signings = (made ?? []) as Signing[]
  // The streak last told about ends with the first signature heard of after the mail: never, until there is one.
  const lastTold = latest(signings.map(({ stop_reported_at }) => stop_reported_at))
  const heardSince = signings.filter(({ signed_at }) => latest([signed_at]) > lastTold)
  const toldUntil = lastTold && Math.max(lastTold, Math.min(...heardSince.map(signedTime)))
  if (signings.some((signing) => isTrying(signing, now))) return []
  // When it signed, not which row it signed: a signing left for days is signed on its old row.
  const lastSigned = Math.max(0, ...signings.map(signedTime))
  const windowStart = now.getTime() - REPORT_WINDOW_HOURS * 3_600_000

  const unsigned = signings.filter(({ signed_at }) => !signed_at)
  const events: SigningEvent[] = []
  for (const ids of chunk(unsigned.map((signing) => signing.id), ID_READ_CHUNK)) {
    events.push(
      ...(await fetchAllRows<SigningEvent>(({ from, to }) =>
        writer
          .from('payment_order_events')
          .select('batch_id, payment_order_id, event_type, detail, occurred_at')
          .eq('company_id', companyId)
          .in('batch_id', ids)
          .in('event_type', ['submitted', 'rebatched', 'recreated_after_expired_signing', ...TELLS_OF_A_STOP])
          .order('occurred_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      )),
    )
  }
  const orders = new Map<string, SignedOrder>()
  for (const ids of chunk([...new Set(events.flatMap((event) => event.payment_order_id ?? []))], ID_READ_CHUNK)) {
    const { data, error } = await writer
      .from('payment_orders')
      .select(ORDER_COLUMNS)
      .eq('company_id', companyId)
      .in('id', ids)
    if (error) throw error
    for (const order of (data ?? []) as SignedOrder[]) orders.set(order.id, order)
  }
  const madeAnewAfter = new Map(
    events.flatMap(({ event_type, detail }) => (event_type === 'recreated_after_expired_signing' ? [[detail?.previous_batch_id, detail?.provider_code] as const] : [])),
  )
  return unsigned
    .flatMap((signing) => {
      const own = events.filter((event) => event.batch_id === signing.id)
      const itsOrders = [...new Set(own.flatMap((event) => event.payment_order_id ?? []))].flatMap((id) => orders.get(id) ?? [])
      const closed = itsOrders.filter((order) => order.batch_id === signing.id && closedByBank(order))
      const codes = codesOf(own, closed)
      // One that left much unsigned was not ended by signing something else.
      const times = stopTimes(signing, own, closed, codes, madeAnewAfter.get(signing.id)).filter(
        (at) => at > toldUntil && (at > lastSigned || (at > windowStart && isLarge(signing, at, signings))),
      )
      return times.length > 0 ? [{ signing, times, codes, events: own, orders: itsOrders }] : []
    })
    .sort((a, b) => lastOf(b.times) - lastOf(a.times))
}

/** Whether a streak is told about: enough stops, or a large one, the last of them neither a moment ago nor long past. */
function isTold(stopped: readonly Stopped[], now: Date): boolean {
  const stops = stopped.flatMap(({ times }) => times)
  if (stops.length < STOPS_IN_A_ROW && !stopped.some(({ signing }) => kronor(signing) >= LARGE_SIGNING_SEK)) return false
  const since = now.getTime() - Math.max(...stops)
  return since >= QUIET_MINUTES * 60_000 && since <= REPORT_WINDOW_HOURS * 3_600_000
}

/** One stopped signing in a line: when, from which bank, how much, when it was to be paid, why, and the ids the bank and the provider are asked by. */
function stopLine({ signing, times, codes, events, orders }: Stopped): string {
  const at = new Date(lastOf(times))
  const named = (key: string) => events.flatMap(({ detail }) => (typeof detail?.[key] === 'string' ? [detail[key]] : []))
  const payments = [
    ...new Set([
      ...named('cancelled_payment_id'),
      ...named('unsigned_payment_id'),
      ...named('provider_payment_id'),
      ...orders.flatMap((order) => (order.batch_id === signing.id && order.provider_payment_id ? [order.provider_payment_id] : [])),
    ]),
  ]
  const days = orders.map((order) => order.requested_execution_date).sort()
  return [
    `${todayIsoStockholm(at)} ${timeOfDayStockholm(at)}${times.length > 1 ? ` (stoppad ${times.length} gånger)` : ''}`,
    orders[0]?.debtor_snapshot.bank_name ?? orders[0]?.debtor_snapshot.bic ?? 'okänd bank',
    `${signing.order_count} ${signing.order_count === 1 ? 'betalning' : 'betalningar'}, ${formatCurrency(Number(signing.total_amount), signing.currency)}`,
    ...(days.length > 0 ? [`betaldag ${days[0]}`] : []),
    codes.join(', ') || 'ingen orsak angiven',
    `signering ${signing.id}`,
    ...(payments.length > 0 ? [`betalning hos banken ${payments.slice(0, PAYMENT_IDS_NAMED).join(', ')}`] : []),
    ...(signing.provider_batch_id ? [`korg ${signing.provider_batch_id}`] : []),
    ...(signing.provider_authorisation_id ? [`auktorisation ${signing.provider_authorisation_id}`] : []),
  ].join(' | ')
}

/** The company by its name and id. Never its organisation number, which for an enskild firma is a personal number. */
function streakMail(companyName: string | null, companyId: string, starters: readonly string[], stopped: readonly Stopped[], stops: number) {
  const name = companyName?.trim() || companyId
  const opening = stops === 1 ? 'Signeringen av en stor betalning har stoppats.' : `Signeringen av betalningar har stoppats ${stops} gånger.`
  const facts = [`Företag: ${name}`, `Företags-id: ${companyId}`, `Startad av: ${starters.join(', ') || '(okänt)'}`]
  const lines = stopped.map(stopLine)
  const footer = `Nästa mejl om företaget kommer om det stoppas igen efter en signering som gått igenom, annars tidigast efter ${HISTORY_DAYS} dagar.`
  return {
    to: getSupportRecipientEmail(),
    subject: sanitizeSubjectLine(`[${getBranding().appName.toLowerCase()} bankbetalningar] Signeringen stoppas: ${name}`),
    text: [opening, '', ...facts, '', 'Stoppade signeringar, den senaste först:', ...lines.map((line) => `- ${line}`), '', footer].join('\n'),
    html: [
      `<p>${escapeHtml(opening)}</p>`,
      ...facts.map((fact) => `<p>${escapeHtml(fact)}</p>`),
      '<p>Stoppade signeringar, den senaste först:</p><ul>',
      ...lines.map((line) => `<li>${escapeHtml(line)}</li>`),
      `</ul><p>${escapeHtml(footer)}</p>`,
    ].join(''),
  }
}

/** Mail one company's streak, claimed on the signing it began with. False when another run has it, or the provider refused the mail. */
async function report(writer: SupabaseClient, log: Logger, email: EmailService, companyId: string, stopped: readonly Stopped[], now: Date): Promise<boolean> {
  const stops = stopped.reduce((sum, { times }) => sum + times.length, 0)
  const [company, starters] = await Promise.all([
    writer.from('companies').select('name').eq('id', companyId).maybeSingle(),
    resolveMemberEmails(writer, companyId, [...new Set(stopped.map(({ signing }) => signing.signer_user_id ?? signing.user_id))]),
  ])
  if (company.error) throw company.error
  const mail = streakMail((company.data as { name: string | null } | null)?.name ?? null, companyId, [...starters.values()], stopped, stops)

  // The same row may hold the claim of an earlier streak: it was started again after a signature.
  const { id, stop_reported_at: before } = stopped.reduce((a, b) => (b.times[0]! < a.times[0]! ? b : a)).signing
  const claiming = writer.from('payment_order_batches').update({ stop_reported_at: now.toISOString() }).eq('id', id).eq('company_id', companyId)
  const claim = await (before ? claiming.eq('stop_reported_at', before) : claiming.is('stop_reported_at', null)).select('id')
  if (claim.error) throw claim.error
  if ((claim.data ?? []).length !== 1) return false
  // Before the mail: a run that dies here has claimed the streak, and this is what is left of it.
  log.warn('signings of a company keep stopping', { companyId, batchId: id, stops })

  const sent = await email.sendEmail(mail)
  const outcome = sendOutcome(sent)
  if (outcome === 'sent') {
    log.info('stopped signings reported', { companyId, stops, messageId: sent.messageId })
    return true
  }
  log.error('mail about stopped signings not sent', new Error(sent.error ?? 'unknown'), { companyId, outcome })
  if (outcome === 'refused') {
    const { error } = await writer.from('payment_order_batches').update({ stop_reported_at: before }).eq('id', id).eq('company_id', companyId)
    if (error) throw error
  }
  return false
}

/** Mail about each company whose signings keep stopping, once per streak. Throws only when the history cannot be read at all. */
export async function reportStoppedSignings(
  writer: SupabaseClient,
  log: Logger,
  now: Date = new Date(),
  budget: RunBudget = UNLIMITED_RUN,
): Promise<StoppedSigningsReport> {
  const result: StoppedSigningsReport = { considered: 0, reported: 0, deferred: 0, errors: 0 }
  if (isSelfHosted() && !process.env.SUPPORT_RECIPIENT_EMAIL) return result
  const email = await getEmailService()
  // Nothing is claimed without a way to send: a later run with one sends.
  if (!email.isConfigured()) return result

  const companies = await companiesStopped(writer, now)
  result.considered = companies.length
  for (const [index, companyId] of companies.entries()) {
    if (!budget.allows()) {
      result.deferred = companies.length - index
      break
    }
    try {
      const stopped = await stoppedSince(writer, companyId, now)
      if (isTold(stopped, now) && (await report(writer, log, email, companyId, stopped, now))) result.reported += 1
    } catch (err) {
      result.errors += 1
      log.error('stopped signings of a company could not be reported', err as Error, { companyId })
    }
  }
  return result
}
