import type { ExtensionContext } from '@/lib/extensions/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { completeTaxDeadline } from '@/lib/deadlines/complete-tax-deadline'
import { incomeTaxApiEnvironment } from '@/lib/skatteverket/income-tax-api'
import { fiscalYearLabelOf } from '@/lib/bokslut/arsredovisning/flow/filing'
import { INCOME_RETURN_DEADLINE_TYPES } from '@/lib/tax/deadline-config'
import { createLogger } from '@/lib/logger'
import { SkatteverketAuthError } from './api-client'
import { skvAuthCodeToStructured } from './error-map'
import { getIncomeTaxStatuses, statusForYear, type IncomeTaxStatusRow } from './income-tax-client'

const log = createLogger('skatteverket-income-tax-status')

/**
 * What Skatteverket last said about a räkenskapsår's income tax return, kept
 * per year in the extension's data (extension_data, key
 * income_tax_status_<fiscal_period_id>), so the INK2 page shows it without a
 * call: Skatteverket updates the status once a night ("Deklarationsperiod |
 * Låg", "Låg = inladdning varje natt", Tjänstebeskrivning Inkomstdeklaration
 * 2-4 v1.04, below "TB", avsnitt 4.4), and reading it takes a person's live
 * BankID session.
 */

/** "Deklaration inlämnad" (avsnitt 4.3): Skatteverket has the signed return. */
export const SKV_STATUS_FILED = 'Deklaration inlämnad'

/** "Slutlig skatt fastställd" (avsnitt 4.3): the year's tax is decided. */
export const SKV_STATUS_FINAL_TAX = 'Slutlig skatt fastställd'

export interface StoredIncomeTaxStatus {
  /** The räkenskapsår's last day, YYYY-MM-DD. */
  raTom: string
  form: 'INK2' | 'INK3'
  /** Skatteverket's row for the year; null when it listed none. */
  current: IncomeTaxStatusRow | null
  /** When Skatteverket was asked, ISO 8601. */
  checkedAt: string
  /**
   * "Deklaration inlämnad" as it was last seen. "Slutlig skatt fastställd"
   * takes its place in the status, and only it says that a return was signed.
   */
  filed: FiledSighting | null
  /**
   * The return before that one: "Deklaration inlämnad" as it was last seen
   * with another day. A correction takes its place in the status, and it says
   * which underlag had been signed when the correction was sent.
   */
  filedBefore: FiledSighting | null
}

/** A signed return in the status: the day Skatteverket names, and when it was asked. */
interface FiledSighting {
  statusDatum: string | null
  checkedAt: string
}

export function incomeTaxStatusKey(fiscalPeriodId: string): string {
  return `income_tax_status_${fiscalPeriodId}`
}

/**
 * The stored state, read leniently: anything unreadable is no state, and
 * neither is one kept from the other of Skatteverket's services (test or
 * production) than the one asked here. The test service lists returns that
 * were never filed, and one taken for real would end the check of a real
 * underlag and show the year as filed.
 */
export function readStoredIncomeTaxStatus(raw: unknown): StoredIncomeTaxStatus | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      // Unreadable state only means no last status to show; the next check
      // writes a fresh one.
      return null
    }
  }
  if (value === null || typeof value !== 'object') return null
  const { raTom, form, current, checkedAt, environment, filed, filedBefore } = value as Record<string, unknown>
  if (typeof raTom !== 'string' || typeof checkedAt !== 'string') return null
  if (form !== 'INK2' && form !== 'INK3') return null
  if (environment !== incomeTaxApiEnvironment()) return null
  return {
    raTom,
    form,
    current: statusRowOf(current),
    checkedAt,
    filed: filedSightingOf(filed),
    filedBefore: filedSightingOf(filedBefore),
  }
}

function filedSightingOf(value: unknown): FiledSighting | null {
  if (value === null || typeof value !== 'object') return null
  const { statusDatum, checkedAt } = value as Record<string, unknown>
  if (typeof checkedAt !== 'string') return null
  return { statusDatum: typeof statusDatum === 'string' ? statusDatum : null, checkedAt }
}

function statusRowOf(value: unknown): IncomeTaxStatusRow | null {
  if (value === null || typeof value !== 'object') return null
  const { raTom, deklarationstyp, status, statusDatum } = value as Record<string, unknown>
  if (typeof raTom !== 'string' || typeof status !== 'string') return null
  return {
    raTom,
    deklarationstyp: typeof deklarationstyp === 'string' ? deklarationstyp : '',
    status,
    statusDatum: typeof statusDatum === 'string' ? statusDatum : null,
  }
}

