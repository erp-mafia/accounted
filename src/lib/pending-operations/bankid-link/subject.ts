/**
 * What a BankID link decides, read fresh on every request: the proposal, the
 * company and, for a supplier's new bank details (confirm_supplier_payee),
 * the supplier, the invoice and both accounts in full, as Accounted's own
 * invoice page shows them (payeeKeyLabel). The page, the text the BankID app
 * shows and the data the signature binds are all built from this, so the
 * person approves exactly what is true when they sign (./decide.ts refuses a
 * signature of anything else).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { readInvoicePayee } from '@/lib/payments/payee-alerts'
import { markdownSafe } from '@/lib/signing/visible-data'
import { signingSenderBrand } from '@/lib/signing/brand'
import { isUuid } from '@/lib/invariants/uuid'
import { servesBankIdLink, type BankIdLinkDecision, type BankIdLinkRow } from './links'

export interface BankIdLinkOperation {
  id: string
  company_id: string
  operation_type: string
  status: string
  params: Record<string, unknown>
  created_at: string
  actor_type: string | null
  actor_label: string | null
  user_id: string | null
}

const OPERATION_COLUMNS = 'id, company_id, operation_type, status, params, created_at, actor_type, actor_label, user_id'

/** Why a link can decide nothing (more): the proposal moved on, or there is nothing left to decide. */
export type BankIdLinkClosedReason = 'approved' | 'rejected' | 'nothing_to_decide' | 'other'

export interface PayeeDecisionSubject {
  operation: BankIdLinkOperation
  companyName: string
  /** The invoice and the supplier it is from now: the signature binds both. */
  supplierInvoiceId: string | null
  supplierId: string | null
  supplierName: string
  invoiceNumber: string | null
  arrivalNumber: number | null
  total: number | null
  currency: string
  dueDate: string | null
  /** The supplier card's payment account in full, or null when the card has none. */
  cardAccount: string | null
  /** The account the invoice states, in full. */
  invoiceAccount: string | null
  /** The invoice's account as a key: what the decision is recorded for. */
  invoiceAccountKey: string | null
  /** The proposal puts the account on the supplier card (update_supplier_card, default yes). */
  updatesSupplierCard: boolean
  /** Null while the link can decide; else why not. */
  closed: BankIdLinkClosedReason | null
}

type SubjectRead = { ok: true; subject: PayeeDecisionSubject } | { ok: false; reason: 'operation_missing' }

/** The proposal behind a link and what deciding it means today. */
export async function loadDecisionSubject(service: SupabaseClient, link: Pick<BankIdLinkRow, 'company_id' | 'pending_operation_id'>): Promise<SubjectRead> {
  const [{ data: opRow, error: opError }, { data: companyRow, error: companyError }] = await Promise.all([
    service.from('pending_operations').select(OPERATION_COLUMNS).eq('id', link.pending_operation_id).eq('company_id', link.company_id).maybeSingle(),
    service.from('companies').select('name').eq('id', link.company_id).maybeSingle(),
  ])
  if (opError) throw opError
  if (companyError) throw companyError
  const operation = (opRow as BankIdLinkOperation | null) ?? null
  if (!operation) return { ok: false, reason: 'operation_missing' }
  const companyName = (companyRow as { name: string | null } | null)?.name?.trim() || 'Företaget'
  const params = operation.params ?? {}
  const supplierInvoiceId = params.supplier_invoice_id
  const empty: PayeeDecisionSubject = {
    operation,
    companyName,
    supplierInvoiceId: null,
    supplierId: null,
    supplierName: '',
    invoiceNumber: null,
    arrivalNumber: null,
    total: null,
    currency: 'SEK',
    dueDate: null,
    cardAccount: null,
    invoiceAccount: null,
    invoiceAccountKey: null,
    updatesSupplierCard: params.update_supplier_card !== false,
    closed: 'other',
  }
  if (!servesBankIdLink(operation.operation_type) || !isUuid(supplierInvoiceId)) return { ok: true, subject: empty }

  const [read, { data: invoiceRow, error: invoiceError }] = await Promise.all([
    readInvoicePayee(service, link.company_id, supplierInvoiceId),
    service
      .from('supplier_invoices')
      .select('supplier_invoice_number, arrival_number, total, currency, due_date')
      .eq('id', supplierInvoiceId)
      .eq('company_id', link.company_id)
      .maybeSingle(),
  ])
  if (invoiceError) throw invoiceError
  if (!read.ok) return { ok: true, subject: empty }
  const view = read.view
  const invoice = invoiceRow as {
    supplier_invoice_number: string | null
    arrival_number: number | null
    total: number | string | null
    currency: string | null
    due_date: string | null
  } | null
  const decidable = Boolean(view.alert && view.new_payee_key)
  const closed: BankIdLinkClosedReason | null =
    operation.status === 'committed'
      ? 'approved'
      : operation.status === 'rejected'
        ? 'rejected'
        : operation.status !== 'pending'
          ? 'other'
          : decidable
            ? null
            : 'nothing_to_decide'
  return {
    ok: true,
    subject: {
      operation,
      companyName,
      supplierInvoiceId,
      supplierId: view.supplier_id,
      supplierName: view.supplier_name,
      invoiceNumber: invoice?.supplier_invoice_number?.trim() || null,
      arrivalNumber: invoice?.arrival_number ?? null,
      total: invoice?.total == null ? null : Number(invoice.total),
      currency: invoice?.currency || 'SEK',
      dueDate: invoice?.due_date ?? null,
      cardAccount: view.old_payee,
      invoiceAccount: view.new_payee,
      invoiceAccountKey: view.new_payee_key,
      updatesSupplierCard: params.update_supplier_card !== false,
      closed,
    },
  }
}

