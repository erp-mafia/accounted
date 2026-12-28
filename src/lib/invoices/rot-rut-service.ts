import type { SupabaseClient } from '@supabase/supabase-js'
import type { DeductionType, Invoice } from '@/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import {
  buildRotRutFile,
  evaluateInvoiceForFile,
  isPastRequestDeadline,
  type BegaranAnswers,
  type BegaranItemInput,
  type BuildRotRutFileResult,
  type ClaimBuyerSummary,
  type ClaimProperty,
  type RotRutBlocker,
  type RotRutBlockerCode,
} from './rot-rut-file'
import { evaluateGronTeknikClaim, type GronTeknikInstallation } from './gron-teknik-claim'
import { buildGronTeknikFile, type BuildGronTeknikFileResult } from './gron-teknik-file'
import { begaranRequiresAnswers } from './begaran-version'
import { companyRedovisare } from '@/lib/company/org-number'
import { FilingIdentityError } from '@/lib/invariants/org-number'
import { DEDUCTION_TYPE_LABELS, deductionKindsOf, type HusDeductionType } from '@/lib/bookkeeping/rot-rut-rules'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'

/**
 * Shared service behind the rot/rut payout-file API routes and the MCP tool
 * (gnubok_generate_rot_rut_file): one implementation of "which invoices can
 * go into a begäran" and "record the begäran", so the two surfaces can never
 * drift apart. Grön teknik invoices are listed from the same fetch
 * (listGronTeknikCandidates) and go in their own Begaran file, never a HUS
 * file; the begäran row is the same for every kind.
 */

export interface RotRutCandidateSummary {
  invoice_id: string
  invoice_number: string | null
  customer_name: string | null
  /** The first buyer's, when several share the invoice. */
  personnummer_last4: string
  /** Only when several buyers share the invoice: each with their part (one ärende each). */
  buyers?: ClaimBuyerSummary[]
  betalnings_datum: string
  pris_for_arbete: number
  begart_belopp: number
  /** Materialkostnad and Ovrigkostnad as the file states them, whole kronor incl. moms. */
  material_kostnad: number
  ovrig_kostnad: number
}

/**
 * A paid grön teknik invoice with the figures its ärenden carry in the
 * Begaran file (one per installation type). The buyer's full personnummer
 * is not here: only the file carries it.
 */
export interface GronTeknikCandidateSummary {
  invoice_id: string
  invoice_number: string | null
  customer_name: string | null
  /** The first buyer's, when several share the invoice. */
  personnummer_last4: string
  /** Only when several buyers share the invoice: each with their part. */
  buyers?: ClaimBuyerSummary[]
  betalnings_datum: string
  /** Fastighetsbeteckning, or lägenhetsnummer + the förening's orgnr. */
  property: ClaimProperty
  installations: GronTeknikInstallation[]
  ovrig_kostnad: number
  begart_belopp: number
  /** 31 January after the payment year has passed: too late to request. */
  past_deadline: boolean
  warnings: string[]
}

export interface RotRutBlockedSummary {
  invoice_id: string
  invoice_number: string | null
  customer_name: string | null
  code: RotRutBlockerCode | 'ALREADY_REQUESTED'
  message: string
}

/**
 * Invoices counted instead of listed: their deduction is a kind requested in
 * another e-tjänst (grön teknik on a ROT/RUT list, ROT/RUT on the grön teknik
 * list). An installer with a hundred grön teknik invoices a month would
 * otherwise see a hundred identical pointer rows under ROT. They are never
 * dropped: each one is listed on its own kind's list (#1884).
 */
export type OtherTypeCounts = Partial<Record<DeductionType, number>>

type InvoiceWithCustomer = Invoice & { customer?: { name?: string | null } | null }

/** Invoice statuses a candidate may carry. partially_paid is included because
 *  invoices settled through older payment paths can hold a fully paid
 *  customer share while the status never flipped to paid:
 *  evaluateInvoiceForFile decides via the derived customer share
 *  (total - paid_amount - deduction_total). */
