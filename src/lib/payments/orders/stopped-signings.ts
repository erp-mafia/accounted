/**
 * Companies whose payments keep stopping at the signing, told to the people
 * who run the service before the company has to tell them.
 *
 * A signing that ends without a signature is told to the person on screen and
 * on Betalningar, and nobody else heard of it: a company the bank refused time
 * after time was known here once it wrote in, or never, when it paid some
 * other way. Derived from the signings themselves after every status sync, so
 * every way a signing can stop is seen in one place.
 *
 * Told about: a company with STOPS_IN_A_ROW signings stopped since it last
 * signed one, or with one stopped signing of LARGE_SIGNING_SEK or more. A
 * signing the person ended is no stop (cancelled in BankID, or left until it
 * ran out). Somebody who is still trying is left alone for QUIET_MINUTES.
 *
 * Once per streak: the mail is claimed on the streak's first stop
 * (payment_order_batches.stop_reported_at) before it goes out, so two runs
 * never both send it and a later stop of the same streak finds the claim. A
 * signature ends the streak. A mail the provider refused gives the claim back;
 * one nobody can tell about keeps it, since a second mail is worse than none.
 *
 * To the support address (lib/support.ts), except from a self-hosted
 * installation that names none of its own: the default is not its operator's.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { getBranding } from '@/lib/branding/service'
import { timeOfDayStockholm, todayIsoStockholm } from '@/lib/dates/iso'
import { sendOutcome } from '@/lib/email/send-outcome'
import { getEmailService, type EmailService } from '@/lib/email/service'
import { escapeHtml, sanitizeSubjectLine } from '@/lib/email/user-text'
import { isSelfHosted } from '@/lib/env/public-flags'
import type { Logger } from '@/lib/logger'
import { resolveMemberEmails } from '@/lib/notifications/member-email'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { getSupportRecipientEmail } from '@/lib/support'
import { chunk, formatCurrency } from '@/lib/utils'
import { REASON_CODE } from './failed-payment-reason'
import { SIGNING_FINISHED_BATCH_STATUSES } from './status'
import type { PaymentOrderBatchRow, PaymentOrderBatchStatus, PaymentOrderRow } from './types'

/** Signings stopped since the last one signed, before the company is told about. */
export const STOPS_IN_A_ROW = 2
/** One stopped signing of this much is told about at once. */
export const LARGE_SIGNING_SEK = 500_000
/** How long a company is left to try again after its last signing. */
export const QUIET_MINUTES = 15
/** How long after the last stop it is still told about, so that a first run never mails about old history. */
export const REPORT_WINDOW_HOURS = 24
/** How far back a streak is followed. */
const HISTORY_DAYS = 90
/** The bank's payment ids named per signing: enough to ask about it, however many it holds. */
const PAYMENT_IDS_NAMED = 5

/** The codes of a signing the person ended: cancelled in BankID, or left until it ran out. */
const ENDED_BY_THE_PERSON: ReadonlySet<string> = new Set([
  'SIGNING_ABANDONED',
  'SIGNING_SESSION_PSU_CANCELLED',
  'AUTHENTICATION_SESSION_PSU_CANCELLED',
  'PAYMENT_PSU_CANCELLED',
  'SIGNING_SESSION_EXPIRED',
  'AUTHENTICATION_SESSION_EXPIRED',
])

/** Where a signing stands that ended, or never started, without a signature. */
const UNSIGNED_STATUSES = ['created', 'rejected', 'cancelled', 'failed'] as const satisfies readonly PaymentOrderBatchStatus[]

const SIGNING_COLUMNS =
  'id, company_id, user_id, signer_user_id, status, signed_at, total_amount, currency, order_count, provider_batch_id, provider_authorisation_id, stop_reported_at, created_at, updated_at'

type Signing = Pick<
  PaymentOrderBatchRow,
  | 'id'
  | 'company_id'
  | 'user_id'
  | 'signer_user_id'
  | 'status'
  | 'signed_at'
  | 'total_amount'
  | 'currency'
  | 'order_count'
  | 'provider_batch_id'
  | 'provider_authorisation_id'
  | 'stop_reported_at'
  | 'created_at'
  | 'updated_at'
>

type SignedOrder = Pick<PaymentOrderRow, 'id' | 'batch_id' | 'provider_error_code' | 'provider_payment_id' | 'requested_execution_date' | 'debtor_snapshot'>

interface SigningEvent {
  batch_id: string
  payment_order_id: string | null
  event_type: string
  detail: Record<string, unknown> | null
}

/** A stopped signing with what is known of why. */
interface Stop {
  signing: Signing
  /** The codes its history and its payments hold, in the order they came. */
  codes: string[]
  events: SigningEvent[]
  /** The payments it was to sign, as they stand now. */
  orders: SignedOrder[]
}

export interface StoppedSigningsReport {
  /** Companies with a signing that ended unsigned within the window. */
  considered: number
  /** Companies told about in this run. */
  reported: number
  errors: number
}

