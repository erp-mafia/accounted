/**
 * An arriving supplier invoice becomes a ready proposal: when the inbox has
 * read an item as a supplier invoice and the reading is complete, the
 * registration is staged as the create_supplier_invoice_from_inbox operation
 * an agent stages, for a person to approve in Att godkänna, alone or in bulk,
 * without filling in Skapa leverantörsfaktura.
 *
 * Complete means (inboxReadingGaps): the item reads as a supplier invoice,
 * its supplier was matched on arrival, and the total, the moms, the
 * currency, the invoice date, the due date, the invoice number and the lines
 * were read, legibly and off the invoice itself (not a total promoted from a
 * single prominent amount). Every line's account comes from the supplier's
 * default account, else from the company's history for the supplier at the
 * confidence the supplier invoice form fills it from (historyExpenseAccount);
 * a supplier with neither, or a line with an account of its own, is left for
 * a person. So is an invoice that deducts what was settled before
 * (prepaidDeduction). Anything else stays as before: an item waiting for a
 * person.
 *
 * Only for a company on INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS, and
 * never for a sandbox company, a company without the ai capability, or one
 * whose supplier invoice package is off.
 *
 * Staged, never committed. The staging tool is called directly through the
 * agent tool registry (lib/agent/tools/registry.ts), never through the MCP
 * dispatcher, so no company grant reaches the proposal, and the approval
 * refuses the system as approver (PENDING_OPERATION_SYSTEM_APPROVAL_FORBIDDEN).
 * The tool is the one reading of an inbox item into a staged invoice (VAT
 * treatment, reverse charge, FX, öresavrundning, the totals check, the
 * booking moment), so the proposal is what an agent's would be, and the
 * approval registers it through the conversion a person's form uses: a
 * verifikat at registration under faktureringsmetoden, none under
 * kontantmetoden (EU goods aside) or with defer_invoice_booking.
 *
 * The actor is the system, labelled as the inbox's reading
 * (INBOX_PROPOSAL_ACTOR_LABEL), so the approval view says where it came from.
 *
 * One proposal per item: none is staged while another registration of the
 * item is staged, nor ever again once the inbox proposed it (a person who
 * rejected it has decided). A person who registers the item by hand meanwhile
 * supersedes the proposal (rejectSupersededInboxConversions), and an approval
 * after that registers nothing (INBOX_ITEM_ALREADY_CONVERTED answers it
 * idempotently); one who books it, links it to a bank row or moves it to
 * Arkiv makes the approval refuse (INBOX_PROPOSAL_ITEM_HANDLED).
 *
 * The tool runs first as a dry run: a proposal the approval could not
 * register as staged (no exchange rate for the invoice date, a registration
 * verifikat dated in a locked or closed period) is not staged.
 *
 * Never throws: a proposal is a convenience on top of the item, and the
 * arrival that read it has already succeeded.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { agentToolRegistry } from '@/lib/agent/tools/registry'
import { isStagedOperation, type AgentActorContext } from '@/lib/agent/tools/types'
import { findCounterpartyTemplateForName } from '@/lib/bookkeeping/counterparty-templates'
import { INBOX_ITEM_DOCUMENT_HOLD, isOpenInboxItem, withDocumentHold, type DocumentHoldRow } from '@/lib/documents/inbox-item-state'
import { isAddressedToAnotherCompany, resolveInboxKind, type InboxKindSource } from '@/lib/documents/inbox-kind'
import { prepaidDeduction } from '@/lib/documents/reading/assemble'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { isInboxSupplierInvoiceProposalsEnabled } from '@/lib/env/inbox-supplier-invoice-proposals-switch'
import { isInflowSorterEnabled } from '@/lib/env/inflow-sorter-switch'
import { INBOX_ITEM_SORTED_PLACE, sortedOutOfInbox, type SortedItemFields } from '@/lib/intake/sorted-place'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { createLogger, type Logger } from '@/lib/logger'
import { startPackageForPendingType } from '@/lib/modules/package-doors'
import { packageStartRefusal } from '@/lib/modules/package-gate'
import { INBOX_PROPOSAL_ACTOR_LABEL, isInboxProposal } from '@/lib/pending-operations/inbox-proposal-actor'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { historyExpenseAccount } from '@/lib/supplier-invoices/history-expense-account'

const defaultLog = createLogger('inbox.supplier-invoice-proposal')

/** The pending operation the proposal stages. */
export const INBOX_PROPOSAL_OPERATION_TYPE = 'create_supplier_invoice_from_inbox'
/** The staging tool that turns an inbox item into that operation. */
export const INBOX_PROPOSAL_TOOL = 'gnubok_create_supplier_invoice_from_inbox'