/** An underlag Accounted sent to eget utrymme, saved there or perhaps saved. */
export interface SentUnderlag {
  /** When it was sent, ISO 8601. */
  sentAt: string
  /** Skatteverket answered that it was saved. */
  saved: boolean
  /** When the newest underlag before it that may have been saved was sent, or null. */
  earlierAt: string | null
}

/**
 * waiting: nothing says it has been signed. filed: Skatteverket has received
 * the year's return since it was sent. unknown: Skatteverket has a return or
 * has decided the tax, and whether that is this underlag cannot be told.
 */
export type SavedUnderlagState = 'waiting' | 'filed' | 'unknown'

/**
 * Whether an underlag in eget utrymme still waits for a signature, as far as
 * Skatteverket's status tells; the page and the scheduled check both ask here.
 * Skatteverket takes the underlag away "när signering/godkännande sker" and
 * when "deklarationen skickas in på annat sätt, exempelvis via
 * Filöverföringen" (TB 2.3), so a return that came in after it was sent means
 * it no longer waits, however that was filed, and one from before means it
 * replaces a filed return and waits itself. What has been seen as filed stays
 * so, whatever the status says later.
 *
 * "Slutlig skatt fastställd" never says the underlag was signed: the tax is
 * decided for a company that filed nothing too, and an underlag signed after
 * it is a begäran om omprövning (TB 2.3), which the status does not show. Read
 * on a later day than the underlag was sent it leaves open whether it waits.
 * Read the same day it says nothing: the status is loaded at night (TB 4.4).
 */
export function savedUnderlagState(
  sent: SentUnderlag,
  status: Pick<StoredIncomeTaxStatus, 'current' | 'checkedAt' | 'filed' | 'filedBefore'> | null | undefined,
): SavedUnderlagState {
  if (!status) return 'waiting'
  const { current, checkedAt, filed, filedBefore } = status
  // Seen as filed on the day named then: one seen since can name no day.
  if (filedBefore && stateAfter(sent, filedBefore, null) === 'filed') return 'filed'
  const state = filed ? stateAfter(sent, filed, filedBefore) : 'waiting'
  if (state === 'waiting' && current?.status === SKV_STATUS_FINAL_TAX && onLaterDay(checkedAt, sent.sentAt)) return 'unknown'
  return state
}

/**
 * What a return Skatteverket has received says about the underlag, by the day
 * it names ("Fältet kan vara tomt", TB 4.3: without one it cannot be told).
 *
 * A return from the day the underlag was sent is taken for it when it was the
 * only one there, as signing what was just sent is the usual case. That is not
 * certain, since another return may have come in that morning, so the page
 * keeps the way to look and the mail says what holds for a newer underlag. It
 * cannot be told when an earlier one may have been signed that morning, or
 * when it is not known that this one was saved at all.
 */
function stateAfter(sent: SentUnderlag, seen: FiledSighting, before: FiledSighting | null): SavedUnderlagState {
  const { statusDatum, checkedAt } = seen
  // Asked before the underlag was sent: what it says is about an earlier one.
  if (Date.parse(checkedAt) < Date.parse(sent.sentAt)) return 'waiting'
  if (statusDatum === null) return onLaterDay(checkedAt, sent.sentAt) ? 'unknown' : 'waiting'
  const sentDay = dayInSweden(sent.sentAt)
  if (statusDatum < sentDay) return 'waiting'
  if (statusDatum > sentDay) return 'filed'
  return sent.saved && !earlierMayBeSigned(sent, before) ? 'filed' : 'unknown'
}

/** Whether an underlag from before this one may still have waited when it was sent: a return seen since then took it away. */
function earlierMayBeSigned({ earlierAt }: SentUnderlag, before: FiledSighting | null): boolean {
  if (earlierAt === null) return false
  return before === null || stateAfter({ sentAt: earlierAt, saved: true, earlierAt: null }, before, null) !== 'filed'
}

function dayInSweden(instant: string): string {
  return todayIsoStockholm(new Date(instant))
}

function onLaterDay(instant: string, than: string): boolean {
  return dayInSweden(instant) > dayInSweden(than)
}

/**
 * Keep what Skatteverket answered for the year, which of its services
 * answered, and the returns seen as filed before; answers what is kept now.
 * When Skatteverket has the signed return ("Deklaration inlämnad"), whatever
 * way it was sent (this API, Filöverföring or the e-tjänst), tick off the
 * year's income return deadline. "Slutlig skatt fastställd" alone does not:
 * Skatteverket can decide the tax of a company that filed nothing. Neither
 * does the test service, whose returns were never filed. The deadline is a
 * courtesy that never throws (completeTaxDeadline).
 */
