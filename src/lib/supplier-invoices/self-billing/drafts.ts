/**
 * Self-billing drafts (#4105): a självfaktura prepared without a number and
 * numbered when it is issued, so a person can review each one first.
 *
 * An issued self-billing invoice carries a löpnummer from the company's series
 * that uniquely identifies it (ML 2023:200 17 kap 24 § p.2), drawn inside the
 * INSERT of the supplier_invoices row (assign_self_billing_number). A draft
 * is therefore not a supplier invoice: it lives in self_billing_drafts,
 * holding the registration exactly as POST /supplier-invoices takes it, and
 * nothing in it is numbered, posted or archived. Deleting one leaves no gap.
 *
 * Issuing runs the one registration path (createSupplierInvoice) with the
 * stored body, so the number, the frozen parties, the verifikat and the
 * archived document are what a direct registration makes, then removes the
 * draft. A compare-and-set claim (issuing_since) keeps a double click from
 * issuing twice; the invoice carries the draft's id under a unique index, so
 * a claim retried after a crash finds the invoice instead of making another.
 *
 * Every door (the dashboard routes, the v1 operations) calls these, so the
 * rules live once.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '@/lib/supplier-invoices/create'
import { keptInvoiceAnswer } from '@/lib/supplier-invoices/kept-invoice'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { loadSelfBillingBranding } from './branding'
import { renderSelfBillingPdfBuffer, selfBillingPdfFilename } from './render'

/** A claim older than this is a crashed issue, not one in flight: the routes give up long before. */
export const SELF_BILLING_DRAFT_STALE_CLAIM_MS = 5 * 60 * 1000

const DRAFT_COLUMNS =
  'id, supplier_id, payload, invoice_date, due_date, currency, subtotal, vat_amount, total, self_billing_agreement_ref, created_by, issuing_since, created_at, supplier:suppliers(name)'

interface DraftRow {
  id: string
  supplier_id: string
  payload: unknown
  invoice_date: string
  due_date: string
  currency: string
  subtotal: number | string
  vat_amount: number | string
  total: number | string
  self_billing_agreement_ref: string
  created_by: string | null
  issuing_since: string | null
  created_at: string
  supplier: { name: string | null } | Array<{ name: string | null }> | null
}

export interface SelfBillingDraftView {
  id: string
  supplier_id: string
  supplier_name: string | null
  invoice_date: string
  due_date: string
  currency: string
  subtotal: number
  vat_amount: number
  total: number
  self_billing_agreement_ref: string
  /** An issue of this draft is running right now. */
  issuing: boolean
  created_by: string | null
  created_at: string
}

export interface SelfBillingDraftIssued {
  draft_id: string
  supplier_invoice_id: string
  /** The number drawn from the company's self-billing series, e.g. SF-007. */
  supplier_invoice_number: string | null
  self_billing_number: number | null
  status: string
  document_id: string | null
  registration_journal_entry_id: string | null
  /** The draft had been issued already (a retried issue): this is that invoice. */
  already_issued: boolean
}

type Failure = Extract<OperationOutcome<unknown>, { ok: false }>

/** A claim set before this moment is a crashed issue's. */
function staleClaimBefore(now: number = Date.now()): string {
  return new Date(now - SELF_BILLING_DRAFT_STALE_CLAIM_MS).toISOString()
}

function isFreshClaim(issuingSince: string | null, now: number = Date.now()): boolean {
  if (!issuingSince) return false
  const at = Date.parse(issuingSince)
  return Number.isFinite(at) && now - at < SELF_BILLING_DRAFT_STALE_CLAIM_MS
}

function toView(row: DraftRow): SelfBillingDraftView {
  const supplier = Array.isArray(row.supplier) ? row.supplier[0] : row.supplier
  return {
    id: row.id,
    supplier_id: row.supplier_id,
    supplier_name: supplier?.name ?? null,
    invoice_date: row.invoice_date,
    due_date: row.due_date,
    currency: row.currency,
    subtotal: Number(row.subtotal),
    vat_amount: Number(row.vat_amount),
    total: Number(row.total),
    self_billing_agreement_ref: row.self_billing_agreement_ref,
    issuing: isFreshClaim(row.issuing_since),
    created_by: row.created_by,
    created_at: row.created_at,
  }
}