const CANDIDATE_STATUSES = ['paid', 'partially_paid']

/** Request statuses where Skatteverkets beslut has been recorded: the claim is
 *  finished business, visible in the request history, so the invoice is
 *  deliberately omitted from both lists (see DECISIONS.md, #1884). Enumerated
 *  explicitly so a request status outside the known lifecycle can never make
 *  an invoice vanish silently: anything not decided here, and not
 *  cancelled/rejected (filtered out in the query), surfaces as
 *  ALREADY_REQUESTED. */
const DECIDED_REQUEST_STATUSES = ['paid', 'partially_paid']

interface ActiveRequest {
  name: string | null
  status: string
}

interface ActiveItemRow {
  id: string
  invoice_id: string
  request: { name?: string | null; status?: string } | null
}

/**
 * Every deduction-carrying invoice a list may show, plus the begäran that
 * holds each one. Two fetches so no candidate shape is invisible:
 *  - by header: deduction_total > 0, the classic shape;
 *  - by lines: invoices whose items carry deduction_type but whose header
 *    total was never written (older imports). The header filter would miss
 *    those entirely, which is exactly the silent drop this list must not
 *    have; they surface as DEDUCTION_TOTAL_MISSING.
 *
 * Every read pages through fetchAllRows: PostgREST caps one read at 1000
 * rows, and these sets only grow (decided invoices are still fetched and
 * dropped in memory, and a grön teknik invoice gets no begäran row until the
 * Begaran file exists). A capped read sorted oldest payment first silently
 * lost the NEWEST paid invoices, the ones still to request, and a capped
 * begäran read could make an invoice already requested look requestable.
 * Each read orders on a unique tail (id) so pages never skip or repeat a row.
 */
const log = createLogger('invoices/rot-rut-service')

/**
 * The verifikat lines of an invoice's payments, embedded in every invoice
 * read the begäran evaluates: paidToKassaAccount (rot-rut-file.ts) warns
 * when a payment was booked to a kassa account.
 */
const PAYMENT_LINES_EMBED =
  'payments:invoice_payments(journal_entry:journal_entries(lines:journal_entry_lines(account_number, debit_amount)))'

/**
 * The company's 12-digit identity for the buyer check (checkClaimBuyer), or
 * null when it cannot be read: the check is then left to Skatteverket's
 * e-tjänst, and nothing else waits on it.
 */