function invoiceReference(subject: PayeeDecisionSubject): string {
  if (subject.invoiceNumber) return `faktura ${markdownSafe(subject.invoiceNumber)}`
  if (subject.arrivalNumber != null) return `ankomstnummer ${subject.arrivalNumber}`
  return 'fakturan'
}

/**
 * What the BankID app shows (simpleMarkdownV1, Swedish like every BankID
 * text here): the decision, the supplier, the company and both accounts in
 * full. Text from people passes markdownSafe.
 */
export function decisionVisibleText(subject: PayeeDecisionSubject, decision: BankIdLinkDecision): string {
  const supplier = markdownSafe(subject.supplierName) || 'leverantören'
  const company = markdownSafe(subject.companyName)
  const account = subject.invoiceAccount ?? ''
  const reference = invoiceReference(subject)
  const card = subject.cardAccount ?? 'inget konto'
  if (decision === 'approve') {
    return [
      '# Godkänn nya bankuppgifter',
      '',
      `Jag godkänner att *${supplier}* betalas till kontot ${account} för ${company}.`,
      '',
      `+ Nytt konto (enligt ${reference}): ${account}`,
      `+ Konto på leverantörskortet: ${card}`,
      `+ Leverantörskortet får det nya kontot: ${subject.updatesSupplierCard ? 'ja' : 'nej'}`,
    ].join('\n')
  }
  return [
    '# Avvisa nya bankuppgifter',
    '',
    `Jag avvisar förslaget att godkänna kontot ${account} för *${supplier}* hos ${company}. Inget betalas till kontot.`,
    '',
    `+ Kontot (enligt ${reference}): ${account}`,
    `+ Konto på leverantörskortet: ${card}`,
  ].join('\n')
}

/**
 * The data the signature carries unseen (userNonVisibleData): the link, the
 * proposal, the decision, the invoice, its supplier and both accounts, by
 * identity (the names in the visible text are display). Rebuilt from the
 * state when the signature comes back and again just before the commit: a
 * signature made while anything here was different binds nothing.
 */
export function decisionPayload(link: Pick<BankIdLinkRow, 'id'>, subject: PayeeDecisionSubject, decision: BankIdLinkDecision): string {
  return JSON.stringify({
    v: 1,
    kind: 'accounted.pending_operation_decision',
    link: link.id,
    operation: subject.operation.id,
    decision,
    invoice: subject.supplierInvoiceId,
    supplier: subject.supplierId,
    invoice_account: subject.invoiceAccountKey,
    card_account: subject.cardAccount,
    update_card: subject.updatesSupplierCard,
  })
}

/** How long a decision may take to be written before a missing outcome is read as final. */
const DECIDING_MS = 60_000

export interface SettledOutcome {
  outcome: NonNullable<BankIdLinkRow['outcome']>
  code: string | null
}

/**
 * How a link's decision ended: its recorded outcome, or, while that is not
 * written, what the proposal's status says. Null while the decision is still
 * being made: the proposal committing, or pending for at most DECIDING_MS
 * after the claim; after that an outcome never written reads as refused.
 */
