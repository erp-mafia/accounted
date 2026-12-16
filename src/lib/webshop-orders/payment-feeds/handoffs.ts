import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  PAYMENT_FEEDS_INVOICES_MAX,
  PAYMENT_FEEDS_INVOICE_ENDS_MAX,
  paymentFeedSupplierInvoiceSchema,
  type PaymentFeedSupplierInvoice,
} from '@accounted/connect-contract'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { orgNumberIsPersonalIdentifier } from '@/lib/invariants/personal-number-shape'
import type { Logger } from '@/lib/logger'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { evaluateInvoiceForProvider, type BatchInvoiceFacts } from '@/lib/payments/batch-eligibility'
import { loadInvoicePaymentBlocks } from '@/lib/payments/batch-service'
import { holdFor } from '@/lib/payments/payee-alerts'
import type { StatedPayeeSource } from '@/lib/payments/payee-change'
import { ACCEPTS_SUPPLIER_INVOICES, loadOpenProviderHandoffs } from '@/lib/payments/provider-handoffs'
import { formatForeignPayeeLabel, formatPayeeLabel, type ForeignPayeeSource, type SupplierPayeeSource } from '@/lib/payments/supplier-payee'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { chunk } from '@/lib/utils'
import { PaymentFeedsConnectError, endPaymentFeedInvoices, sendPaymentFeedInvoices, type PaymentFeedsConnectDeps } from './connect-client'

/**
 * Supplier invoices handed over to a connected payment provider, to be paid
 * there by a person. Nothing is booked and no money moves here: the payment
 * is booked when the provider's own row for it is matched to the invoice.
 *
 * A hand-over is written here first (`sending`) and then sent. The row is
 * what keeps every other payment channel off the invoice, from before the
 * provider hears of it until the provider has said it no longer holds it, so
 * an answer that never arrives can never leave the invoice payable in two
 * places. The run of the connection sends again what was not confirmed
 * (pushHandoffs, called by sync.ts); the row's id is the provider's reference,
 * so a second send is the same invoice there.
 *
 * What is sent is kept on the row and never recalculated: the amount is what
 * was left to pay that day. An invoice whose amount left changes afterwards,
 * or that is disputed, is taken back from the provider by the database
 * (end_handoff_when_invoice_changes), and a person can hand it over again.
 */

/** The database's refusal of a hand-over, decided under the invoice row's lock (guard_supplier_invoice_handoff_insert). */
const HANDOFF_REFUSED_MESSAGE = 'SI_HANDOFF_REFUSED'
/** Hand-overs one push settles with the provider; the next run takes the rest. */
const PUSH_MAX = 100

type SupplierCard = SupplierPayeeSource & ForeignPayeeSource & { id: string; name: string; org_number: string | null }

type InvoiceRow = BatchInvoiceFacts &
  StatedPayeeSource & { supplier_id: string; invoice_date: string; bank_entered_at: string | null; supplier: SupplierCard | null }

/** One literal, so the schema guard checks each name. */
const INVOICE_SELECT =
  'id, supplier_id, status, approved_at, invoice_date, due_date, remaining_amount, currency, is_credit_note, auto_debit, bank_entered_at, payment_reference, supplier_invoice_number, payee_bankgiro, payee_plusgiro, payee_clearing, payee_account, payee_iban, supplier:suppliers(id, name, org_number, bankgiro, plusgiro, bank_account, clearing_number, account_number, iban, bic, bank_name, address_line1, address_line2, postal_code, city, country)'

export interface HandoffLine {
  id: string
  supplier_name: string
  invoice_number: string | null
  amount: number
  currency: string
  due_date: string
  payee_label: string
  reference: string
  warnings: Array<'unattested' | 'ocr_invalid'>
}

export interface HandoffPreview {
  connection_id: string
  provider_name: string
  eligible: HandoffLine[]
  excluded: Array<{ id: string; reason: string }>
}

interface PlannedHandoff {
  line: HandoffLine
  /** The contract's invoice without its ref, which is the hand-over's own id. */
  invoice: Omit<PaymentFeedSupplierInvoice, 'ref'>
}