/** Who stages it: the system, as the inbox's reading. */
export const INBOX_PROPOSAL_ACTOR: AgentActorContext = { type: 'system', label: INBOX_PROPOSAL_ACTOR_LABEL }

/** What a reading lacks before it can be proposed. */
export type ReadingGap =
  | 'kind'
  | 'supplier'
  | 'total'
  | 'prepaid'
  | 'vat'
  | 'currency'
  | 'invoice_date'
  | 'due_date'
  | 'invoice_number'
  | 'lines'
  | 'legibility'

/** The item as the completeness check reads it. */
export interface ProposalReadingRow {
  kind_hint?: string | null
  matched_supplier_id?: string | null
  extracted_data?: Record<string, unknown> | null
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isIsoDate = (value: unknown): boolean => typeof value === 'string' && isSaneDateString(value)

/**
 * What the reading lacks before it can be proposed; empty when it is
 * complete. The moms counts as read when the document's VAT figure was
 * read, zero included; the tool decides the treatment from it and the lines.
 */
export function inboxReadingGaps(item: ProposalReadingRow): ReadingGap[] {
  const data = (item.extracted_data ?? null) as Record<string, unknown> | null
  const invoice = (data?.invoice ?? null) as Record<string, unknown> | null
  const totals = (data?.totals ?? null) as Record<string, unknown> | null
  const lines = data?.lineItems
  const gaps: ReadingGap[] = []
  const kindSource: InboxKindSource = { kind_hint: item.kind_hint, extracted_data: data as InboxKindSource['extracted_data'] }
  if (resolveInboxKind(kindSource) !== 'supplier_invoice') gaps.push('kind')
  if (!item.matched_supplier_id) gaps.push('supplier')
  if (!isFiniteNumber(totals?.total) || totals.total <= 0 || totals.totalSource === 'prominent' || data?.totalSource === 'prominent') {
    gaps.push('total')
  }
  // The document deducts what was settled before: registered as proposed the invoice would stand
  // as owed, and be paid, in full. A person books the deduction, as in one click (planOneClick).
  if (prepaidDeduction(totals) !== 0) gaps.push('prepaid')
  const vat = totals?.vatAmount ?? totals?.vat
  if (!isFiniteNumber(vat) || vat < 0) gaps.push('vat')
  if (typeof invoice?.currency !== 'string' || !/^[A-Z]{3}$/.test(invoice.currency)) gaps.push('currency')
  if (!isIsoDate(invoice?.invoiceDate)) gaps.push('invoice_date')
  if (!isIsoDate(invoice?.dueDate)) gaps.push('due_date')
  if (typeof invoice?.invoiceNumber !== 'string' || !invoice.invoiceNumber.trim()) gaps.push('invoice_number')
  if (!Array.isArray(lines) || lines.length === 0) gaps.push('lines')
  if (data?.legibility === 'partial' || data?.legibility === 'unreadable') gaps.push('legibility')
  return gaps
}

export type ProposalSkip =
  | 'switched_off'
  | 'sandbox'
  | 'no_ai'
  | 'package_off'
  | 'not_found'
  | 'not_open'
  | 'addressed_elsewhere'
  | 'incomplete'
  | 'already_proposed'
  | 'no_account'
  | 'tool_unavailable'
  | 'not_stageable'
  | 'no_rate'
  | 'vat_registration'
  | 'period_closed'
  | 'failed'

export type ProposalOutcome =
  | { proposed: true; operationId: string }
  | { proposed: false; reason: ProposalSkip; detail?: unknown }

/** The item columns a proposal is read from; with the inflow sorter's decision where it is on. */
const PROPOSAL_ITEM_COLUMNS =
  'id, user_id, status, kind_hint, matched_supplier_id, matched_transaction_id, created_supplier_invoice_id, created_journal_entry_id, routed_to_arkiv_at, extracted_data'
const PROPOSAL_ITEM_SELECT = `${PROPOSAL_ITEM_COLUMNS}, ${INBOX_ITEM_DOCUMENT_HOLD}`
const PROPOSAL_ITEM_SORTED_SELECT = `${PROPOSAL_ITEM_COLUMNS}, ${INBOX_ITEM_SORTED_PLACE}, ${INBOX_ITEM_DOCUMENT_HOLD}`

type ItemRow = DocumentHoldRow & {
  id: string
  user_id: string | null
  status: string | null
  kind_hint: string | null
  matched_supplier_id: string | null
  matched_transaction_id: string | null
  created_supplier_invoice_id: string | null
  created_journal_entry_id: string | null
  routed_to_arkiv_at: string | null
  extracted_data: Record<string, unknown> | null
}

/** The line overrides that carry the account, or null for the supplier's default; a skip when neither holds. */
async function lineAccounts(
  supabase: SupabaseClient,
  companyId: string,
  supplierId: string,
  lines: ReadonlyArray<Record<string, unknown>>,
): Promise<{ ok: true; overrides: Array<{ line_number: number; account_number: string }> | null } | { ok: false; detail: string }> {
  // An account the reading already carries came from neither the supplier
  // nor the history: a person or an agent put it there, and decides.
  if (lines.some((line) => typeof line.accountSuggestion === 'string' && line.accountSuggestion.trim() !== '')) {
    return { ok: false, detail: 'line_account_given' }
  }
  const { data: supplier, error } = await supabase
    .from('suppliers')
    .select('id, name, default_expense_account')
    .eq('id', supplierId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error || !supplier) return { ok: false, detail: 'supplier_unreadable' }
  const card = supplier as { name: string | null; default_expense_account: string | null }
  // The tool fills every line from the supplier's default account itself.
  if (card.default_expense_account) return { ok: true, overrides: null }
  const name = card.name?.trim()
  if (!name) return { ok: false, detail: 'no_default_account' }
  const account = historyExpenseAccount(await findCounterpartyTemplateForName(supabase, companyId, name))
  if (!account) return { ok: false, detail: 'no_default_or_history_account' }
  return { ok: true, overrides: lines.map((_line, index) => ({ line_number: index + 1, account_number: account })) }
}

/** The dry run's preview and period status, or null when the tool answered without a dry run (it did not stage). */
function dryRunOf(result: unknown): { preview: Record<string, unknown>; periodStatus: string | null } | null {
  const answer = result as { dry_run?: unknown; preview?: unknown; period_status?: { status?: unknown } } | null
  if (!answer || answer.dry_run !== true || typeof answer.preview !== 'object' || answer.preview === null) return null
  const status = answer.period_status?.status
  return { preview: answer.preview as Record<string, unknown>, periodStatus: typeof status === 'string' ? status : null }
}

/**
 * Propose the registration of one inbox item that the inbox has just read,
 * when its reading is complete. Never throws.
 */
export async function proposeSupplierInvoiceForInboxItem(
  companyId: string,
  inboxItemId: string,
  log: Pick<Logger, 'info' | 'warn'> = defaultLog,
): Promise<ProposalOutcome> {
  if (!isInboxSupplierInvoiceProposalsEnabled(companyId)) return { proposed: false, reason: 'switched_off' }
  try {
    // The arrival's own client may be a person's session that is gone by
    // now; every read and the staging run on the service role, scoped to the
    // company on every query.
    const supabase = createServiceClientNoCookies()
    if (await isSandboxCompany(supabase, companyId)) return { proposed: false, reason: 'sandbox' }
    if (!(await hasCapability(supabase, companyId, CAPABILITY.ai))) return { proposed: false, reason: 'no_ai' }
    const pkg = startPackageForPendingType(INBOX_PROPOSAL_OPERATION_TYPE)
    if (pkg && (await packageStartRefusal(supabase, companyId, pkg))) return { proposed: false, reason: 'package_off' }

    // The sorter's decision, where it is on: a reminder or copy it linked, or a task, is no invoice to register.
    const { data: row, error: itemError } = await (
      isInflowSorterEnabled(companyId)
        ? supabase.from('invoice_inbox_items').select(PROPOSAL_ITEM_SORTED_SELECT)
        : supabase.from('invoice_inbox_items').select(PROPOSAL_ITEM_SELECT)
    )
      .eq('id', inboxItemId)
      .eq('company_id', companyId)
      .maybeSingle()
    if (itemError || !row) return { proposed: false, reason: 'not_found' }
    const item = withDocumentHold(row as unknown as ItemRow)
    if (!item.user_id) return { proposed: false, reason: 'not_found' }
    if (item.status !== 'received' || !isOpenInboxItem(item) || sortedOutOfInbox(item as SortedItemFields)) return { proposed: false, reason: 'not_open' }
    // Addressed to another company: the Inkorg asks whose it is first, and nothing is proposed before that.
    if (isAddressedToAnotherCompany(item.extracted_data)) return { proposed: false, reason: 'addressed_elsewhere' }

    const gaps = inboxReadingGaps(item)
    if (gaps.length > 0) return { proposed: false, reason: 'incomplete', detail: gaps }

    // One proposal per item: another registration staged for it (an
    // agent's), or the inbox's own proposal in any state.
    const { data: staged, error: stagedError } = await supabase
      .from('pending_operations')
      .select('id, status, actor_type, actor_label')
      .eq('company_id', companyId)
      .eq('operation_type', INBOX_PROPOSAL_OPERATION_TYPE)
      .contains('params', { inbox_item_id: inboxItemId })
      .limit(50)
    if (stagedError) return { proposed: false, reason: 'failed', detail: stagedError.message }
    const earlier = ((staged ?? []) as Array<{ id: string; status: string; actor_type: string | null; actor_label: string | null }>).find(
      (op) => op.status === 'pending' || op.status === 'committing' || isInboxProposal(op),
    )
    if (earlier) return { proposed: false, reason: 'already_proposed', detail: earlier.id }

    const lines = (item.extracted_data?.lineItems ?? []) as Array<Record<string, unknown>>
    const accounts = await lineAccounts(supabase, companyId, item.matched_supplier_id as string, lines)
    if (!accounts.ok) return { proposed: false, reason: 'no_account', detail: accounts.detail }

    const tool = await agentToolRegistry.get(INBOX_PROPOSAL_TOOL)
    if (!tool) return { proposed: false, reason: 'tool_unavailable' }
    const args: Record<string, unknown> = {
      inbox_item_id: inboxItemId,
      ...(accounts.overrides ? { line_overrides: accounts.overrides } : {}),
    }

    // What the approval would register, without staging it. The tool
    // answers without a dry run when it would not stage at all (the item is
    // a credit note, a line lacks an account, the lines do not add up to
    // the total), and throws its refusals (the treatment cannot be read).
    const dry = dryRunOf(await tool.execute({ ...args, dry_run: true }, companyId, item.user_id, supabase, INBOX_PROPOSAL_ACTOR))
    if (!dry) return { proposed: false, reason: 'not_stageable' }
    if (dry.preview.exchange_rate_source === 'lookup_failed') return { proposed: false, reason: 'no_rate' }
    // It points to a VAT registration the company has in another country, or
    // they could not be read: which return the purchase belongs in is a
    // person's to say, and a proposal here would be a Swedish one.
    if (dry.preview.vat_registration_suggestion) return { proposed: false, reason: 'vat_registration' }
    if (dry.preview.will_post_journal_entry === true && dry.periodStatus && dry.periodStatus !== 'open') {
      return { proposed: false, reason: 'period_closed', detail: dry.periodStatus }
    }

    const result = await tool.execute(
      // A second arrival of the same reading replays the first proposal.
      { ...args, idempotency_key: `inbox-supplier-invoice-proposal:${inboxItemId}` },
      companyId,
      item.user_id,
      supabase,
      INBOX_PROPOSAL_ACTOR,
    )
    if (!isStagedOperation(result) || !result.operation_id) return { proposed: false, reason: 'not_stageable' }
    log.info('inbox supplier invoice proposed', { companyId, inboxItemId, operationId: result.operation_id })
    return { proposed: true, operationId: result.operation_id }
  } catch (err) {
    // The tool's refusals (a field it cannot read, an item booked already)
    // are expected outcomes: the item waits for a person, as before.
    const code = (err as { code?: unknown } | null)?.code
    log.info('inbox supplier invoice not proposed', {
      companyId,
      inboxItemId,
      code: typeof code === 'string' ? code : null,
      error: err instanceof Error ? err.message : String(err),
    })
    return { proposed: false, reason: 'failed', detail: typeof code === 'string' ? code : null }
  }
}