export function settledOutcome(
  link: Pick<BankIdLinkRow, 'decided_at' | 'decision' | 'outcome' | 'outcome_code'>,
  operationStatus: string | null,
  now: number,
): SettledOutcome | null {
  if (link.outcome) return { outcome: link.outcome, code: link.outcome_code }
  if (link.decision === 'approve' && operationStatus === 'committed') return { outcome: 'committed', code: null }
  if (link.decision === 'reject' && operationStatus === 'rejected') return { outcome: 'rejected', code: null }
  if (operationStatus === 'committing') return null
  if (operationStatus === 'pending' && link.decided_at && now - new Date(link.decided_at).getTime() < DECIDING_MS) return null
  return { outcome: 'refused', code: operationStatus === 'pending' ? 'INTERNAL_ERROR' : 'PENDING_OPERATION_NOT_PENDING' }
}

/** Who proposed it, as the page names them: the agent and the person it acted for (formatted in the page's language). */
export interface BankIdLinkProposer {
  actor_type: string | null
  actor_label: string | null
  person_name: string | null
}

export interface BankIdLinkPageData {
  company_name: string
  /** The company's own logo, or null: the page draws its initials. */
  logo_url: string | null
  /** For "via Accounted": the white-label brand's name when there is one. */
  platform_name: string
  proposed_by: BankIdLinkProposer
  proposed_at: string
  expires_at: string
  /** open: a decision can be made; decided: this link made it; closed: the proposal moved on, or nothing is left to decide. */
  state: 'open' | 'decided' | 'closed'
  closed_reason: BankIdLinkClosedReason | null
  supplier_name: string
  invoice_number: string | null
  arrival_number: number | null
  total: number | null
  currency: string
  due_date: string | null
  card_account: string | null
  invoice_account: string | null
  updates_supplier_card: boolean
  decision: {
    decision: BankIdLinkDecision
    /** Null while the decision is still being written (the page reads it again shortly). */
    outcome: BankIdLinkRow['outcome']
    outcome_code: string | null
    decided_at: string
    /** The name in the BankID that decided. */
    name: string | null
  } | null
  /** Why the last BankID attempt on this link ended without a decision, or null. */
  last_error_code: string | null
}

/** The person's page. A full name only (never an e-mail address) for whoever the agent acted for. */
export async function describeBankIdLink(service: SupabaseClient, link: BankIdLinkRow, now: number = Date.now()): Promise<BankIdLinkPageData | null> {
  const read = await loadDecisionSubject(service, link)
  if (!read.ok) return null
  const { subject } = read
  const [brand, { data: profile }, { data: evidenceRow }] = await Promise.all([
    signingSenderBrand(service, link.company_id),
    subject.operation.user_id
      ? service.from('profiles').select('full_name').eq('id', subject.operation.user_id).maybeSingle()
      : Promise.resolve({ data: null }),
    link.decided_at
      ? service.from('pending_operation_bankid_links').select('evidence').eq('id', link.id).maybeSingle()
      : Promise.resolve({ data: null }),
  ])
  const evidence = (evidenceRow as { evidence?: { given_name?: unknown; surname?: unknown } | null } | null)?.evidence ?? null
  const bankIdName = evidence ? [evidence.given_name, evidence.surname].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' ') : ''
  const settled = link.decided_at && link.decision ? settledOutcome(link, subject.operation.status, now) : null
  return {
    company_name: subject.companyName,
    logo_url: brand.logoUrl,
    platform_name: brand.platformName,
    proposed_by: {
      actor_type: subject.operation.actor_type,
      actor_label: subject.operation.actor_label,
      person_name: (profile as { full_name?: string | null } | null)?.full_name?.trim() || null,
    },
    proposed_at: subject.operation.created_at,
    expires_at: link.expires_at,
    state: link.decided_at ? 'decided' : subject.closed ? 'closed' : 'open',
    closed_reason: link.decided_at ? null : subject.closed,
    supplier_name: subject.supplierName,
    invoice_number: subject.invoiceNumber,
    arrival_number: subject.arrivalNumber,
    total: subject.total,
    currency: subject.currency,
    due_date: subject.dueDate,
    card_account: subject.cardAccount,
    invoice_account: subject.invoiceAccount,
    updates_supplier_card: subject.updatesSupplierCard,
    decision:
      link.decided_at && link.decision
        ? { decision: link.decision, outcome: settled?.outcome ?? null, outcome_code: settled?.code ?? null, decided_at: link.decided_at, name: bankIdName || null }
        : null,
    last_error_code: link.decided_at ? null : link.last_error_code,
  }
}