async function readDraft(
  supabase: SupabaseClient,
  companyId: string,
  draftId: string,
): Promise<{ ok: true; row: DraftRow | null } | { ok: false; error: unknown }> {
  const { data, error } = await supabase
    .from('self_billing_drafts')
    .select(DRAFT_COLUMNS)
    .eq('id', draftId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) return { ok: false, error }
  return { ok: true, row: (data as unknown as DraftRow | null) ?? null }
}

const notFound = (): Failure => ({ ok: false, code: 'SI_SELF_BILL_DRAFT_NOT_FOUND' })
const internal = (error: unknown): Failure => ({ ok: false, code: 'INTERNAL_ERROR', error })

/**
 * The stored body, read again through the registration schema: a draft saved
 * under an older contract, or written past the service, is refused before it
 * reaches the registration.
 */
function draftBody(row: DraftRow): { ok: true; body: CreateSupplierInvoiceInput } | Failure {
  const parsed = CreateSupplierInvoiceSchema.safeParse(row.payload)
  if (!parsed.success || parsed.data.is_self_billed !== true || parsed.data.supplier_id !== row.supplier_id) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: {
        reason: 'self_billing_draft_unreadable',
        message: 'The stored draft is no longer a valid self-billing registration: delete it and create it again.',
        ...(parsed.success ? {} : { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })) }),
      },
    }
  }
  return { ok: true, body: parsed.data }
}

// ---------------------------------------------------------------------------
// Create, list, read, delete
// ---------------------------------------------------------------------------

/**
 * Save a self-billing registration as a draft. Every rule of the
 * registration runs first (its dry run), so a draft that is saved can be
 * issued as it stands today; nothing is numbered, posted or archived, which
 * is why a register-only caller may save one.
 */
export async function createSelfBillingDraft(
  ctx: OperationContext,
  body: CreateSupplierInvoiceInput,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<SelfBillingDraftView>> {
  const { supabase, companyId, userId, log } = ctx
  if (body.is_self_billed !== true) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { field: 'is_self_billed', message: 'A self-billing draft is a self-billing registration: send is_self_billed: true.' },
    }
  }
  const check = await createSupplierInvoice({ supabase, companyId, userId, log }, body, { dryRun: true })
  if (!check.ok) return check
  if (!check.dryRun) return internal(new Error('self-billing draft: the registration check did not run as a dry run'))
  const preview = check.preview
  if (!preview.self_billing_agreement_ref) return { ok: false, code: 'SI_SELF_BILL_AGREEMENT_MISSING', details: { supplier_id: body.supplier_id } }

  // What the list shows: the registration as it came to when the draft was saved.
  const summary = {
    supplier_id: body.supplier_id,
    invoice_date: preview.invoice_date,
    due_date: preview.due_date,
    currency: preview.currency,
    subtotal: preview.subtotal,
    vat_amount: preview.vat_amount,
    total: preview.total,
    self_billing_agreement_ref: preview.self_billing_agreement_ref,
  }
  if (options.dryRun) {
    // The draft that would be saved, and what issuing it today would register.
    return { ok: true, dryRun: true, preview: { draft: summary, registration: preview } }
  }

  const { data, error } = await supabase
    .from('self_billing_drafts')
    .insert({
      company_id: companyId,
      supplier_id: summary.supplier_id,
      payload: body,
      invoice_date: summary.invoice_date,
      due_date: summary.due_date,
      currency: summary.currency,
      subtotal: summary.subtotal,
      vat_amount: summary.vat_amount,
      total: summary.total,
      self_billing_agreement_ref: summary.self_billing_agreement_ref,
      created_by: userId,
    })
    .select(DRAFT_COLUMNS)
    .single()
  if (error || !data) return internal(error ?? new Error('self-billing draft insert returned no row'))
  return { ok: true, data: toView(data as unknown as DraftRow), created: true }
}

