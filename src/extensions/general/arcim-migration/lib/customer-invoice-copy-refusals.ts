/**
 * Customer invoice copies the provider will not hand out (Fortnox, Bokio).
 *
 * The underlag import asks the provider for each migrated customer invoice
 * as PDF (import-documents.ts). For some invoices it answers with a client
 * error on that one invoice, and asking again gives the same answer: Fortnox
 * on its preview action (400 Bad Request, 297 times in two days for four
 * companies in the production logs of 2026-11-12), Bokio for an invoice that
 * is no longer in published status, such as a credited one (its company API
 * renders an invoice's PDF only while it is published, and answers 400
 * operation-not-allowed otherwise). Each run used to ask every such invoice
 * again and log an error for each.
 *
 * An answer like that is now kept per invoice, with the provider's own code
 * as the reason (and Fortnox's sentence; Bokio's sentence is free text, so
 * only its code is kept, as bokioErrorCode reads it), in extension_data under
 * the company. A later run counts the invoice as not fetched without a call,
 * until the answer is COPY_REFUSAL_RETRY_AFTER_MS old: then it is asked once
 * more, so a cause that was cured in the provider (or in our request) is
 * picked up without anybody clearing anything.
 *
 * Only answers that are about the one invoice are kept. A dead token (401), a
 * refused scope or licence (fortnoxRefusal; a Bokio 403 refuses the whole
 * register), a rate limit (429) and anything a retry may cure (408, 425,
 * 5xx, a timeout) are handled by their own paths.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { ExtensionSettings } from '@/lib/extensions/types'
import { BokioApiError, bokioErrorCode } from '@/lib/providers/bokio/client'
import { FortnoxApiError, fortnoxApiErrorCode, fortnoxErrorMessage } from '@/lib/providers/fortnox/client'
import { refusedCopyAnswers, type DocumentImportRunSummary } from './document-import-run'

const EXTENSION_ID = 'arcim-migration'

/**
 * extension_data key, per company: `{ [accountKey]: { [invoiceKey]: CopyRefusal } }`,
 * with the invoice keyed as import-documents.ts fetches it (copyRefusalKey):
 * Fortnox's document number, Bokio's own id.
 */
export const CUSTOMER_INVOICE_COPY_REFUSALS_KEY = 'customer_invoice_copy_refusals'

/** A kept refusal stops the calls for this long, then the invoice is asked once more. */
export const COPY_REFUSAL_RETRY_AFTER_MS = 7 * 24 * 60 * 60_000

/** Refusals kept per provider account; past it the newest are not kept (and so asked again). */
export const MAX_KEPT_COPY_REFUSALS = 5000

/** Client errors a later call may cure: never kept. */
const RETRYABLE_CLIENT_STATUSES = new Set([401, 408, 425, 429])

export interface CopyRefusal {
  /** The HTTP status the provider answered with. */
  status: number
  /**
   * The provider's error code, when the body names one: Fortnox's numeric
   * ErrorInformation.code, Bokio's `code` (operation-not-allowed).
   */
  code: string | null
  /** Fortnox's own sentence, when the body carries one. Never Bokio's free text. */
  message: string | null
  /** When the provider answered (ISO). */
  at: string
}

type RefusalsByAccount = Record<string, Record<string, CopyRefusal>>

/** What a provider answered, as a refusal keeps it; null for anything that is not a provider's answer. */
function providerAnswer(error: unknown): Omit<CopyRefusal, 'at'> | null {
  if (error instanceof FortnoxApiError) {
    return { status: error.statusCode, code: fortnoxApiErrorCode(error) ?? null, message: fortnoxErrorMessage(error) }
  }
  if (error instanceof BokioApiError) {
    return { status: error.statusCode, code: bokioErrorCode(error.body), message: null }
  }
  return null
}

/**
 * What the provider answered when the answer is about this one invoice and
 * will not change by asking again; null for everything else.
 */
export function permanentCopyRefusal(error: unknown, nowMs: number): CopyRefusal | null {
  const answer = providerAnswer(error)
  if (!answer) return null
  const { status } = answer
  if (status < 400 || status >= 500 || RETRYABLE_CLIENT_STATUSES.has(status)) return null
  return { ...answer, at: new Date(nowMs).toISOString() }
}