const isSigned = (signing: Signing) => Boolean(signing.signed_at) || SIGNING_FINISHED_BATCH_STATUSES.has(signing.status)

/**
 * Why a signing stopped, as codes: what its events say, then what the bank
 * refused of the payments still in it. A payment let go, and a cancel the
 * bank did not confirm, name what the signing was stopped for; SIGNING_STOPPED
 * says only that another payment of it was refused, which has its own event.
 */
function codesOf(signing: Signing, events: readonly SigningEvent[], orders: readonly SignedOrder[]): string[] {
  const told = events.flatMap(({ event_type, detail }) => {
    if (event_type === 'released' || detail?.code === 'BANK_CANCEL_NOT_CONFIRMED') return [detail?.reason]
    return event_type === 'error' || event_type === 'outcome_unknown' ? [detail?.code, detail?.provider_code] : []
  })
  const refused = orders.filter((order) => order.batch_id === signing.id).map((order) => order.provider_error_code)
  return [...new Set([...told, ...refused])].filter(
    (code): code is string => typeof code === 'string' && REASON_CODE.test(code) && code !== 'SIGNING_STOPPED',
  )
}

/** Whether a signing without a signature was stopped. One that never started is told from one being made now by a reason on the record. */
function isStopped(signing: Signing, codes: readonly string[]): boolean {
  if (signing.status === 'awaiting_signature' || codes.some((code) => ENDED_BY_THE_PERSON.has(code))) return false
  return signing.status === 'failed' || signing.status === 'rejected' || codes.length > 0
}

const isLarge = ({ signing }: Stop) => isKronorCurrency(signing.currency) && Number(signing.total_amount) >= LARGE_SIGNING_SEK

/** The companies with a signing that ended unsigned within the window. */
async function companiesWithUnsigned(writer: SupabaseClient, now: Date): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string; company_id: string }>(({ from, to }) =>
    writer
      .from('payment_order_batches')
      .select('id, company_id')
      .in('status', [...UNSIGNED_STATUSES])
      .is('signed_at', null)
      .gte('updated_at', new Date(now.getTime() - REPORT_WINDOW_HOURS * 3_600_000).toISOString())
      .order('id', { ascending: true })
      .range(from, to),
  )
  return [...new Set(rows.map((row) => row.company_id))]
}

/** A company's signings since the last one signed, newest first; empty while it is still trying, and once the streak is told about. */
async function unsignedSince(writer: SupabaseClient, companyId: string, now: Date): Promise<Signing[]> {
  const signings = await fetchAllRows<Signing>(({ from, to }) =>
    writer
      .from('payment_order_batches')
      .select(SIGNING_COLUMNS)
      .eq('company_id', companyId)
      .gte('created_at', new Date(now.getTime() - HISTORY_DAYS * 86_400_000).toISOString())
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  )
  const lastSigned = signings.findIndex(isSigned)
  const since = lastSigned < 0 ? signings : signings.slice(0, lastSigned)
  const quietSince = now.getTime() - QUIET_MINUTES * 60_000
  const busy = since.some((signing) => signing.status === 'awaiting_signature' || Date.parse(signing.updated_at) > quietSince)
  return busy || since.some((signing) => signing.stop_reported_at) ? [] : since
}