export async function recordIncomeTaxStatus(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'settings'>,
  fiscalPeriodId: string,
  answer: Omit<StoredIncomeTaxStatus, 'filed' | 'filedBefore'>,
): Promise<StoredIncomeTaxStatus> {
  const environment = incomeTaxApiEnvironment()
  const { raTom, form, current, checkedAt } = answer
  const kept = await keptIncomeTaxStatus(ctx, { fiscalPeriodId, raTom })
  const before = kept?.filed ?? null
  const seen = current?.status === SKV_STATUS_FILED ? { statusDatum: current.statusDatum, checkedAt } : null
  const state: StoredIncomeTaxStatus = {
    ...answer,
    filed: seen ?? before,
    // Another day is another return.
    filedBefore: seen && before && before.statusDatum !== seen.statusDatum ? before : (kept?.filedBefore ?? null),
  }
  await ctx.settings.set(incomeTaxStatusKey(fiscalPeriodId), JSON.stringify({ ...state, environment }))
  const label = fiscalYearLabelOf(raTom)
  if (seen && environment === 'production' && label !== null) {
    await completeTaxDeadline(ctx.supabase, ctx.companyId, [...INCOME_RETURN_DEADLINE_TYPES[form]], label, 'submitted')
  }
  return state
}

/** What is kept for the year, or null: a state kept for another year end (the räkenskapsår was re-dated since) says nothing about this one. */
export async function keptIncomeTaxStatus(
  ctx: Pick<ExtensionContext, 'settings'>,
  year: { fiscalPeriodId: string; raTom: string },
): Promise<StoredIncomeTaxStatus | null> {
  const kept = readStoredIncomeTaxStatus(await ctx.settings.get<unknown>(incomeTaxStatusKey(year.fiscalPeriodId)))
  return kept && kept.raTom === year.raTom ? kept : null
}

/** A kept status this new is not read again before an upload. */
const STATUS_FRESH_MS = 10 * 60 * 1000

/** An upload waits no longer than this for the status. */
const STATUS_BEFORE_UPLOAD_TIMEOUT_MS = 10_000

/**
 * The year's status right before an upload, asked on the caller's own
 * connection, so that a return filed another way (the SRU file, the e-tjänst)
 * is asked about although nobody has fetched the status. Uploading needs no
 * role at Skatteverket and reading the status does (income-tax-client.ts), so
 * a caller who may not read it, like any other failure of the read, gets what
 * was kept and `upToDate` false: the send step then asks, since a return filed
 * since is not seen (income-tax-send-check.ts). What stops the upload too
 * (stopsTheUploadToo) throws, before the person is asked anything.
 */
export async function statusBeforeUpload(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'userId' | 'settings'>,
  year: { fiscalPeriodId: string; raTom: string; form: 'INK2' | 'INK3'; idPers: string },
  now: Date = new Date(),
): Promise<{ status: StoredIncomeTaxStatus | null; upToDate: boolean }> {
  const kept = await keptIncomeTaxStatus(ctx, year)
  if (kept && now.getTime() - Date.parse(kept.checkedAt) < STATUS_FRESH_MS) return { status: kept, upToDate: true }
  try {
    const outcome = await getIncomeTaxStatuses(
      { mode: 'user', supabase: ctx.supabase, userId: ctx.userId, companyId: ctx.companyId },
      year.idPers,
      { companyId: ctx.companyId, userId: ctx.userId },
      { timeoutMs: STATUS_BEFORE_UPLOAD_TIMEOUT_MS },
    )
    if (outcome.ok) {
      const current = statusForYear(outcome.statuses, year.raTom)
      const answer = { raTom: year.raTom, form: year.form, current, checkedAt: now.toISOString() }
      return { status: await recordIncomeTaxStatus(ctx, year.fiscalPeriodId, answer), upToDate: true }
    }
  } catch (err) {
    if (err instanceof SkatteverketAuthError && stopsTheUploadToo(err)) throw err
    log.info('income tax status not read before the upload', {
      companyId: ctx.companyId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { status: kept, upToDate: false }
}

/**
 * Whether what refused the status read refuses the upload as well: a
 * connection that needs BankID again, and ACCESS_DENIED, which this read gets
 * for a token without the API's scope, for the integration switched off and
 * for Accounted refused at the gateway. A person without a role is
 * BEHORIGHET_SAKNAS, and needs none to upload.
 */
function stopsTheUploadToo(err: SkatteverketAuthError): boolean {
  return err.code === 'ACCESS_DENIED' || skvAuthCodeToStructured(err.code).code === 'SKATTEVERKET_NOT_CONNECTED'
}