async function ownIdentityForBuyerCheck(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  try {
    return await companyRedovisare(supabase, companyId)
  } catch (error) {
    log.warn('rot/rut buyer check: company identity unreadable, left to the e-tjänst', {
      companyId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

async function fetchDeductionCandidates(
  supabase: SupabaseClient,
  companyId: string,
): Promise<
  | { ok: true; invoices: InvoiceWithCustomer[]; activeRequestByInvoice: Map<string, ActiveRequest> }
  | { ok: false; dbError: unknown }
> {
  let byHeader: InvoiceWithCustomer[]
  let byLines: InvoiceWithCustomer[]
  let activeItems: ActiveItemRow[]
  try {
    byHeader = await fetchAllRows<InvoiceWithCustomer>(
      ({ from, to }) =>
        supabase
          .from('invoices')
          .select(`*, items:invoice_items(*, article:articles(type)), customer:customers(id, name), ${PAYMENT_LINES_EMBED}`)
          .eq('company_id', companyId)
          .eq('document_type', 'invoice')
          .in('status', CANDIDATE_STATUSES)
          .gt('deduction_total', 0)
          .order('paid_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (row) => row.id },
    )

    byLines = await fetchAllRows<InvoiceWithCustomer>(
      ({ from, to }) =>
        supabase
          .from('invoices')
          .select(
            `*, items:invoice_items(*, article:articles(type)), customer:customers(id, name), deduction_lines:invoice_items!inner(deduction_type), ${PAYMENT_LINES_EMBED}`,
          )
          .eq('company_id', companyId)
          .eq('document_type', 'invoice')
          .in('status', CANDIDATE_STATUSES)
          .not('deduction_lines.deduction_type', 'is', null)
          .order('paid_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (row) => row.id },
    )

    // The select parser types the many-to-one embed as an array; PostgREST
    // returns the one parent row as an object, as ActiveItemRow says.
    const activeRows = await fetchAllRows(
      ({ from, to }) =>
        supabase
          .from('rot_rut_payout_request_items')
          .select('id, invoice_id, request:rot_rut_payout_requests!inner(id, name, status, company_id)')
          .eq('request.company_id', companyId)
          .not('request.status', 'in', '("cancelled","rejected")')
          .order('id', { ascending: true })
          .range(from, to),
      { dedupeBy: (row) => row.id },
    )
    activeItems = activeRows as unknown as ActiveItemRow[]
  } catch (dbError) {
    return { ok: false, dbError }
  }

  const invoiceById = new Map<string, InvoiceWithCustomer>()
  for (const row of [...byHeader, ...byLines]) {
    if (!invoiceById.has(row.id)) invoiceById.set(row.id, row)
  }
  // Deterministic order across the merged sets: oldest payment first
  // (matching the old single-query order), date-less rows last.
  const invoices = [...invoiceById.values()].sort((a, b) => {
    const aKey = a.paid_at ? String(a.paid_at) : '9999'
    const bKey = b.paid_at ? String(b.paid_at) : '9999'
    return aKey === bKey ? a.id.localeCompare(b.id) : aKey < bKey ? -1 : 1
  })

  const activeRequestByInvoice = new Map<string, ActiveRequest>()
  for (const row of activeItems) {
    activeRequestByInvoice.set(row.invoice_id, {
      name: row.request?.name ?? null,
      status: row.request?.status ?? '',
    })
  }

  return { ok: true, invoices, activeRequestByInvoice }
}

/**
 * In-flight begäran (generated but maybe never uploaded, or awaiting
 * beslut): the invoice is spoken for, say so instead of vanishing. A request
 * status outside the known lifecycle gets the generic message: being held
 * with a vague reason still beats disappearing.
 */
function alreadyRequested(invoice: InvoiceWithCustomer, holdingRequest: ActiveRequest): RotRutBlockedSummary {
  const requestLabel = holdingRequest.name ? `begäran "${holdingRequest.name}"` : 'en begäran'
  return {
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number ?? null,
    customer_name: invoice.customer?.name ?? null,
    code: 'ALREADY_REQUESTED',
    message:
      holdingRequest.status === 'generated'
        ? `Fakturan ingår redan i ${requestLabel} som är skapad men inte uppladdad. Ladda upp filen hos Skatteverket, eller avbryt begäran för att ta med fakturan i en ny fil.`
        : holdingRequest.status === 'submitted'
          ? `Fakturan ingår redan i ${requestLabel} som väntar på Skatteverkets beslut.`
          : `Fakturan ingår redan i ${requestLabel}.`,
  }
}

function blockedSummary(invoice: InvoiceWithCustomer, blocker: RotRutBlocker): RotRutBlockedSummary {
  return {
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number ?? null,
    customer_name: invoice.customer?.name ?? null,
    code: blocker.code,
    message: blocker.message,
  }
}

function countOtherKinds(counts: OtherTypeCounts, kinds: DeductionType[]): void {
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1
}

/**
 * Deduction-carrying invoices evaluated against the file rules. Never drops
 * an invoice silently: every fetched candidate lands in `eligible` or in
 * `blocked` with the exact reason, including "the deduction is the other
 * type" (NO_DEDUCTION_OF_TYPE, so the ROT view can point at the RUT list and
 * vice versa) and "already part of an in-flight begäran" (ALREADY_REQUESTED,
 * for generated/submitted requests), or is counted in `other_type_counts`
 * when its deduction is grön teknik (listed by listGronTeknikCandidates).
 * The single deliberate omission is an invoice whose begäran has been
 * decided (request status paid or partially_paid): that claim is finished
 * business, visible in the request history, not a drop-out anyone needs
 * explained.
 */
export async function listRotRutCandidates(
  supabase: SupabaseClient,
  companyId: string,
  type: HusDeductionType,
  // Europe/Stockholm, not UTC: this date gates FUTURE_PAYMENT_DATE and the
  // 31 January begäran deadline, both defined by Swedish calendar days.
  today = todayIsoStockholm(),
): Promise<
  | {
      ok: true
      eligible: RotRutCandidateSummary[]
      blocked: RotRutBlockedSummary[]
      other_type_counts: OtherTypeCounts
    }
  | { ok: false; dbError: unknown }
> {
  const fetched = await fetchDeductionCandidates(supabase, companyId)
  if (!fetched.ok) return fetched
  const utforare = await ownIdentityForBuyerCheck(supabase, companyId)

  const eligible: RotRutCandidateSummary[] = []
  const blocked: RotRutBlockedSummary[] = []
  const otherTypeCounts: OtherTypeCounts = {}

  for (const invoice of fetched.invoices) {
    const activeRequest = fetched.activeRequestByInvoice.get(invoice.id)
    // Decided begäran (request status paid/partially_paid, enumerated
    // explicitly in DECIDED_REQUEST_STATUSES) first, before ANY
    // classification: the claim is finished business on every tab, so the
    // invoice must vanish from both lists. Checking wrong-type first would
    // resurface every historically decided invoice forever in the OTHER
    // type's blocked list.
    if (activeRequest && DECIDED_REQUEST_STATUSES.includes(activeRequest.status)) continue
    const holdingRequest = activeRequest ?? null

    // A grön teknik invoice is counted, not listed: it is requested in its
    // own e-tjänst and appears on the grön teknik list.
    const kinds = deductionKindsOf(invoice.items ?? [])
    if (kinds.length > 0 && kinds.every((kind) => kind === 'gron_teknik')) {
      countOtherKinds(otherTypeCounts, kinds)
      continue
    }

    const result = evaluateInvoiceForFile(type, invoice, { today, utforare })

    // Wrong-type next: even when the invoice sits in an in-flight begäran,
    // the useful fact under THIS type is that it belongs to the other list
    // (where it shows as ALREADY_REQUESTED).
    if (!result.ok && result.blocker.code === 'NO_DEDUCTION_OF_TYPE') {
      blocked.push(blockedSummary(invoice, result.blocker))
      continue
    }

    if (holdingRequest) {
      blocked.push(alreadyRequested(invoice, holdingRequest))
      continue
    }

    if (result.ok) {
      eligible.push({
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number ?? null,
        customer_name: invoice.customer?.name ?? null,
        personnummer_last4: result.value.arende.personnummer_last4,
        ...(result.buyers ? { buyers: result.buyers } : {}),
        betalnings_datum: result.value.arende.betalnings_datum,
        pris_for_arbete: result.value.arende.pris_for_arbete,
        begart_belopp: result.value.arende.begart_belopp,
        material_kostnad: result.value.arende.material_kostnad,
        ovrig_kostnad: result.value.arende.ovrig_kostnad,
      })
    } else {
      blocked.push(blockedSummary(invoice, result.blocker))
    }
  }

  return { ok: true, eligible, blocked, other_type_counts: otherTypeCounts }
}

/**
 * Grön teknik invoices evaluated with evaluateGronTeknikClaim: eligible ones
 * carry the figures each ärende needs, blocked ones the first reason.
 * ROT/RUT invoices are counted in `other_type_counts` (they are listed under
 * ROT and RUT). An invoice in a begäran (the grön teknik file records one,
 * like the HUS file) is blocked as ALREADY_REQUESTED, or left out once
 * decided, exactly as on the ROT/RUT lists.
 *
 * Newest payment first, as this list has always been ordered.
 */
export async function listGronTeknikCandidates(
  supabase: SupabaseClient,
  companyId: string,
  today = todayIsoStockholm(),
): Promise<
  | {
      ok: true
      eligible: GronTeknikCandidateSummary[]
      blocked: RotRutBlockedSummary[]
      other_type_counts: OtherTypeCounts
    }
  | { ok: false; dbError: unknown }
> {
  const fetched = await fetchDeductionCandidates(supabase, companyId)
  if (!fetched.ok) return fetched
  const utforare = await ownIdentityForBuyerCheck(supabase, companyId)

  const eligible: GronTeknikCandidateSummary[] = []
  const blocked: RotRutBlockedSummary[] = []
  const otherTypeCounts: OtherTypeCounts = {}

  for (const invoice of fetched.invoices) {
    const activeRequest = fetched.activeRequestByInvoice.get(invoice.id)
    if (activeRequest && DECIDED_REQUEST_STATUSES.includes(activeRequest.status)) continue

    const kinds = deductionKindsOf(invoice.items ?? [])
    if (!kinds.includes('gron_teknik')) {
      countOtherKinds(otherTypeCounts, kinds)
      continue
    }

    if (activeRequest) {
      blocked.push(alreadyRequested(invoice, activeRequest))
      continue
    }

    const result = evaluateGronTeknikClaim(invoice, { today, utforare })
    if (!result.ok) {
      blocked.push(blockedSummary(invoice, result.blocker))
      continue
    }
    eligible.push({
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number ?? null,
      customer_name: invoice.customer?.name ?? null,
      personnummer_last4: result.value.personnummer_last4,
      ...(result.buyers ? { buyers: result.buyers } : {}),
      betalnings_datum: result.value.betalnings_datum,
      property: result.value.property,
      installations: result.value.installations,
      ovrig_kostnad: result.value.ovrig_kostnad,
      begart_belopp: result.value.begart_belopp,
      past_deadline: isPastRequestDeadline(result.value.betalnings_datum, today),
      warnings: result.value.warnings,
    })
  }

  // The fetch order is oldest payment first (stable, id-tied); reverse it
  // with the same tie-break so equal dates keep a deterministic order.
  eligible.sort((a, b) =>
    a.betalnings_datum === b.betalnings_datum
      ? b.invoice_id.localeCompare(a.invoice_id)
      : a.betalnings_datum < b.betalnings_datum
        ? 1
        : -1,
  )

  return { ok: true, eligible, blocked, other_type_counts: otherTypeCounts }
}

/**
 * NamnPaBegaran when the user gives none: the kind and the day, inside the
 * 16 characters both schemas allow. "Grön teknik 2026-11-23" would be cut to
 * "Grön teknik 2026", so grön teknik is "GT" (its e-tjänst holds nothing else).
 */
function defaultRequestName(type: DeductionType, today: string): string {
  return `${type === 'gron_teknik' ? 'GT' : DEDUCTION_TYPE_LABELS[type].short} ${today}`
}

export type CreateRotRutRequestResult =
  | { ok: true; request: Record<string, unknown>; file: BuildRotRutFileResult | BuildGronTeknikFileResult }
  | {
      ok: false
      code:
        | 'ROT_RUT_REQUEST_NOT_FOUND'
        | 'ROT_RUT_COMPANY_ORG_NUMBER_INVALID'
        | 'ROT_RUT_NO_ELIGIBLE_INVOICES'
        | 'ROT_RUT_INVOICES_BLOCKED'
        | 'ROT_RUT_INVOICE_CONFLICT'
        | 'ROT_RUT_FILE_CREATE_FAILED'
      blockers?: RotRutBlocker[]
      missingInvoiceIds?: string[]
    }

interface RequestItemRow {
  request_id: string
  invoice_id: string
  requested_amount: number
  underentreprenor?: boolean
  bemanningsforetag?: boolean
}

/** The answer columns of a request item: none when the file stated no answers. */
function answerColumns(answers: BegaranAnswers | null): Pick<RequestItemRow, 'underentreprenor' | 'bemanningsforetag'> {
  return answers ? { underentreprenor: answers.underentreprenor, bemanningsforetag: answers.bemanningsforetag } : {}
}

/**
 * Insert a begäran's items. Vercel ships the code before the migration that
 * adds the answer columns reaches prod: while they are missing (42703, or
 * PostgREST's PGRST204), the items go in without them, as before, and the
 * archived file still holds the answers it stated.
 */
async function insertRequestItems(
  supabase: SupabaseClient,
  rows: RequestItemRow[],
): Promise<{ code?: string; message?: string } | null> {
  const insert = (withAnswers: boolean) =>
    supabase
      .from('rot_rut_payout_request_items')
      .insert(rows.map((row) => (withAnswers ? row : { request_id: row.request_id, invoice_id: row.invoice_id, requested_amount: row.requested_amount })))
  const { error } = await insert(true)
  if (!error) return null
  const code = (error as { code?: string }).code
  if (code !== '42703' && code !== 'PGRST204') return error
  const { error: retryError } = await insert(false)
  return retryError ?? null
}

/**
 * Generate the begäran file for the given invoices and record the request +
 * items. All-or-nothing: any blocked invoice rejects the whole call with the
 * per-invoice blockers. The DB trigger enforce_single_active_rot_rut_request
 * stays the authoritative double-request guard (surfaced as INVOICE_CONFLICT).
 *
 * Archiving the file is a separate step (archiveRotRutPayoutFile), because
 * the surfaces treat a failed archive differently: the web route returns the
 * XML inline and archives best-effort, the MCP tool can deliver the file only
 * through the archive.
 *
 * From 2027-01-01 (begaranRequiresAnswers) the file is Begaran.xsd V1.1 for
 * every kind: it names the company as Utforare, and each invoice needs the
 * user's two answers (`answers`; MISSING_ANSWERS otherwise), which its
 * request item keeps.
 */
export async function createRotRutPayoutRequest(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  params: {
    type: DeductionType
    invoiceIds: string[]
    name?: string
    today?: string
    /** Whether underentreprenörer and bemanningsföretag were used, per invoice. */
    answers?: readonly BegaranItemInput[]
  },
): Promise<CreateRotRutRequestResult> {
  const today = params.today ?? todayIsoStockholm()
  // NamnPaBegaran is an xs:token: Skatteverket collapses its whitespace, and
  // the beslut import finds the begäran by that name again. Stored as sent.
  const given = params.name?.replace(/\s+/g, ' ').trim()
  const name = (given || defaultRequestName(params.type, today)).slice(0, 16).trimEnd()

  const { data: invoices, error: invoicesError } = await supabase
    .from('invoices')
    .select(`*, items:invoice_items(*, article:articles(type)), ${PAYMENT_LINES_EMBED}`)
    .eq('company_id', companyId)
    .eq('document_type', 'invoice')
    .in('id', params.invoiceIds)

  if (invoicesError) {
    return { ok: false, code: 'ROT_RUT_FILE_CREATE_FAILED' }
  }
  const foundIds = new Set((invoices ?? []).map((i) => i.id))
  const missing = params.invoiceIds.filter((id) => !foundIds.has(id))
  if (missing.length > 0) {
    return { ok: false, code: 'ROT_RUT_REQUEST_NOT_FOUND', missingInvoiceIds: missing }
  }

  const fileInput = { name, invoices: (invoices ?? []) as unknown as Invoice[], today, answers: params.answers }
  // The Begaran file (grön teknik, and from 2027-01-01 V1.1 for rot and rut
  // too) names the company as Utforare, and the e-tjänst refuses a file
  // whose org number is not the company's own.
  let utforare: string | undefined
  if (params.type === 'gron_teknik' || begaranRequiresAnswers(today)) {
    let redovisare: string | null
    try {
      redovisare = await companyRedovisare(supabase, companyId)
    } catch (error) {
      if (error instanceof FilingIdentityError) return { ok: false, code: 'ROT_RUT_COMPANY_ORG_NUMBER_INVALID' }
      return { ok: false, code: 'ROT_RUT_FILE_CREATE_FAILED' }
    }
    if (!redovisare) return { ok: false, code: 'ROT_RUT_COMPANY_ORG_NUMBER_INVALID' }
    utforare = redovisare
  }
  // A V6 file (made before 2027-01-01) names no utförare and reads no
  // identity: the buyer check against the utförare runs from the V1.1 file
  // on, and the e-tjänst runs it on every begäran.
  let file: BuildRotRutFileResult | BuildGronTeknikFileResult
  if (params.type === 'gron_teknik') {
    // Read above: a grön teknik file always names the company.
    if (!utforare) return { ok: false, code: 'ROT_RUT_COMPANY_ORG_NUMBER_INVALID' }
    file = buildGronTeknikFile({ ...fileInput, utforare })
  } else {
    file = buildRotRutFile({ ...fileInput, type: params.type, utforare })
  }

  if (!file.xml) {
    return { ok: false, code: 'ROT_RUT_NO_ELIGIBLE_INVOICES', blockers: file.blockers }
  }
  if (file.blockers.length > 0) {
    return { ok: false, code: 'ROT_RUT_INVOICES_BLOCKED', blockers: file.blockers }
  }

  const { data: payoutRequest, error: insertError } = await supabase
    .from('rot_rut_payout_requests')
    .insert({
      company_id: companyId,
      user_id: userId,
      deduction_type: params.type,
      name,
      status: 'generated',
      requested_total: file.requested_total,
      file_name: file.file_name,
    })
    .select()
    .single()

  if (insertError || !payoutRequest) {
    return { ok: false, code: 'ROT_RUT_FILE_CREATE_FAILED' }
  }

  // One item per invoice: a grön teknik invoice with two installation types,
  // or an invoice two buyers share, is two ärenden in the file but one
  // invoice in the begäran. Each item
  // keeps the two answers the file states for its invoice (null before
  // 2027-01-01, when the file cannot state them).
  const itemRows = new Map<string, RequestItemRow>()
  for (const a of file.arenden) {
    const row = itemRows.get(a.invoice_id)
    if (row) {
      row.requested_amount += a.begart_belopp
      continue
    }
    itemRows.set(a.invoice_id, {
      request_id: payoutRequest.id,
      invoice_id: a.invoice_id,
      requested_amount: a.begart_belopp,
      ...answerColumns(a.answers),
    })
  }
  const itemsError = await insertRequestItems(supabase, Array.from(itemRows.values()))

  if (itemsError) {
    // Roll back the header row: without items the request is meaningless.
    await supabase.from('rot_rut_payout_requests').delete().eq('id', payoutRequest.id)
    const conflict =
      (itemsError as { code?: string }).code === '23505' ||
      itemsError.message?.includes('active rot/rut payout request')
    return { ok: false, code: conflict ? 'ROT_RUT_INVOICE_CONFLICT' : 'ROT_RUT_FILE_CREATE_FAILED' }
  }

  return { ok: true, request: payoutRequest, file }
}

/**
 * Archive a generated begäran file as räkenskapsinformation (7-year retention
 * through the document WORM chain) and point the begäran at it, so the
 * ROT/RUT page can download it again. Throws when the file cannot be stored.
 * A failed pointer update does not throw: the file is archived either way,
 * and `linked: false` says the begäran does not name it yet.
 */
export async function archiveRotRutPayoutFile(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  requestId: string,
  file: { xml: string; file_name: string },
): Promise<{ documentId: string; storagePath: string; linked: boolean }> {
  const buffer = new TextEncoder().encode(file.xml).buffer as ArrayBuffer
  const doc = await uploadDocument(
    supabase,
    userId,
    companyId,
    { name: file.file_name, buffer },
    { upload_source: 'system' },
  )
  const { error } = await supabase
    .from('rot_rut_payout_requests')
    .update({ file_document_id: doc.id })
    .eq('id', requestId)
    .eq('company_id', companyId)
  return { documentId: doc.id, storagePath: doc.storage_path, linked: !error }
}