/** The stopped ones among a company's signings, each with what is known of why. */
async function stopsAmong(writer: SupabaseClient, companyId: string, signings: readonly Signing[]): Promise<Stop[]> {
  const events: SigningEvent[] = []
  for (const ids of chunk(signings.map((signing) => signing.id), ID_READ_CHUNK)) {
    events.push(
      ...(await fetchAllRows<SigningEvent>(({ from, to }) =>
        writer
          .from('payment_order_events')
          .select('batch_id, payment_order_id, event_type, detail')
          .eq('company_id', companyId)
          .in('batch_id', ids)
          .in('event_type', ['submitted', 'rebatched', 'error', 'released', 'outcome_unknown'])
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
      .select('id, batch_id, provider_error_code, provider_payment_id, requested_execution_date, debtor_snapshot')
      .eq('company_id', companyId)
      .in('id', ids)
    if (error) throw error
    for (const order of (data ?? []) as SignedOrder[]) orders.set(order.id, order)
  }
  return signings.flatMap((signing) => {
    const own = events.filter((event) => event.batch_id === signing.id)
    const itsOrders = [...new Set(own.flatMap((event) => event.payment_order_id ?? []))].flatMap((id) => orders.get(id) ?? [])
    const codes = codesOf(signing, own, itsOrders)
    return isStopped(signing, codes) ? [{ signing, codes, events: own, orders: itsOrders }] : []
  })
}

/** Whether a streak is told about: enough stops, or a large one, and the last of them recent. */
function isTold(stops: readonly Stop[], now: Date): boolean {
  if (stops.length < STOPS_IN_A_ROW && !stops.some(isLarge)) return false
  const last = Math.max(...stops.map(({ signing }) => Date.parse(signing.updated_at)))
  return now.getTime() - last <= REPORT_WINDOW_HOURS * 3_600_000
}

/** One stop in a line: when, from which bank, how much, when it was to be paid, why, and the ids the bank and the provider are asked by. */
function stopLine({ signing, codes, events, orders }: Stop): string {
  const at = new Date(signing.updated_at)
  const named = (key: string) => events.flatMap(({ detail }) => (typeof detail?.[key] === 'string' ? [detail[key]] : []))
  const payments = [
    ...new Set([
      ...named('cancelled_payment_id'),
      ...named('provider_payment_id'),
      ...orders.flatMap((order) => (order.batch_id === signing.id && order.provider_payment_id ? [order.provider_payment_id] : [])),
    ]),
  ]
  const days = orders.map((order) => order.requested_execution_date).sort()
  return [
    `${todayIsoStockholm(at)} ${timeOfDayStockholm(at)}`,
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

function streakMail(company: { name: string | null; org_number: string | null } | null, companyId: string, signers: readonly string[], stops: readonly Stop[]) {
  const name = company?.name?.trim() || companyId
  const opening =
    stops.length === 1 ? 'Signeringen av en stor betalning har stoppats.' : `Signeringen av betalningar har stoppats ${stops.length} gånger i rad.`
  const facts = [
    `Företag: ${name}`,
    `Organisationsnummer: ${company?.org_number ?? '(saknas)'}`,
    `Företags-id: ${companyId}`,
    `Signerat av: ${signers.join(', ') || '(okänt)'}`,
  ]
  const lines = stops.map(stopLine)
  const footer = 'Nästa mejl om företaget kommer först om det stoppas igen efter en signering som gått igenom.'
  return {
    to: getSupportRecipientEmail(),
    subject: sanitizeSubjectLine(`[${getBranding().appName.toLowerCase()} bankbetalningar] Signeringen stoppas: ${name}`),
    text: [opening, '', ...facts, '', 'Stopp, det senaste först:', ...lines.map((line) => `- ${line}`), '', footer].join('\n'),
    html: [
      `<p>${escapeHtml(opening)}</p>`,
      ...facts.map((fact) => `<p>${escapeHtml(fact)}</p>`),
      '<p>Stopp, det senaste först:</p><ul>',
      ...lines.map((line) => `<li>${escapeHtml(line)}</li>`),
      `</ul><p>${escapeHtml(footer)}</p>`,
    ].join(''),
  }
}

/** Mail one company's streak, claimed on its first stop. False when another run has it, or the provider refused the mail. */
async function report(writer: SupabaseClient, log: Logger, email: EmailService, companyId: string, stops: readonly Stop[], now: Date): Promise<boolean> {
  const [company, signers] = await Promise.all([
    writer.from('companies').select('name, org_number').eq('id', companyId).maybeSingle(),
    resolveMemberEmails(writer, companyId, [...new Set(stops.map(({ signing }) => signing.signer_user_id ?? signing.user_id))]),
  ])
  if (company.error) throw company.error
  const mail = streakMail(company.data as { name: string | null; org_number: string | null } | null, companyId, [...signers.values()], stops)

  const first = stops[stops.length - 1].signing.id
  const claim = await writer
    .from('payment_order_batches')
    .update({ stop_reported_at: now.toISOString() })
    .eq('id', first)
    .eq('company_id', companyId)
    .is('stop_reported_at', null)
    .select('id')
  if (claim.error) throw claim.error
  if ((claim.data ?? []).length !== 1) return false

  const sent = await email.sendEmail(mail)
  const outcome = sendOutcome(sent)
  if (outcome === 'sent') {
    log.info('stopped signings reported', { companyId, stops: stops.length, messageId: sent.messageId })
    return true
  }
  log.error('mail about stopped signings not sent', new Error(sent.error ?? 'unknown'), { companyId, outcome })
  if (outcome === 'refused') {
    const { error } = await writer.from('payment_order_batches').update({ stop_reported_at: null }).eq('id', first).eq('company_id', companyId)
    if (error) throw error
  }
  return false
}

/** Mail about each company whose signings keep stopping, once per streak. Throws only when the signings cannot be read at all. */
export async function reportStoppedSignings(writer: SupabaseClient, log: Logger, now: Date = new Date()): Promise<StoppedSigningsReport> {
  const result: StoppedSigningsReport = { considered: 0, reported: 0, errors: 0 }
  if (isSelfHosted() && !process.env.SUPPORT_RECIPIENT_EMAIL) return result
  const email = await getEmailService()
  // Nothing is claimed without a way to send: a later run with one sends.
  if (!email.isConfigured()) return result

  const companies = await companiesWithUnsigned(writer, now)
  result.considered = companies.length
  for (const companyId of companies) {
    try {
      const unsigned = await unsignedSince(writer, companyId, now)
      if (unsigned.length === 0) continue
      const stops = await stopsAmong(writer, companyId, unsigned)
      if (isTold(stops, now) && (await report(writer, log, email, companyId, stops, now))) result.reported += 1
    } catch (err) {
      result.errors += 1
      log.error('stopped signings of a company could not be reported', err as Error, { companyId })
    }
  }
  return result
}