function isCopyRefusal(value: unknown): value is CopyRefusal {
  if (!value || typeof value !== 'object') return false
  const refusal = value as Partial<CopyRefusal>
  return typeof refusal.status === 'number' && typeof refusal.at === 'string' && Number.isFinite(Date.parse(refusal.at))
}

/** The account's kept refusals that still hold at `nowMs`, by invoice key. */
export function currentCopyRefusals(value: unknown, accountKey: string, nowMs: number): Map<string, CopyRefusal> {
  const current = new Map<string, CopyRefusal>()
  const account = value && typeof value === 'object' ? (value as RefusalsByAccount)[accountKey] : undefined
  if (!account || typeof account !== 'object') return current
  for (const [documentNumber, refusal] of Object.entries(account)) {
    if (isCopyRefusal(refusal) && nowMs - Date.parse(refusal.at) < COPY_REFUSAL_RETRY_AFTER_MS) {
      current.set(documentNumber, refusal)
    }
  }
  return current
}

async function readStored(supabase: SupabaseClient, companyId: string): Promise<unknown> {
  const { data, error } = await supabase
    .from('extension_data')
    .select('value')
    .eq('company_id', companyId)
    .eq('extension_id', EXTENSION_ID)
    .eq('key', CUSTOMER_INVOICE_COPY_REFUSALS_KEY)
    .maybeSingle()
  if (error) throw new Error(`customer invoice copy refusals not read: ${error.message}`)
  return (data as { value?: unknown } | null)?.value ?? null
}

export async function readCopyRefusals(
  supabase: SupabaseClient,
  companyId: string,
  accountKey: string,
  nowMs: number,
): Promise<Map<string, CopyRefusal>> {
  return currentCopyRefusals(await readStored(supabase, companyId), accountKey, nowMs)
}

/**
 * Keep `added` for the account. Read again first, so another slice's
 * refusals stay; what has expired, and what `settled` names (invoices that
 * hold their copy by now), is dropped.
 */
export async function keepCopyRefusals(
  supabase: SupabaseClient,
  scope: { companyId: string; userId: string; accountKey: string },
  added: ReadonlyMap<string, CopyRefusal>,
  settled: ReadonlySet<string>,
  nowMs: number,
): Promise<void> {
  const stored = await readStored(supabase, scope.companyId)
  const kept = currentCopyRefusals(stored, scope.accountKey, nowMs)
  for (const documentNumber of settled) kept.delete(documentNumber)
  for (const [documentNumber, refusal] of added) {
    if (kept.size >= MAX_KEPT_COPY_REFUSALS && !kept.has(documentNumber)) break
    kept.set(documentNumber, refusal)
  }
  const value: RefusalsByAccount = {
    ...(stored && typeof stored === 'object' ? (stored as RefusalsByAccount) : {}),
    [scope.accountKey]: Object.fromEntries(kept),
  }
  const { error } = await supabase.from('extension_data').upsert(
    {
      user_id: scope.userId,
      company_id: scope.companyId,
      extension_id: EXTENSION_ID,
      key: CUSTOMER_INVOICE_COPY_REFUSALS_KEY,
      value,
    },
    { onConflict: 'company_id,extension_id,key' },
  )
  if (error) throw new Error(`customer invoice copy refusals not kept: ${error.message}`)
}

/**
 * A finished run stored before runs counted their refused copies, with that
 * count: its kept refusals are the ones the provider answered during the run,
 * and the ones kept when it began, which it counted without a call. Any other
 * run is answered as it is, and so is one of a company with refusals from
 * several accounts: the run does not say which of them it read.
 */
export async function withRefusedCopies(
  settings: ExtensionSettings,
  run: DocumentImportRunSummary,
): Promise<DocumentImportRunSummary> {
  if (run.refused !== undefined || !run.complete || run.failed === 0) return run
  const accounts = Object.values((await settings.get<RefusalsByAccount>(CUSTOMER_INVOICE_COPY_REFUSALS_KEY)) ?? {})
  if (accounts.length !== 1) return run
  const countedFrom = Date.parse(run.startedAt) - COPY_REFUSAL_RETRY_AFTER_MS
  const refusals = Object.values(accounts[0]).filter(
    (refusal) => isCopyRefusal(refusal) && Date.parse(refusal.at) >= countedFrom,
  )
  return { ...run, refused: Math.min(refusals.length, run.failed), refusedAnswers: refusedCopyAnswers(refusals) }
}