interface HandoffPlan {
  connection: { id: string; provider_name: string }
  planned: PlannedHandoff[]
  excluded: HandoffPreview['excluded']
}

export interface HandoffInput {
  connection_id: string
  supplier_invoice_ids: string[]
}

/** One line, at most `max` characters counted as code points: a cut never splits a character in two. */
const oneLine = (value: string | null | undefined, max: number): string | null =>
  [...(value ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim() || null

function invoiceOf(
  row: InvoiceRow,
  supplier: SupplierCard,
  evaluation: Extract<ReturnType<typeof evaluateInvoiceForProvider>, { eligible: true }>,
): Omit<PaymentFeedSupplierInvoice, 'ref'> {
  const country = (supplier.country ?? '').trim().toUpperCase()
  return {
    supplier: {
      ref: supplier.id,
      name: oneLine(supplier.name, 200) ?? '',
      // A sole trader's number is the person's own: the provider pays the account and does not need it.
      orgNumber: orgNumberIsPersonalIdentifier(supplier.org_number) ? null : oneLine(supplier.org_number, 32),
      street: oneLine([supplier.address_line1, supplier.address_line2].filter(Boolean).join(', '), 200),
      postalCode: oneLine(supplier.postal_code, 32),
      city: oneLine(supplier.city, 100),
      // Only a card from before countries were codes lacks one, and a payee abroad is never made from such a card.
      country: /^[A-Z]{2}$/.test(country) ? country : 'SE',
    },
    payee: evaluation.payee,
    invoiceNumber: oneLine(row.supplier_invoice_number, 200),
    invoiceDate: row.invoice_date,
    dueDate: row.due_date,
    amount: evaluation.amount,
    currency: row.currency,
    reference: evaluation.reference,
  }
}

/** What can be handed over and what can not, with the reason. Reads only, so it is the preview as well. */
async function planHandoff(ctx: OperationContext, input: HandoffInput): Promise<OperationOutcome<HandoffPlan>> {
  const { supabase, companyId, log } = ctx
  if (await isSandboxCompany(supabase, companyId)) return { ok: false, code: 'PAYMENT_FEED_SANDBOX_BLOCKED' }
  const ids = [...new Set(input.supplier_invoice_ids)]

  const { data: connectionRow, error: connectionError } = await supabase
    .from('payment_feed_connections')
    .select('id, provider_name, status, accepts')
    .eq('id', input.connection_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (connectionError) {
    log.error('payment feed connection read for a hand-over failed', connectionError, { connectionId: input.connection_id })
    return { ok: false, code: 'PAYMENT_FEED_READ_FAILED' }
  }
  const connection = connectionRow as { id: string; provider_name: string; status: string; accepts: string[] | null } | null
  if (!connection || connection.status !== 'active') {
    return { ok: false, code: 'PAYMENT_FEED_CONNECTION_NOT_FOUND', details: { connection_id: input.connection_id } }
  }
  if (!(connection.accepts ?? []).includes(ACCEPTS_SUPPLIER_INVOICES)) return { ok: false, code: 'PAYMENT_FEED_TAKES_NO_INVOICES' }

  const { data, error } = await supabase.from('supplier_invoices').select(INVOICE_SELECT).eq('company_id', companyId).in('id', ids)
  if (error) {
    log.error('supplier invoices read for a hand-over failed', error)
    return { ok: false, code: 'PAYMENT_FEED_READ_FAILED' }
  }
  const rows = (data ?? []) as unknown as InvoiceRow[]
  const byId = new Map(rows.map((row) => [row.id, row]))
  const cards = new Map(rows.flatMap((row) => (row.supplier ? [[row.supplier_id, row.supplier] as const] : [])))
  const blocks = await loadInvoicePaymentBlocks(supabase, companyId, rows, cards)

  const planned: PlannedHandoff[] = []
  const excluded: HandoffPreview['excluded'] = []
  for (const id of ids) {
    const row = byId.get(id)
    if (!row || !row.supplier) {
      excluded.push({ id, reason: row ? 'payee_missing' : 'not_found' })
      continue
    }
    const covered = blocks.inBankPayment.has(id)
      ? 'in_bank_payment'
      : blocks.atProvider.has(id)
        ? 'at_payment_provider'
        : blocks.inPaymentFile.has(id)
          ? 'in_payment_file'
          : null
    if (covered) {
      excluded.push({ id, reason: covered })
      continue
    }
    const facts = { ...row, remaining_amount: Number(row.remaining_amount), payee_hold: holdFor(blocks.payeeHolds, id) }
    const evaluation = evaluateInvoiceForProvider(facts, row.supplier, blocks)
    if (!evaluation.eligible) {
      excluded.push({ id, reason: evaluation.reason })
      continue
    }
    const invoice = invoiceOf(row, row.supplier, evaluation)
    // Held to the contract before it is stored: what can not be sent must not block the invoice.
    if (!paymentFeedSupplierInvoiceSchema.safeParse({ ref: id, ...invoice }).success) {
      excluded.push({ id, reason: 'payee_invalid' })
      continue
    }
    planned.push({
      invoice,
      line: {
        id,
        supplier_name: row.supplier.name,
        invoice_number: row.supplier_invoice_number,
        amount: evaluation.amount,
        currency: row.currency,
        due_date: row.due_date,
        payee_label: evaluation.payee.type === 'iban' ? formatForeignPayeeLabel(evaluation.payee) : formatPayeeLabel(evaluation.payee),
        reference: evaluation.reference.value,
        warnings: evaluation.warnings,
      },
    })
  }
  return { ok: true, data: { connection: { id: connection.id, provider_name: connection.provider_name }, planned, excluded } }
}

export async function previewSupplierInvoiceHandoff(ctx: OperationContext, input: HandoffInput): Promise<OperationOutcome<HandoffPreview>> {
  const plan = await planHandoff(ctx, input)
  if (!plan.ok) return plan
  if (plan.dryRun) throw new Error('unreachable: the plan has no dry run')
  const { connection, planned, excluded } = plan.data
  return {
    ok: true,
    data: { connection_id: connection.id, provider_name: connection.provider_name, eligible: planned.map((p) => p.line), excluded },
  }
}

export interface HandoffResult {
  provider_name: string
  /** The provider holds these now. */
  handed_over: string[]
  /** Stored here and sent again by the next run: the provider has not answered yet. */
  waiting: string[]
  /** Not handed over, with the reason: the preview's reasons, or the provider's own refusal. */
  refused: Array<{ id: string; reason: string }>
}

/** Why the database refused the hand-over: the invoice changed after the plan read it. Null for another error. */
function refusedByDatabase(error: { code?: string | null; message?: string | null; details?: string | null }): string | null {
  // Another hand-over of the same invoice landed first (supplier_invoice_provider_handoffs_one_open).
  if (error.code === '23505') return 'at_payment_provider'
  if (error.code !== '23514' || error.message !== HANDOFF_REFUSED_MESSAGE) return null
  try {
    const reason = (JSON.parse(error.details ?? '') as { reason?: unknown }).reason
    if (typeof reason === 'string') return reason
  } catch {
    // An unreadable detail is still the refusal.
  }
  return 'not_payable'
}

/**
 * Hands the invoices over: each is written here, then sent. One that can not
 * go is answered with its reason and the rest go all the same.
 */
export async function handOverSupplierInvoices(
  ctx: OperationContext,
  input: HandoffInput,
  connect: PaymentFeedsConnectDeps = {},
): Promise<OperationOutcome<HandoffResult>> {
  const plan = await planHandoff(ctx, input)
  if (!plan.ok) return plan
  if (plan.dryRun) throw new Error('unreachable: the plan has no dry run')
  const { connection, planned, excluded } = plan.data
  const admin = createServiceClientNoCookies()

  const refused = [...excluded]
  const invoiceByHandoff = new Map<string, string>()
  for (const { line, invoice } of planned) {
    const id = randomUUID()
    const { error } = await admin.from('supplier_invoice_provider_handoffs').insert({
      id,
      company_id: ctx.companyId,
      connection_id: connection.id,
      supplier_invoice_id: line.id,
      provider_name: connection.provider_name,
      amount: line.amount,
      currency: line.currency,
      request: { ref: id, ...invoice },
      created_by: ctx.userId,
    })
    if (!error) {
      invoiceByHandoff.set(id, line.id)
      continue
    }
    const reason = refusedByDatabase(error)
    if (!reason) ctx.log.error('supplier invoice hand-over could not be stored', error, { connectionId: connection.id, supplierInvoiceId: line.id })
    refused.push({ id: line.id, reason: reason ?? 'store_failed' })
  }

  const result: HandoffResult = { provider_name: connection.provider_name, handed_over: [], waiting: [], refused }
  if (invoiceByHandoff.size === 0) return { ok: true, data: result }

  try {
    await pushHandoffs(admin, { id: connection.id, company_id: ctx.companyId }, { connect, log: ctx.log })
  } catch (err) {
    // Stored and covered: the connection's next run sends them.
    ctx.log.warn('supplier invoices are stored and not yet sent to the payment provider', {
      connectionId: connection.id,
      code: err instanceof PaymentFeedsConnectError ? err.code : 'unknown',
    })
    await makeConnectionDue(admin, connection.id, ctx.log)
  }

  const { data: after, error: afterError } = await admin
    .from('supplier_invoice_provider_handoffs')
    .select('id, status, refusal')
    .eq('company_id', ctx.companyId)
    .in('id', [...invoiceByHandoff.keys()])
  if (afterError) ctx.log.error('supplier invoice hand-overs could not be read back', afterError, { connectionId: connection.id })
  const stateById = new Map(((after ?? []) as Array<{ id: string; status: string; refusal: string | null }>).map((row) => [row.id, row]))
  for (const [handoffId, invoiceId] of invoiceByHandoff) {
    const state = stateById.get(handoffId)
    if (state?.status === 'refused') result.refused.push({ id: invoiceId, reason: state.refusal ?? 'invoice_refused' })
    else if (state?.status === 'sent') result.handed_over.push(invoiceId)
    // Settled here while it was being sent: it is no longer to be paid there.
    else if (state?.status === 'ended') result.refused.push({ id: invoiceId, reason: 'not_payable' })
    else result.waiting.push(invoiceId)
  }
  return { ok: true, data: result }
}

async function makeConnectionDue(admin: SupabaseClient, connectionId: string, log: Logger): Promise<void> {
  const { error } = await admin
    .from('payment_feed_connections')
    .update({ next_run_at: new Date().toISOString() })
    .eq('id', connectionId)
    .eq('status', 'active')
  if (error) log.error('payment feed connection could not be made due', error, { connectionId })
}

/**
 * Takes an invoice back to pay it another way. The invoice stays covered
 * until the provider has answered: `taken_back` false with no refusal means
 * the next run asks again. A provider that has begun a payment of it refuses,
 * and the hand-over stands.
 */
export async function takeBackSupplierInvoice(
  ctx: OperationContext,
  input: { supplier_invoice_id: string },
  connect: PaymentFeedsConnectDeps = {},
): Promise<OperationOutcome<{ supplier_invoice_id: string; provider_name: string; taken_back: boolean }>> {
  // Through the caller's client: membership is proven by RLS.
  const handoff = (await loadOpenProviderHandoffs(ctx.supabase, ctx.companyId, [input.supplier_invoice_id])).get(input.supplier_invoice_id)
  if (!handoff) return { ok: false, code: 'SI_HANDOFF_NOT_FOUND', details: { supplier_invoice_id: input.supplier_invoice_id } }
  const admin = createServiceClientNoCookies()
  const { error } = await admin
    .from('supplier_invoice_provider_handoffs')
    .update({ status: 'ending', end_reason: 'withdrawn', refusal: null })
    .eq('id', handoff.id)
    .eq('company_id', ctx.companyId)
    // One already ending keeps its reason: a settled invoice is closed, not withdrawn.
    .in('status', ['sending', 'sent'])
  if (error) {
    ctx.log.error('supplier invoice could not be marked to be taken back', error, { handoffId: handoff.id })
    return { ok: false, code: 'SI_HANDOFF_TAKE_BACK_FAILED' }
  }
  try {
    await pushHandoffs(admin, { id: handoff.connection_id, company_id: ctx.companyId }, { connect, log: ctx.log })
  } catch (err) {
    ctx.log.warn('a supplier invoice is not yet taken back from the payment provider', {
      handoffId: handoff.id,
      code: err instanceof PaymentFeedsConnectError ? err.code : 'unknown',
    })
    await makeConnectionDue(admin, handoff.connection_id, ctx.log)
  }
  const still = (await loadOpenProviderHandoffs(admin, ctx.companyId, [input.supplier_invoice_id])).get(input.supplier_invoice_id)
  if (still?.id === handoff.id && still.status === 'sent') {
    return { ok: false, code: 'SI_HANDOFF_PAYMENT_UNDER_WAY', details: { provider_name: handoff.provider_name, refusal: still.refusal } }
  }
  return { ok: true, data: { supplier_invoice_id: input.supplier_invoice_id, provider_name: handoff.provider_name, taken_back: !still } }
}

/** What a push changes on a hand-over. */
interface HandoffState {
  status: 'sending' | 'sent' | 'ending' | 'ended' | 'refused'
  end_reason: 'settled' | 'withdrawn' | null
  refusal: string | null
  sent_at: string | null
  ended_at: string | null
}

interface OwedHandoff extends HandoffState {
  id: string
  request: PaymentFeedSupplierInvoice
}

/**
 * Settles with the provider what is owed on a connection: sends the
 * hand-overs it has not confirmed, then ends the ones that are over. One that
 * is over before the provider confirmed it is sent all the same and then
 * ended: a first send can still be on its way, and one that landed after the
 * end would leave the invoice to be paid there with nothing here holding it.
 * Once the provider has the ref, a late send of it changes nothing. Run by
 * the hand-over itself, by taking one back, and first in every run of the
 * connection. Throws PaymentFeedsConnectError when the provider could not be
 * asked; the rows then stand as they were. Every write names the status it
 * read, so two pushes at once settle the same thing.
 */
export async function pushHandoffs(
  admin: SupabaseClient,
  connection: { id: string; company_id: string },
  options: { connect?: PaymentFeedsConnectDeps; log: Logger },
): Promise<{ sent: number; ended: number; refused: number }> {
  const { connect, log } = options
  const done = { sent: 0, ended: 0, refused: 0 }
  const { data, error } = await admin
    .from('supplier_invoice_provider_handoffs')
    .select('id, status, end_reason, refusal, sent_at, ended_at, request')
    .eq('connection_id', connection.id)
    .eq('company_id', connection.company_id)
    .in('status', ['sending', 'ending'])
    .order('created_at', { ascending: true })
    .limit(PUSH_MAX)
  if (error) throw new Error(`supplier invoice hand-overs read failed: ${error.message}`)
  const owed = (data ?? []) as OwedHandoff[]
  if (owed.length === 0) return done

  const { data: held, error: heldError } = await admin
    .from('payment_feed_connections')
    .select('connection_handle')
    .eq('id', connection.id)
    .eq('company_id', connection.company_id)
    .maybeSingle()
  if (heldError) throw new Error(`payment feed connection handle read failed: ${heldError.message}`)
  const handle = (held as { connection_handle: string | null } | null)?.connection_handle
  if (!handle) throw new PaymentFeedsConnectError('The connection has no handle', { code: 'CONNECTOR_CONNECTION_NOT_OWNED', retryable: false })

  /** The row as the provider's answer leaves it; nothing when another push or a settled invoice moved it meanwhile. */
  const settle = async (row: OwedHandoff, change: Partial<HandoffState>) => {
    const next = { ...row, ...change }
    const write = admin
      .from('supplier_invoice_provider_handoffs')
      .update({ status: next.status, end_reason: next.end_reason, refusal: next.refusal, sent_at: next.sent_at, ended_at: next.ended_at })
      .eq('id', row.id)
      .eq('company_id', connection.company_id)
      .eq('status', row.status)
    // And the reason it read: an invoice paid here while a take-back was out turns `withdrawn` into `settled`, and a late answer must not undo that.
    const { error: writeError } = await (row.end_reason === null ? write.is('end_reason', null) : write.eq('end_reason', row.end_reason))
    if (writeError) throw new Error(`supplier invoice hand-over write failed: ${writeError.message}`)
  }

  const over = new Set<string>()
  for (const part of chunk(owed.filter((row) => row.sent_at === null), PAYMENT_FEEDS_INVOICES_MAX)) {
    const answer = await sendPaymentFeedInvoices(connection.company_id, handle, part.map((row) => row.request), connect)
    const now = new Date().toISOString()
    for (const row of part) {
      const result = answer.results.find((entry) => entry.ref === row.id)
      if (!result) {
        log.warn('a payment provider answered nothing about a supplier invoice sent to it; asked again on the next run', { handoffId: row.id })
        continue
      }
      const refusal = result.refusal ?? 'invoice_refused'
      if (row.status === 'ending') {
        // Confirmed now, and ended below; never taken by the provider, it is over.
        await settle(row, result.done ? { sent_at: now } : { status: 'ended', refusal, ended_at: now })
        if (result.done) row.sent_at = now
        else over.add(row.id)
      } else if (result.done) {
        await settle(row, { status: 'sent', sent_at: now })
        done.sent += 1
      } else {
        await settle(row, { status: 'refused', refusal, ended_at: now })
        done.refused += 1
      }
    }
  }

  // Ended only once the provider has confirmed the send: a send it never
  // answered could still land after an end, and leave it to be paid there.
  const toEnd = owed.filter((row) => row.status === 'ending' && !over.has(row.id) && row.sent_at !== null)
  for (const part of chunk(toEnd, PAYMENT_FEEDS_INVOICE_ENDS_MAX)) {
    const answer = await endPaymentFeedInvoices(
      connection.company_id,
      handle,
      part.map((row) => ({ ref: row.id, reason: row.end_reason ?? 'settled' })),
      connect,
    )
    const now = new Date().toISOString()
    for (const row of part) {
      const result = answer.results.find((entry) => entry.ref === row.id)
      if (!result) {
        log.warn('a payment provider answered nothing about a supplier invoice to end; asked again on the next run', { handoffId: row.id })
        continue
      }
      if (result.done || row.end_reason !== 'withdrawn') {
        // Paid or credited here: over, also when the provider will not close it. A person then sees it there.
        if (!result.done) log.error('a payment provider did not close a supplier invoice that is settled here', { handoffId: row.id, refusal: result.refusal })
        await settle(row, { status: 'ended', ended_at: now, refusal: result.refusal })
        done.ended += 1
      } else {
        // Still to be paid there: the hand-over stands, and the invoice stays covered.
        await settle(row, { status: 'sent', end_reason: null, refusal: result.refusal ?? 'payment_under_way' })
        done.refused += 1
      }
    }
  }
  return done
}

/**
 * The invoice each of these rows pays, where the provider names exactly one
 * of the company's own hand-overs: by the row's id. A row that pays several
 * invoices is left to the person who books it.
 */
export async function invoicesSettledByRows(
  admin: SupabaseClient,
  connection: { id: string; company_id: string },
  rows: ReadonlyArray<{ id: string; settles?: ReadonlyArray<{ ref: string }> }>,
): Promise<Map<string, string>> {
  const refByRow = new Map<string, string>()
  for (const row of rows) {
    const refs = [...new Set((row.settles ?? []).map((entry) => entry.ref))]
    if (refs.length === 1 && UUID_RE.test(refs[0])) refByRow.set(row.id, refs[0])
  }
  const out = new Map<string, string>()
  for (const refs of chunk([...new Set(refByRow.values())], 100)) {
    const { data, error } = await admin
      .from('supplier_invoice_provider_handoffs')
      .select('id, supplier_invoice_id')
      .eq('company_id', connection.company_id)
      .eq('connection_id', connection.id)
      .in('id', refs)
    if (error) throw new Error(`supplier invoice hand-overs read failed: ${error.message}`)
    const invoiceByRef = new Map(((data ?? []) as Array<{ id: string; supplier_invoice_id: string }>).map((row) => [row.id, row.supplier_invoice_id]))
    for (const [rowId, ref] of refByRow) {
      const invoiceId = invoiceByRef.get(ref)
      if (invoiceId) out.set(rowId, invoiceId)
    }
  }
  return out
}

/** A ref that is not a hand-over's id was never this ledger's. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