/** The company's drafts, oldest first: the order they wait to be reviewed in. */
export async function listSelfBillingDrafts(ctx: OperationContext): Promise<OperationOutcome<{ drafts: SelfBillingDraftView[] }>> {
  const { supabase, companyId } = ctx
  try {
    const rows = await fetchAllRows<DraftRow>(({ from, to }) =>
      supabase
        .from('self_billing_drafts')
        .select(DRAFT_COLUMNS)
        .eq('company_id', companyId)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    )
    return { ok: true, data: { drafts: rows.map(toView) } }
  } catch (err) {
    return internal(err)
  }
}

/** One draft, with the registration it holds. */
export async function getSelfBillingDraft(
  ctx: OperationContext,
  draftId: string,
): Promise<OperationOutcome<SelfBillingDraftView & { registration: unknown }>> {
  const read = await readDraft(ctx.supabase, ctx.companyId, draftId)
  if (!read.ok) return internal(read.error)
  if (!read.row) return notFound()
  return { ok: true, data: { ...toView(read.row), registration: read.row.payload } }
}

/** Delete a draft. No number was drawn, so nothing is left behind; an issue in progress is waited for. */
export async function deleteSelfBillingDraft(
  ctx: OperationContext,
  draftId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<{ id: string; deleted: true }>> {
  const { supabase, companyId } = ctx
  const read = await readDraft(supabase, companyId, draftId)
  if (!read.ok) return internal(read.error)
  if (!read.row) return notFound()
  if (isFreshClaim(read.row.issuing_since)) return { ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' }
  if (options.dryRun) return { ok: true, dryRun: true, preview: { id: draftId, deleted: true, draft: toView(read.row) } }

  // Only a draft no issue holds, or one whose claim is a crashed issue's:
  // two plain filters, each one atomic statement.
  const free = await supabase
    .from('self_billing_drafts')
    .delete()
    .eq('id', draftId)
    .eq('company_id', companyId)
    .is('issuing_since', null)
    .select('id')
  let { data, error } = free
  if (!error && (data ?? []).length === 0) {
    const crashed = await supabase
      .from('self_billing_drafts')
      .delete()
      .eq('id', draftId)
      .eq('company_id', companyId)
      .lt('issuing_since', staleClaimBefore())
      .select('id')
    data = crashed.data
    error = crashed.error
  }
  if (error) return internal(error)
  if ((data ?? []).length === 0) {
    // Taken by an issue between the read and the delete, or gone already.
    const again = await readDraft(supabase, companyId, draftId)
    if (again.ok && again.row) return { ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' }
    return notFound()
  }
  return { ok: true, data: { id: draftId, deleted: true } }
}

// ---------------------------------------------------------------------------
// Issue
// ---------------------------------------------------------------------------

interface IssuedRow {
  id: string
  supplier_invoice_number: string | null
  self_billing_number: number | null
  status: string
  document_id: string | null
  registration_journal_entry_id: string | null
  /** Read by invoiceIssuedFrom: whether it has rows to book. */
  items?: Array<{ id: string }> | null
}

/** The invoice a draft was issued from, if one exists. */
async function invoiceIssuedFrom(
  supabase: SupabaseClient,
  companyId: string,
  draftId: string,
): Promise<{ ok: true; row: IssuedRow | null } | { ok: false; error: unknown }> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id, supplier_invoice_number, self_billing_number, status, document_id, registration_journal_entry_id, items:supplier_invoice_items(id)')
    .eq('company_id', companyId)
    .eq('self_billing_draft_id', draftId)
    .maybeSingle()
  if (error) return { ok: false, error }
  return { ok: true, row: (data as IssuedRow | null) ?? null }
}

/**
 * Kept by a registration whose verifikat could not be looked up when it failed
 * (SI_CREATE_KEPT_UNBOOKED): neither booked nor archived, so nothing says it was
 * issued in full. Bokför on the invoice settles it, and the draft goes after;
 * without rows, support does (keptInvoiceAnswer).
 */
function keptUnbooked(row: IssuedRow): boolean {
  return row.status === 'registered' && !row.registration_journal_entry_id && !row.document_id
}

const keptUnbookedRefusal = (row: IssuedRow) =>
  keptInvoiceAnswer({ id: row.id, number: row.supplier_invoice_number, selfBilled: true, withoutRows: !row.items?.length })

function issuedView(draftId: string, row: IssuedRow, alreadyIssued: boolean): SelfBillingDraftIssued {
  return {
    draft_id: draftId,
    supplier_invoice_id: row.id,
    supplier_invoice_number: row.supplier_invoice_number,
    self_billing_number: row.self_billing_number,
    status: row.status,
    document_id: row.document_id,
    registration_journal_entry_id: row.registration_journal_entry_id,
    already_issued: alreadyIssued,
  }
}

/** Remove an issued draft. Its invoice exists, so a failure only leaves a draft that the next issue settles. */
async function removeIssuedDraft(ctx: OperationContext, draftId: string): Promise<void> {
  const { error } = await ctx.supabase
    .from('self_billing_drafts')
    .delete()
    .eq('id', draftId)
    .eq('company_id', ctx.companyId)
  if (error) ctx.log.error('self-billing draft issued but not removed', error as unknown as Error, { draftId })
}

/**
 * Issue a draft: the registration runs with the stored body and draws the
 * number from the company's series, posts the verifikat and archives the
 * document, exactly as a direct registration does, and the draft goes.
 * A draft issued already (a retried claim) answers that invoice.
 */
export async function issueSelfBillingDraft(
  ctx: OperationContext,
  draftId: string,
  options: { dryRun?: boolean } = {},
): Promise<OperationOutcome<SelfBillingDraftIssued>> {
  const { supabase, companyId, userId, log } = ctx
  const read = await readDraft(supabase, companyId, draftId)
  if (!read.ok) return internal(read.error)
  if (!read.row) return notFound()

  // An earlier issue that went through but never removed the draft.
  const prior = await invoiceIssuedFrom(supabase, companyId, draftId)
  if (!prior.ok) return internal(prior.error)
  if (prior.row && prior.row.status !== 'reversed') {
    if (keptUnbooked(prior.row)) return keptUnbookedRefusal(prior.row)
    if (options.dryRun) return { ok: false, code: 'SI_SELF_BILL_DRAFT_ALREADY_ISSUED', details: { supplier_invoice_id: prior.row.id } }
    await removeIssuedDraft(ctx, draftId)
    return { ok: true, data: issuedView(draftId, prior.row, true) }
  }

  const parsed = draftBody(read.row)
  if (!parsed.ok) return parsed
  if (isFreshClaim(read.row.issuing_since)) return { ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' }

  if (options.dryRun) {
    const check = await createSupplierInvoice({ supabase, companyId, userId, log }, parsed.body, { dryRun: true })
    if (!check.ok) return check
    if (!check.dryRun) return internal(new Error('self-billing draft: the issue check did not run as a dry run'))
    return { ok: true, dryRun: true, preview: { draft_id: draftId, ...check.preview } }
  }

  // A registration that was undone (its booking failed and was reversed)
  // keeps its number in the series but issued nothing: the draft may be
  // issued again, so that invoice lets go of it.
  if (prior.row) {
    const { error } = await supabase
      .from('supplier_invoices')
      .update({ self_billing_draft_id: null })
      .eq('id', prior.row.id)
      .eq('company_id', companyId)
    if (error) return internal(error)
  }

  // The compare-and-set: a free draft, or one whose claim is a crashed
  // issue's. Two plain filters, each one atomic statement.
  const claimedAt = new Date().toISOString()
  const free = await supabase
    .from('self_billing_drafts')
    .update({ issuing_since: claimedAt })
    .eq('id', draftId)
    .eq('company_id', companyId)
    .is('issuing_since', null)
    .select('id')
  let { data: claimed, error: claimError } = free
  if (!claimError && (claimed ?? []).length === 0) {
    const crashed = await supabase
      .from('self_billing_drafts')
      .update({ issuing_since: claimedAt })
      .eq('id', draftId)
      .eq('company_id', companyId)
      .lt('issuing_since', staleClaimBefore())
      .select('id')
    claimed = crashed.data
    claimError = crashed.error
  }
  if (claimError) return internal(claimError)
  if ((claimed ?? []).length === 0) {
    const again = await readDraft(supabase, companyId, draftId)
    if (again.ok && again.row) return { ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' }
    return notFound()
  }

  const result = await createSupplierInvoice({ supabase, companyId, userId, log }, parsed.body, { selfBillingDraftId: draftId })
  if (!result.ok) {
    if (result.code === 'SI_SELF_BILL_DRAFT_ALREADY_ISSUED') {
      const issued = await invoiceIssuedFrom(supabase, companyId, draftId)
      if (issued.ok && issued.row) {
        await removeIssuedDraft(ctx, draftId)
        return { ok: true, data: issuedView(draftId, issued.row, true) }
      }
    }
    // Nothing was issued: the draft can be issued again.
    const { error: releaseError } = await supabase
      .from('self_billing_drafts')
      .update({ issuing_since: null })
      .eq('id', draftId)
      .eq('company_id', companyId)
      .eq('issuing_since', claimedAt)
    if (releaseError) log.error('self-billing draft claim not released after a refused issue', releaseError as unknown as Error, { draftId })
    return result
  }
  if (result.dryRun) return internal(new Error('self-billing draft: the issue ran as a dry run'))

  await removeIssuedDraft(ctx, draftId)
  const invoice = result.invoice as unknown as IssuedRow & { registration_journal_entry_id?: string | null }
  return {
    ok: true,
    data: issuedView(
      draftId,
      {
        id: invoice.id,
        supplier_invoice_number: invoice.supplier_invoice_number ?? null,
        self_billing_number: invoice.self_billing_number ?? null,
        status: invoice.status,
        document_id: invoice.document_id ?? null,
        registration_journal_entry_id: result.registrationJournalEntryId,
      },
      false,
    ),
    ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}

// ---------------------------------------------------------------------------
// Preview document
// ---------------------------------------------------------------------------

export type SelfBillingDraftPdfOutcome =
  | { ok: true; buffer: Buffer; filename: string }
  | Failure

/**
 * The draft as its document would print if it were issued now, stamped
 * UTKAST and with "Tilldelas vid utfärdande" where the number goes: the same
 * registration check computes the lines and freezes the parties as they are
 * today. A draft the registration would refuse answers that refusal.
 */
export async function renderSelfBillingDraftPdf(
  ctx: OperationContext,
  draftId: string,
): Promise<SelfBillingDraftPdfOutcome> {
  const { supabase, companyId, userId, log } = ctx
  const read = await readDraft(supabase, companyId, draftId)
  if (!read.ok) return internal(read.error)
  if (!read.row) return notFound()
  const parsed = draftBody(read.row)
  if (!parsed.ok) return parsed

  const check = await createSupplierInvoice({ supabase, companyId, userId, log }, parsed.body, { dryRun: true })
  if (!check.ok) return check
  if (!check.dryRun || !check.selfBillingSnapshot) return { ok: false, code: 'SI_SELF_BILL_DOCUMENT_UNAVAILABLE' }
  const preview = check.preview
  const snapshot = check.selfBillingSnapshot

  // read-error-ignored: the draft document's colours and logo only; unread, it prints without them
  const { data: settings } = await supabase
    .from('company_settings')
    .select('invoice_primary_color, invoice_accent_color, logo_url, invoice_show_logo')
    .eq('company_id', companyId)
    .maybeSingle()

  const buffer = await renderSelfBillingPdfBuffer({
    invoice: {
      supplier_invoice_number: null,
      invoice_date: preview.invoice_date,
      due_date: preview.due_date,
      delivery_date: preview.delivery_date,
      currency: preview.currency,
      subtotal: preview.subtotal,
      vat_amount: preview.vat_amount,
      total: preview.total,
      is_credit_note: false,
    },
    items: preview.items.map((item) => ({
      sort_order: item.sort_order,
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      unit_price: item.unit_price,
      line_total: item.line_total,
      vat_rate: item.vat_rate,
      vat_amount: item.vat_amount,
    })),
    snapshot,
    branding: await loadSelfBillingBranding(settings),
    draft: true,
  })
  return {
    ok: true,
    buffer,
    filename: `Utkast ${selfBillingPdfFilename({ number: null, isCreditNote: false, sellerName: snapshot.seller.name })}`,
  }
}
