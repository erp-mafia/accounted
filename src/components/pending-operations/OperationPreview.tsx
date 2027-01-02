'use client'

// The one pending-op-owned preview (flows prereq, seam 8.3): renders what a
// staged pending_operation will do, dispatched on operation_type. Consumed by
// /pending (list detail + confirm dialogs), the chat ApprovalCard, and future
// flow-run views. Renderers moved verbatim from app/(dashboard)/pending/page.tsx;
// keep markup and classNames in lockstep with the design system, not with any
// one consumer.

import { Fragment, createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { ArrowDownIcon } from '@/components/icons'
import { cn, formatAmount, formatCurrency, formatDate } from '@/lib/utils'
import { isUuid } from '@/lib/invariants/uuid'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { AttnLine } from '@/components/ui/attn-line'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import type { PendingOperation } from '@/types'
import { DEDUCTION_TYPE_LABELS, isDeductionType } from '@/lib/bookkeeping/rot-rut-rules'
import { isRegisterBookedInvoiceParams } from '@/lib/invoices/register-booked-invoice-mode'
import { AttachDocumentPreview } from '@/components/bookkeeping/AttachDocumentPreview'
import { MatchTransactionInvoicePreview } from '@/components/bookkeeping/MatchTransactionInvoicePreview'
import { LinkDocumentsPreview } from './LinkDocumentsPreview'
import { BulkSendInvoicesPreview } from './BulkSendInvoicesPreview'
import { ReadySupplierPaymentsPreview } from './ReadySupplierPaymentsPreview'
import { ReconciliationMatchPreview, hasReconciliationMatchDetails } from './ReconciliationMatchPreview'
import { PurchaseCategoryPreview } from './PurchaseCategoryPreview'
import { VatFilingPreview } from './VatFilingPreview'
import { VatRegistrationPreview } from './VatRegistrationPreview'
import { AnnualReportChangePreview } from './AnnualReportChangePreview'
import { WorkedDaysPreview, stagedWorkedDays } from './WorkedDaysPreview'
import { SalaryPayeeList, stagedSalaryPayees } from '@/components/salary/SalaryPayeeList'
import { LooksPaidLines, stagedLooksPaid } from '@/components/payments/LooksPaidLines'
import { SupplierPayeeList, stagedOrderPayees, stagedSupplierPayees } from '@/components/payments/SupplierPayeeList'
import { PersonApprovalPayeeList, stagedPersonApproval } from '@/components/payments/PersonApprovalPayeeList'
import { ProposalDocument } from './ProposalDocument'
import { proposalDocumentRef } from './proposal-document'
import { compactDays, compactText } from './compact'
import { DocumentViewButton } from '@/components/bookkeeping/DocumentViewButton'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { formatPeriodMonth } from '@/components/bookkeeping/AccrualPeriodControl'
import { isAccruedBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { computeLineNet } from '@/lib/bookkeeping/invoice-line-amounts'
import { REPRESENTATION_BASE_PER_PERSON } from '@/lib/vat/representation-cap'
import { voucherLineViews, type PostingLineLike } from '@/lib/bookkeeping/voucher-line-view'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import { complianceWarningOf, type ComplianceWarning } from './vocabulary'
import { addedToRunFacts, changedEmployeeFacts, newEmployeeFacts } from './employee-facts'
import { formatPreviewNumber } from './preview-facts'
import { Fact, FactGroupLabel, FactList, FactRows, PreviewBlock, PreviewDensityContext, ReviewTitleContext, ValueChange, factValueText, useIsTemplate } from './preview-parts'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { openedYearFact, proposalFacts, recurringScheduleValue, voucherFacts, withoutAccountsInChart } from './review-model'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'

// The subset of a PendingOperation the preview actually reads. operation_type
// is widened to string: the chat surface derives it from an MCP tool name and
// unknown values legitimately fall through to GenericPreview. params carries
// tool inputs some renderers need (e.g. attach_document_to_transaction's
// document_id); surfaces that only have preview_data may omit it. status
// lets a resolved removal stop pointing at a file that may be gone.
export interface OperationPreviewInput {
  operation_type: string
  preview_data: PendingOperation['preview_data']
  params?: PendingOperation['params']
  status?: string
}

/**
 * Account number -> account name, for the proposal previews. The value is
 * provided by whichever page owns the fetch lifecycle (/pending provides a
 * per-mount, per-company map; a consumer that provides nothing gets the
 * default {} and previews show the bare number, never a wrong name).
 */
export const AccountNamesContext = createContext<Record<string, string>>({})

/** Render '-' instead of "NaN kr" when a preview payload omits an amount. */
function money(v: unknown, currency: string): string {
  return typeof v === 'number' && Number.isFinite(v) ? formatCurrency(v, currency) : '-'
}

/** preview.representation as the categorize staging puts it (RepresentationVatApplied). */
interface StagedRepresentation {
  participants: number
  rule: string
  deductible_vat: number
  non_deductible_vat: number
  per_person_cap: number | null
  lines: Array<{ rate: number; vat: number }>
  /** Where the receipt's rates come from: its VAT breakdown (receipt), its line items, inferred from its net and VAT, or an edited reading alone (an agent's, or any other door's). */
  basis: 'receipt' | 'line_items' | 'inferred' | 'agent_reading' | 'edited_reading'
  stated_vat_amount?: number
}

function stagedRepresentation(value: unknown): StagedRepresentation | null {
  if (!value || typeof value !== 'object') return null
  const one = value as Partial<StagedRepresentation>
  if (typeof one.participants !== 'number' || typeof one.deductible_vat !== 'number' || typeof one.non_deductible_vat !== 'number') return null
  return {
    participants: one.participants,
    rule: typeof one.rule === 'string' ? one.rule : '',
    deductible_vat: one.deductible_vat,
    non_deductible_vat: one.non_deductible_vat,
    per_person_cap: typeof one.per_person_cap === 'number' ? one.per_person_cap : null,
    lines: Array.isArray(one.lines)
      ? one.lines.filter((line) => line && typeof line.rate === 'number' && typeof line.vat === 'number')
      : [],
    basis:
      one.basis === 'line_items' || one.basis === 'inferred' || one.basis === 'agent_reading' || one.basis === 'edited_reading'
        ? one.basis
        : 'receipt',
    ...(typeof one.stated_vat_amount === 'number' ? { stated_vat_amount: one.stated_vat_amount } : {}),
  }
}

/** The receipt's VAT line, labelled by where its rate comes from. */
const REPRESENTATION_LINE_LABEL = {
  receipt: 'preview_representation_line',
  line_items: 'preview_representation_line_items',
  inferred: 'preview_representation_line_inferred',
  agent_reading: 'preview_representation_line_agent',
  edited_reading: 'preview_representation_line_edited',
} as const

/**
 * How the VAT line of a representation meal was held to the rule: the head
 * count, the receipt's VAT per rate, the rule and what is deducted, so the
 * approver sees the basis and not only the line it gave.
 */
function RepresentationBasis({ value }: { value: unknown }) {
  const t = useTranslations('pending')
  const applied = stagedRepresentation(value)
  if (!applied) return null
  const cap = applied.per_person_cap ?? 0
  const rule = applied.stated_vat_amount !== undefined
    ? t('preview_representation_rule_stated')
    : applied.rule === 'cap_single_rate'
      ? t('preview_representation_rule_cap_single_rate', { cap })
      : applied.rule === 'schablon_mixed'
        ? t('preview_representation_rule_schablon_mixed', { cap })
        : applied.rule === 'proportional_mixed'
          ? t('preview_representation_rule_proportional_mixed', { base: REPRESENTATION_BASE_PER_PERSON })
          : applied.rule === 'no_participants'
            ? t('preview_representation_rule_no_participants')
            : t('preview_representation_rule_actual', { base: REPRESENTATION_BASE_PER_PERSON })
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground mb-1">{t('preview_representation_title')}</p>
      <FactList>
        <Fact label={t('preview_representation_participants')} numeric>{applied.participants}</Fact>
        {applied.lines.map((line) => (
          <Fact key={line.rate} label={t(REPRESENTATION_LINE_LABEL[applied.basis], { rate: line.rate })} numeric>
            {formatCurrency(line.vat)}
          </Fact>
        ))}
        <Fact label={t('preview_representation_rule')}>{rule}</Fact>
        <Fact label={t('preview_representation_deductible')} numeric>{formatCurrency(applied.deductible_vat)}</Fact>
        <Fact label={t('preview_representation_non_deductible')} numeric>{formatCurrency(applied.non_deductible_vat)}</Fact>
      </FactList>
    </div>
  )
}

function CategorizePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  // The exact journal lines the approval will post (net cost line, VAT line,
  // gross bank line, SEK): staged by the server since the preview-lines fix.
  const lines = (data.lines as Array<{ account_number?: string; debit_amount?: number; credit_amount?: number; description?: string }>) || []
  const vatLines = (data.vat_lines as Array<{ account_number: string; debit_amount: number; credit_amount: number; description: string }>) || []
  // Entry date first, then (for a bank row in another currency) its own
  // amount beside the SEK lines: review-model's categorizeFacts.
  const facts = proposalFacts('categorize_transaction', data) ?? []
  // The template heads the block itself ("Det här bokförs").
  const caption = template ? null : <p className="text-xs text-muted-foreground mb-1">{t('preview_field.voucher')}</p>

  if (lines.length > 0) {
    return (
      <div className="space-y-2 text-sm">
        <FactRows groups={facts} />
        {caption}
        <StagedLinesTable lines={lines} />
        <RepresentationBasis value={data.representation} />
      </div>
    )
  }

  // Some operations carry their kontering under the generic `preview_lines`
  // key instead (the shape every other staged type renders through). Read it
  // before falling through to the legacy summary, which would otherwise show
  // blank accounts for a preview that does describe the entry in full.
  if (isKonteringLines(data.preview_lines)) {
    return (
      <div className="space-y-2 text-sm">
        {caption}
        <PreviewKonteringTable lines={data.preview_lines} />
      </div>
    )
  }

  // Legacy summary for operations staged before the preview carried full
  // lines: debit/credit accounts + gross amount + separate VAT rows.
  const legacyAmount = typeof data.amount === 'number' && Number.isFinite(data.amount)
    ? data.amount
    : null
  // On the review template a proposal staged without its kontering states
  // the date and the amount; the template marks the account as missing in a
  // row of its own, so two blank account rows would say the same thing twice.
  const noAccounts = !data.debit_account && !data.credit_account
  if (template && noAccounts) {
    return (
      <div className="text-sm">
        <FactRows groups={facts} />
        <FactList className={facts.some((group) => group.length > 0) ? 'border-t-0' : undefined}>
          <Fact label={t('preview_field.amount')} numeric>
            {legacyAmount === null ? '-' : formatCurrency(legacyAmount, (data.currency as string) || 'SEK')}
          </Fact>
        </FactList>
      </div>
    )
  }
  return (
    <div className="space-y-3 text-sm">
      <FactList>
        <Fact label={t('preview_debit_account')} mono>{String(data.debit_account ?? '')}</Fact>
        <Fact label={t('preview_credit_account')} mono>{String(data.credit_account ?? '')}</Fact>
        {/* A preview with no usable amount used to render "NaN kr": show the
            gap as a gap instead of a number that isn't one. */}
        <Fact label={t('preview_field.amount')} mono>
          {legacyAmount === null ? '-' : formatCurrency(legacyAmount, (data.currency as string) || 'SEK')}
        </Fact>
      </FactList>
      {vatLines.length > 0 && (
        <div className={cn(!template && 'border-t-hairline pt-2')}>
          <p className="text-xs text-muted-foreground mb-1">{t('preview_vat_lines')}</p>
          <StagedLinesTable lines={vatLines} />
        </div>
      )}
    </div>
  )
}

// One staged (or replaced) invoice line as the staging tools put it in
// preview_data: create_invoice and update_invoice both carry the effective
// vat_rate and any posting-account override, so a rebooking is visible to the
// approver, not only the amount (issue #1642).
interface PreviewInvoiceLine {
  description: string
  quantity: number
  unit: string
  unit_price?: number
  line_total: number
  vat_rate?: number
  revenue_account?: string | null
  article_id?: string | null
  line_type?: string
  // ROT/RUT and periodisering markers: a full replace that drops one of
  // these must be visible to the approver, not only the amounts.
  deduction_type?: string | null
  accrual_period_start?: string | null
  accrual_period_end?: string | null
  /** A recurring schedule's line: periodiserad to the period its invoice covers. */
  accrue_to_period?: boolean
  /** A recurring schedule's line: the article it is linked to, and its tags. */
  article_name?: string | null
  dimensions?: Record<string, string> | null
  /** The two above, as the line shows them. */
  assigned?: string
}

function isPreviewInvoiceLines(value: unknown): value is PreviewInvoiceLine[] {
  return (
    Array.isArray(value) &&
    value.every((row) => row != null && typeof row === 'object' && typeof (row as PreviewInvoiceLine).description === 'string')
  )
}

function InvoiceLineRows({ items, currency }: { items: PreviewInvoiceLine[]; currency: string }) {
  const t = useTranslations('pending')
  return (
    <div className="space-y-1">
      {items.map((item, i) => (
        <Fragment key={i}>
          <div className="flex justify-between text-xs">
            <span className="min-w-0 truncate mr-4">
              {item.description}
              {item.line_type === 'text' ? null : ` (${item.quantity} ${item.unit})`}
              {typeof item.vat_rate === 'number' && item.line_type !== 'text' && (
                <span className="text-muted-foreground"> · {t('preview_line_vat_rate', { rate: item.vat_rate })}</span>
              )}
              {item.revenue_account && (
                <span className="text-muted-foreground font-mono"> · {item.revenue_account}</span>
              )}
              {item.deduction_type && (
                <span className="text-muted-foreground">
                  {' · '}
                  {isDeductionType(item.deduction_type) ? DEDUCTION_TYPE_LABELS[item.deduction_type].ledger : t('preview_line_tax_reduction')}
                </span>
              )}
              {item.accrual_period_start && item.accrual_period_end && (
                <span className="text-muted-foreground"> · {t('preview_line_accrual_range', { from: item.accrual_period_start, to: item.accrual_period_end })}</span>
              )}
              {item.accrue_to_period && <span className="text-muted-foreground"> · {t('preview_line_accrue_to_period')}</span>}
            </span>
            <span className="font-mono tabular-nums whitespace-nowrap">
              {item.line_type === 'text' ? '' : money(item.line_total, currency)}
            </span>
          </div>
          {/* Not in the row above, which is cut where it does not fit. */}
          {item.assigned && <div className="text-xs text-muted-foreground">{item.assigned}</div>}
        </Fragment>
      ))}
    </div>
  )
}

// The staging tools' VAT-treatment explanation (explainVatTreatment): why an
// EU customer got Swedish VAT, or a Swedish rate on a reverse-charge invoice.
// Rendered as the card's one ochre sentence per warning; the list is at most
// one entry today. Older ops without the field render unchanged.
interface PreviewVatWarning {
  code: string
  message_sv: string
}

function readVatWarnings(value: unknown): PreviewVatWarning[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (row): row is PreviewVatWarning =>
      row != null && typeof row === 'object' && typeof (row as PreviewVatWarning).message_sv === 'string',
  )
}

function VatWarningLines({ data }: { data: Record<string, unknown> }) {
  const warnings = readVatWarnings(data.vat_warnings)
  if (warnings.length === 0) return null
  return (
    <>
      {warnings.map((warning) => (
        <AttnLine key={warning.code}>{warning.message_sv}</AttnLine>
      ))}
    </>
  )
}

/**
 * The buyers who share the invoice's skattereduktion, as staged: who, the
 * masked number and each one's kronor. The approver is the last to see them
 * before each becomes a claim of their own to Skatteverket.
 */
function DeductionBuyerFacts({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  const buyers = Array.isArray(data.deduction_buyers) ? (data.deduction_buyers as unknown[]) : []
  const rows = buyers.filter((row): row is Record<string, unknown> => row != null && typeof row === 'object')
  if (rows.length === 0) return null
  return (
    <div className={cn('space-y-1', !template && 'border-t-hairline pt-2')}>
      <div className="text-xs text-muted-foreground">{t('preview_deduction_buyers')}</div>
      <FactList>
        {rows.map((buyer, index) => (
          <Fact
            key={index}
            label={[buyer.name, buyer.personnummer_masked].filter(Boolean).map(String).join(', ')}
            numeric
            alignEnd
          >
            {money(buyer.amount, 'SEK')}
          </Fact>
        ))}
      </FactList>
    </div>
  )
}

function InvoicePreview({ data, selfBilled = false }: { data: Record<string, unknown>; selfBilled?: boolean }) {
  const template = useIsTemplate()
  const t = useTranslations('pending')
  const items = isPreviewInvoiceLines(data.items) ? data.items : []
  const [head = [], totals = []] = proposalFacts(selfBilled ? 'create_self_billed_invoice' : 'create_invoice', data) ?? []

  return (
    <div className="space-y-3 text-sm">
      <VatWarningLines data={data} />
      <FactRows groups={[head]} />
      {items.length > 0 && (
        <div className={cn(!template && 'border-t-hairline pt-2')}>
          <InvoiceLineRows items={items} currency={(data.currency as string) || 'SEK'} />
        </div>
      )}
      <DeductionBuyerFacts data={data} />
      {selfBilled && typeof data.posts_on_approval === 'boolean' && (
        <p className="text-muted-foreground">
          {t(data.posts_on_approval ? 'preview_self_billed_posts' : 'preview_self_billed_cash')}
          {isUuid(data.document_id) &&
            ` ${t(data.posts_on_approval ? 'preview_self_billed_document_posts' : 'preview_self_billed_document_cash')}`}
        </p>
      )}
      <div className={cn(!template && 'border-t-hairline pt-2')}>
        <FactRows groups={[totals]} totalsFrom={0} />
      </div>
    </div>
  )
}

// A registration's fields as staged: the text or date, '-' where it is absent.
const textOrDash = (value: unknown) => (typeof value === 'string' && value.trim() ? value : '-')
const dateOrDash = (value: unknown) => (typeof value === 'string' && value ? formatDate(value) : '-')
/** The verifikat a registration is tied to: its label and, when staged, its date. */
const registeredVoucherLine = (data: Record<string, unknown>) =>
  [textOrDash(data.voucher_label), typeof data.voucher_date === 'string' && data.voucher_date ? formatDate(data.voucher_date) : null]
    .filter(Boolean)
    .join(', ')

/**
 * A create_invoice staged by gnubok_register_booked_invoice (crm#1094):
 * nothing is posted and there are no draft lines, so what the approver checks
 * is which invoice it is, the verifikat it is tied to and what is left to pay.
 */
function RegisterBookedInvoicePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  const currency = (data.currency as string) || 'SEK'
  const voucher = registeredVoucherLine(data)

  return (
    <div className="space-y-3 text-sm">
      <FactList>
        <Fact label={t('preview_field.customer_name')}>{textOrDash(data.customer_name)}</Fact>
        <Fact label={t('preview_field.invoice_number')} mono>{textOrDash(data.invoice_number)}</Fact>
        <Fact label={t('preview_field.invoice_date')} numeric>{dateOrDash(data.invoice_date)}</Fact>
        <Fact label={t('preview_field.due_date')} numeric>{dateOrDash(data.due_date)}</Fact>
        <Fact label={t('preview_field.voucher_label')} numeric>{voucher}</Fact>
        {typeof data.voucher_description === 'string' && data.voucher_description.trim() && (
          <Fact label={t('preview_field.voucher_description')}>{data.voucher_description}</Fact>
        )}
      </FactList>
      <FactList className={cn(!template && 'border-t-hairline pt-2')}>
        <Fact label={t('preview_field.vat_amount')} numeric alignEnd>{money(data.vat_amount, currency)}</Fact>
        <Fact label={t('preview_field.total')} numeric alignEnd>{money(data.total, currency)}</Fact>
        {/* A foreign invoice: the rate read from its verifikat, and the kronor that verifikat books. */}
        {typeof data.exchange_rate === 'number' && (
          <Fact label={t('preview_field.exchange_rate')} numeric alignEnd>
            {new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 6 }).format(data.exchange_rate)} ({money(data.total_sek, 'SEK')})
          </Fact>
        )}
        <Fact label={t('preview_field.invoice_remaining')} numeric alignEnd strong>{money(data.remaining_amount, currency)}</Fact>
        {typeof data.balance_as_of === 'string' && data.balance_as_of && (
          <Fact label={t('preview_field.balance_as_of')} numeric alignEnd>{formatDate(data.balance_as_of)}</Fact>
        )}
      </FactList>
    </div>
  )
}

/**
 * The same for a create_supplier_invoice_from_inbox staged by
 * gnubok_register_booked_supplier_invoice: the invoice takes the verifikat's
 * own rows, so they show as that verifikat's lines, captioned as booked
 * already, never as a kontering about to be posted.
 */
function RegisterBookedSupplierInvoicePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  const currency = (data.currency as string) || 'SEK'
  const voucher = registeredVoucherLine(data)
  const voucherLinesCaption = t('preview_registered_voucher_lines')

  return (
    <div className="space-y-3 text-sm">
      <FactList>
        <Fact label={t('preview_field.supplier_name')}>{textOrDash(data.supplier_name)}</Fact>
        <Fact label={t('preview_field.supplier_invoice_number')} mono>{textOrDash(data.supplier_invoice_number)}</Fact>
        {typeof data.payment_reference === 'string' && data.payment_reference.trim() && (
          <Fact label={t('preview_field.payment_reference')} mono>{data.payment_reference}</Fact>
        )}
        {typeof data.arrival_number === 'number' && (
          <Fact label={t('preview_field.arrival_number')} mono>{data.arrival_number}</Fact>
        )}
        <Fact label={t('preview_field.invoice_date')} numeric>{dateOrDash(data.invoice_date)}</Fact>
        <Fact label={t('preview_field.due_date')} numeric>{dateOrDash(data.due_date)}</Fact>
        <Fact label={t('preview_field.voucher_label')} numeric>{voucher}</Fact>
        {typeof data.voucher_description === 'string' && data.voucher_description.trim() && (
          <Fact label={t('preview_field.voucher_description')}>{data.voucher_description}</Fact>
        )}
      </FactList>
      {isKonteringLines(data.voucher_lines) && (
        <div className={cn('space-y-1', !template && 'border-t-hairline pt-2')}>
          <p className="text-xs text-muted-foreground">{voucherLinesCaption}</p>
          <PreviewKonteringTable lines={data.voucher_lines} label={voucherLinesCaption} />
        </div>
      )}
      <FactList className={cn(!template && 'border-t-hairline pt-2')}>
        <Fact label={t('preview_field.subtotal')} numeric alignEnd>{money(data.subtotal, currency)}</Fact>
        <Fact label={t('preview_field.vat_amount')} numeric alignEnd>{money(data.vat_amount, currency)}</Fact>
        <Fact label={t('preview_field.total')} numeric alignEnd>{money(data.total, currency)}</Fact>
        <Fact label={t('preview_field.invoice_remaining')} numeric alignEnd strong>{money(data.invoice_remaining, currency)}</Fact>
        {typeof data.balance_as_of === 'string' && data.balance_as_of && (
          <Fact label={t('preview_field.balance_as_of')} numeric alignEnd>{formatDate(data.balance_as_of)}</Fact>
        )}
      </FactList>
    </div>
  )
}

interface PreviewSupplierInvoiceLine {
  description?: string
  account_number?: string
  line_total?: number
}

/**
 * A supplier invoice read from the inbox, on the review template: the fields
 * a person checks against the file, the invoice rows with the account each
 * is booked on, and the sums. A credit note registered on its own states the
 * verifikat too. The other surfaces keep the generic preview.
 */
function SupplierInvoicePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const tLines = useTranslations('voucher_lines')
  const accountNames = useContext(AccountNamesContext)
  const currency = (data.currency as string) || 'SEK'
  const [head = [], totals = [], slp = []] = proposalFacts('create_supplier_invoice_from_inbox', data) ?? []
  const items = Array.isArray(data.items_preview) ? (data.items_preview as PreviewSupplierInvoiceLine[]) : []
  return (
    <div className="space-y-3 text-sm">
      <FactRows groups={[head]} />
      {items.length > 0 && (
        <table className="w-full border-collapse text-[13px]" aria-label={t('review_invoice_lines')}>
          <thead>
            <tr>
              <th className={VTH_CLASS}>{tLines('account')}</th>
              <th className={VTH_CLASS}>{tLines('description')}</th>
              <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('preview_field.subtotal')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, index) => (
              <tr key={index}>
                <td className={VTD_CLASS}>
                  {item.account_number ? (
                    <>
                      <span className="font-mono text-sm">{item.account_number}</span>
                      {accountNames[item.account_number] && <span className="ml-1">{accountNames[item.account_number]}</span>}
                    </>
                  ) : (
                    '-'
                  )}
                </td>
                <td className={cn(VTD_CLASS, 'text-muted-foreground')} data-ph-mask="">{item.description ?? ''}</td>
                <td className={cn(VTD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')} data-ph-mask="">
                  {isLedgerCurrency(currency) && typeof item.line_total === 'number' ? formatAmount(item.line_total) : money(item.line_total, currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <AccrualFacts data={data} />
      <FactRows groups={[totals]} totalsFrom={0} />
      {slp.length > 0 && <FactRows groups={[slp]} />}
      {isEntryPreview(data.journal_entry) && <VoucherPreview data={data.journal_entry} showSeries={statesSeries(data.journal_entry)} />}
    </div>
  )
}

interface PreviewAccrualLine {
  line_number: number
  account_number: string
  balance_account: string
  period_start: string
  period_end: string
  months: Array<{ month: string; amount_sek: number }> | null
  source?: string
}

/** Months listed in full up to this many; a longer plan shows its first ones and a count. */
const ACCRUAL_MONTHS_SHOWN = 12

interface PreviewAccruals {
  lines: PreviewAccrualLine[]
  skipped: Array<{ line_number: number; reason: string }>
  /** The invoice is in another currency: the months, in kronor, say so. */
  foreign: boolean
}

/**
 * The periodisering the staged lines carry (preview.accruals, lib/operations/
 * stated-period-defaults.ts): each line's period and balance account, and
 * the kronor each month books, the split the schedule is created with.
 * Nothing, and no hooks, when the preview names none.
 */
function AccrualFacts({ data }: { data: Record<string, unknown> }) {
  const accruals = (data.accruals ?? null) as { lines?: unknown; skipped?: unknown } | null
  const lines = Array.isArray(accruals?.lines) ? (accruals.lines as PreviewAccrualLine[]) : []
  const skipped = Array.isArray(accruals?.skipped) ? (accruals.skipped as PreviewAccruals['skipped']) : []
  const foreign = !isLedgerCurrency(typeof data.currency === 'string' ? data.currency : null)
  return lines.length === 0 && skipped.length === 0 ? null : <AccrualFactsList lines={lines} skipped={skipped} foreign={foreign} />
}

function AccrualFactsList({ lines, skipped, foreign }: PreviewAccruals) {
  const tAccrual = useTranslations('stated_period_accrual')
  const locale = useLocale()
  return (
    <div className="space-y-2" data-ph-mask="">
      <p className="text-xs font-medium text-muted-foreground">{tAccrual('heading')}</p>
      {lines.map((line) => (
        <div key={line.line_number} className="space-y-1">
          <p>
            {tAccrual(line.source === 'underlag' ? 'line_from_invoice' : 'line', {
              line: line.line_number,
              account: line.account_number,
              balance: line.balance_account,
              first: formatPeriodMonth(line.period_start, locale),
              last: formatPeriodMonth(line.period_end, locale),
            })}
          </p>
          {line.months ? (
            <table className="w-full border-collapse text-[13px]" aria-label={tAccrual('months_label', { line: line.line_number })}>
              <tbody>
                {line.months.slice(0, ACCRUAL_MONTHS_SHOWN).map((month) => (
                  <tr key={month.month}>
                    <td className={cn(VTD_CLASS, 'text-muted-foreground')}>{formatPeriodMonth(`${month.month}-01`, locale)}</td>
                    <td className={cn(VTD_CLASS, 'whitespace-nowrap pr-0 text-right tabular-nums')}>
                      {foreign ? formatCurrency(month.amount_sek, 'SEK') : formatAmount(month.amount_sek)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="text-xs text-muted-foreground">{tAccrual('months_unknown')}</p>
          )}
          {line.months && line.months.length > ACCRUAL_MONTHS_SHOWN && (
            <p className="text-xs text-muted-foreground">{tAccrual('more_months', { count: line.months.length - ACCRUAL_MONTHS_SHOWN })}</p>
          )}
        </div>
      ))}
      {skipped.map((skip) => (
        <p key={`skipped-${skip.line_number}`} className="text-xs text-muted-foreground">
          {tAccrual(skip.reason === 'period_refused' ? 'skipped_period_refused' : 'skipped_months_closed', { line: skip.line_number })}
        </p>
      ))}
    </div>
  )
}

/**
 * A bank row matched to a customer invoice, on the review template: the bank
 * row is the proposal's underlag, so the proposal states the invoice.
 */
function MatchInvoiceFacts({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const txDate = typeof data.transaction_date === 'string' ? data.transaction_date : null
  const invoiceDate = typeof data.invoice_date === 'string' ? data.invoice_date : null
  // The same nudge as the two-card preview: more than a month apart.
  const drift =
    txDate && invoiceDate && Math.abs(new Date(txDate).getTime() - new Date(invoiceDate).getTime()) > 31 * 24 * 60 * 60 * 1000
  return (
    <div className="space-y-2 text-sm">
      <FactRows groups={proposalFacts('match_transaction_invoice', data) ?? []} />
      {drift && <p className="text-xs text-muted-foreground">{t('preview_match_date_drift')}</p>}
    </div>
  )
}

/**
 * A document attached to a bank row, on the review template: the file and
 * the bank row are the underlag slot's, so the proposal names the two.
 */
function AttachDocumentFacts({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const amount = typeof data.transaction_amount === 'number' ? data.transaction_amount : null
  return (
    <FactList>
      <Fact label={t('preview_link_file')}>{textOrDash(data.document_file_name)}</Fact>
      <Fact label={t('review_bank_row')}>{textOrDash(data.transaction_description)}</Fact>
      {typeof data.transaction_date === 'string' && data.transaction_date && (
        <Fact label={t('preview_field.date')} numeric>{data.transaction_date}</Fact>
      )}
      {amount !== null && (
        <Fact label={t('preview_field.amount')} numeric>{formatCurrency(amount, (data.transaction_currency as string) || 'SEK')}</Fact>
      )}
    </FactList>
  )
}

/** The invoice fields an update can change, each named by pending.update_invoice_field_<field>. */
const UPDATE_INVOICE_FIELDS = new Set(['notes', 'invoice_date', 'due_date', 'delivery_date', 'your_reference', 'our_reference'])

function UpdateInvoicePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  const currency = (data.currency as string) || 'SEK'
  const changes = (data.changes && typeof data.changes === 'object' ? (data.changes as Record<string, unknown>) : {})
  const headerEntries = Object.entries(changes).filter(
    // The deduction shows below as the amount the invoice gets.
    ([key, value]) => key !== 'items' && key !== 'default_dimensions' && key !== 'deduction_amount' && key !== 'invoice_design_id' && value !== undefined,
  )
  const hasDimensionChange = 'default_dimensions' in changes
  const dimensionBag = changes.default_dimensions as Record<string, string> | undefined
  const newItems = isPreviewInvoiceLines(data.items) ? data.items : null
  const currentItems = isPreviewInvoiceLines(data.current_items) ? data.current_items : null
  const showsTotals = newItems !== null && typeof data.total === 'number'
  const showsDeduction = typeof data.deduction_total === 'number'

  return (
    <div className="space-y-3 text-sm">
      <VatWarningLines data={data} />
      <FactList>
        <Fact label={t('preview_field.customer_name')}>{String(data.customer_name ?? '')}</Fact>
        <Fact label={t('preview_field.invoice')}>{data.invoice_number ? String(data.invoice_number) : t('preview_invoice_draft')}</Fact>
        {headerEntries.map(([key, value]) => (
          // null is an explicit clear (delivery_date: null), not a missing value
          <Fact key={key} label={UPDATE_INVOICE_FIELDS.has(key) ? t(`update_invoice_field_${key}`) : key.replace(/_/g, ' ')}>
            {value === null ? t('preview_value_cleared') : renderValue(value, (count) => t('preview_value_rows', { count }))}
          </Fact>
        ))}
        {'invoice_design_id' in changes && (
          <Fact label={t('preview_field.invoice_design_name')}>
            {String(data.invoice_design_name ?? t('preview_invoice_design_standard'))}
          </Fact>
        )}
        {hasDimensionChange && (
          <Fact label={t('preview_dimensions')} mono>
            {dimensionBag && Object.keys(dimensionBag).length > 0
              ? Object.entries(dimensionBag).map(([dim, code]) => `${dim}: ${code}`).join(', ')
              : t('preview_value_cleared')}
          </Fact>
        )}
      </FactList>
      {/* Full replace: show what goes away next to what comes in, so a
          quantity fix that also moves revenue off the article's account
          (3041 to 3001) or changes the VAT rate is visible before approval. */}
      {currentItems && (
        <div className={cn('space-y-1', !template && 'border-t-hairline pt-2')}>
          <div className="text-xs text-muted-foreground">
            {t(currentItems.length > 0 ? 'update_invoice_current_rows' : 'update_invoice_current_rows_none')}
          </div>
          {currentItems.length > 0 && <InvoiceLineRows items={currentItems} currency={currency} />}
        </div>
      )}
      {newItems && (
        <div className={cn('space-y-1', !template && 'border-t-hairline pt-2')}>
          <div className="text-xs text-muted-foreground">{t('preview_new_lines')}</div>
          <InvoiceLineRows items={newItems} currency={currency} />
        </div>
      )}
      <DeductionBuyerFacts data={data} />
      {(showsTotals || showsDeduction) && (
        <FactList className={cn(!template && 'border-t-hairline pt-2')}>
          {showsTotals && (
            <>
              <Fact label={t('preview_field.subtotal')} numeric alignEnd>{money(data.subtotal, currency)}</Fact>
              <Fact label={t('preview_field.vat_amount')} numeric alignEnd>{money(data.vat_amount, currency)}</Fact>
              <Fact label={t('preview_field.total')} numeric alignEnd strong>{money(data.total, currency)}</Fact>
            </>
          )}
          {showsDeduction && (
            <Fact label={t('preview_field.deduction_total')} numeric alignEnd>{money(data.deduction_total, currency)}</Fact>
          )}
        </FactList>
      )}
    </div>
  )
}

// Staged or posted lines through the shared VoucherLinesTable, named from
// this card's AccountNamesContext and never the active company's chart: the
// operation may be another company's. voucherLineViews reads every line shape
// the payloads use (account/debit/credit and account_number/debit_amount/
// credit_amount).

// The line-text column folded to nothing (not removed: the Summa row spans
// it, so its figures stay under Debet and Kredit).
const LEDGER_NARROW_CLASS =
  '@max-[460px]:[&_td:nth-child(2):nth-last-child(3)]:invisible @max-[460px]:[&_td:nth-child(2):nth-last-child(3)]:max-w-0 @max-[460px]:[&_td:nth-child(2):nth-last-child(3)]:overflow-hidden @max-[460px]:[&_td:nth-child(2):nth-last-child(3)]:whitespace-nowrap @max-[460px]:[&_td:nth-child(2):nth-last-child(3)]:px-0 @max-[460px]:[&_th:nth-child(2):nth-last-child(3)]:invisible @max-[460px]:[&_th:nth-child(2):nth-last-child(3)]:max-w-0 @max-[460px]:[&_th:nth-child(2):nth-last-child(3)]:overflow-hidden @max-[460px]:[&_th:nth-child(2):nth-last-child(3)]:whitespace-nowrap @max-[460px]:[&_th:nth-child(2):nth-last-child(3)]:px-0'

export function StagedLinesTable({
  lines,
  showTotals = false,
  label,
  maxRows,
}: {
  lines: readonly PostingLineLike[]
  showTotals?: boolean
  label?: string
  /** Lists at most this many rows, then counts the rest; the Summa row still adds up every row. */
  maxRows?: number
}) {
  const accountNames = useContext(AccountNamesContext)
  // The review of one proposal reads the lines as a ledger: plain amounts
  // with the Summa row, so debit and credit are seen to balance. The confirm
  // surfaces state kronor.
  const template = useIsTemplate()
  const t = useTranslations('pending')
  const title = useContext(ReviewTitleContext)?.toLowerCase() ?? null
  const views = voucherLineViews(lines)
  // A line text the proposal's title already carries (the bank text of a
  // categorisation) is not repeated on every row.
  const repeated = title
    ? views.map((line) => line.description?.trim()).filter((text): text is string => !!text && title.includes(text.toLowerCase()))
    : []
  return (
    <VoucherLinesTable
      accountNames={accountNames}
      withCurrency={!template}
      showTotals={showTotals || (template && lines.length > 1)}
      aria-label={label ?? (template ? t('review_ledger_label') : undefined)}
      redundantTexts={repeated}
      // In a narrow column (a phone, the review beside its file) the line
      // text gives way: account, debit and credit are never cut or scrolled
      // out of view. The cell is the second of four; the Summa row has three.
      className={template ? LEDGER_NARROW_CLASS : undefined}
      lines={views}
      maxRows={maxRows}
    />
  )
}

// showSeries: false for a toEntryPreview payload, which carries no series;
// the engine picks it per source type at commit, so defaulting to A here
// would state a series the verifikat may not get. A payload that states the
// series the engine will pick (mark_invoice_paid's, a webshop booking's)
// shows it. The missing-underlag
// warning (BFL 5 kap 6 §) is read by complianceWarningOf and rendered by
// OperationPreview above every preview type, not here.
function VoucherPreview({ data, showSeries = true }: { data: Record<string, unknown>; showSeries?: boolean }) {
  const tWarnings = useTranslations('voucherWarnings')
  const locale = useLocale()
  const lines = (data.lines as PostingLineLike[]) || []
  // The booking-time warnings the person confirmed when the voucher was staged.
  const confirmedWarnings = Array.isArray(data.voucher_warnings) ? (data.voucher_warnings as VoucherWarning[]) : []

  return (
    <div className="space-y-3 text-sm">
      {/* A lines-only payload (mark_invoice_paid's journal_entry_preview) has
          no date or text of its own: no empty rows for them. The
          momsdeklaration impact (crm#1447) is one of the fields. */}
      <FactRows groups={[voucherFacts(data, showSeries)]} />
      {/* The kontering with, when the payload carries them, its sums. */}
      {lines.length > 0 && <StagedLinesTable lines={lines} showTotals={data.total_debit != null && data.total_credit != null} />}
      {confirmedWarnings.length > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">{tWarnings('pending_heading')}</div>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {confirmedWarnings.map((w) => (
              <li key={w.code}>{locale === 'en' ? w.message_en : w.message_sv}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function BulkBookPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  // Samlingsverifikat over N bank rows. The staged kontering IS what the RPC
  // posts on approval, so it is the load-bearing part of this card; the
  // aggregates alone ("-720, 2 tx, expense") cannot tell a right booking from
  // a wrong one. Journal lines are SEK; the bank sum is shown in the rows'
  // own currency so a foreign batch is never misread as SEK.
  const lines = (data.lines as PostingLineLike[]) || []
  const linkExisting = data.mode === 'link_existing'

  return (
    <div className="space-y-3 text-sm">
      <FactRows groups={proposalFacts('bulk_book_transactions', data) ?? []} />
      {lines.length > 0 && <StagedLinesTable lines={lines} showTotals />}
      {linkExisting && lines.length === 0 && (
        <p className="text-xs text-muted-foreground">
          {t('bulk_book_links_existing')}
        </p>
      )}
    </div>
  )
}

function CorrectEntryPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const original = (data.original as {
    voucher?: string
    entry_date?: string
    description?: string
    lines?: PostingLineLike[]
  }) || {}
  const correction = (data.correction as {
    total_debit?: number
    total_credit?: number
    line_count?: number
    lines?: PostingLineLike[]
  }) || {}

  return (
    <div className="space-y-4 text-sm">
      <div>
        <p className="text-xs text-muted-foreground mb-1">
          {t('preview_original_voucher', { voucher: original.voucher ?? '', date: original.entry_date ?? '' })}
        </p>
        <p className="text-xs text-muted-foreground mb-2">{original.description ?? ''}</p>
        {original.lines && original.lines.length > 0 && <StagedLinesTable lines={original.lines} />}
      </div>
      <div>
        <p className="text-xs text-muted-foreground mb-1">
          {t('preview_corrected_voucher', { count: correction.line_count ?? correction.lines?.length ?? 0 })}
        </p>
        {correction.lines && correction.lines.length > 0 && (
          <StagedLinesTable lines={correction.lines} showTotals={correction.total_debit != null} />
        )}
      </div>
    </div>
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

// Render a primitive (string/number/bool), a short summary of an array, or a
// nested object pretty-printed. Used by UpdateInvoicePreview's header fields
// (GenericPreview states only labelled plain values). A one-line
// JSON.stringify has almost no break opportunities, so it ran out of the
// dialog instead of wrapping.
function renderValue(value: unknown, rows: (count: number) => string): ReactNode {
  if (value == null) return ''
  if (Array.isArray(value)) return rows(value.length)
  if (isPlainObject(value)) {
    return (
      <pre className="whitespace-pre-wrap break-words font-mono text-xs">
        {JSON.stringify(value, null, 2)}
      </pre>
    )
  }
  return String(value)
}

// A verifikat preview nested under a key: toEntryPreview's shape, which the
// deferred "Bokför" operations (supplier and customer invoices, VAT
// settlement, opening balances) stage as journal_entry. VoucherPreview
// already renders that shape, so it shows as the verifikat, not as its JSON.
function isEntryPreview(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value) || !Array.isArray(value.lines) || value.lines.length === 0) return false
  return value.lines.every(
    (line) =>
      isPlainObject(line) &&
      typeof line.account_number === 'string' &&
      typeof line.debit_amount === 'number' &&
      typeof line.credit_amount === 'number',
  )
}

// A preview_data value that is a kontering (array of account/debit/credit
// rows). Several staged op types carry one under keys like `preview_lines`
// without a dedicated preview component; rendering it as the actual
// verifikat rows is what makes the detail panel say what the agent will do.
function isKonteringLines(value: unknown): value is PostingLineLike[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (line) =>
        line != null &&
        typeof line === 'object' &&
        ('account' in line || 'account_number' in line) &&
        ('debit' in line || 'credit' in line || 'debit_amount' in line || 'credit_amount' in line),
    )
  )
}

function PreviewKonteringTable({ lines, label }: { lines: PostingLineLike[]; label?: string }) {
  const t = useTranslations('pending')
  return <StagedLinesTable lines={lines} label={label ?? t('proposed_kontering')} />
}

// Keys GenericPreview never lists as a row: period_status has its own banner
// and compliance_warning its own line above the preview (OperationPreview),
// so a row would state the same fact twice. registration_warnings are the
// agent's structured copy of a registration's compliance_warning (crm#1094).
const GENERIC_PREVIEW_SKIPPED_KEYS = new Set(['period_status', 'compliance_warning', 'registration_warnings'])

// One verifikat per row (journal_entries): each a toEntryPreview payload.
function isEntryPreviewList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every(isEntryPreview)
}

// An entry payload that names its verifikationsserie: the staging tool
// resolved it as the engine will at approval.
function statesSeries(entry: Record<string, unknown>): boolean {
  return typeof entry.voucher_series === 'string' && entry.voucher_series !== ''
}

// A plain value the card can state on one line: text, a number, yes/no, or a
// list of texts. Objects and lists of objects are structure for the agent.
function isFactValue(value: unknown): value is string | number | boolean | string[] {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string' || typeof value === 'boolean') return true
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')
}

// A changed field as the supplier dry run stages it.
function isChangePair(value: unknown): value is { from: unknown; to: unknown } {
  return isPlainObject(value) && Object.keys(value).length === 2 && 'from' in value && 'to' in value
}

// An update's changes (crm#1300) as two readings of the record: before, what
// the staged preview says each field held, and after, with the changes
// applied. Staging tools say it two ways: a { from, to } pair per field
// (suppliers), or the stored record beside the changes, as current
// (accounts, customers, articles) or previous (company settings). A field
// missing from before was staged without its old value.
function readUpdate(data: Record<string, unknown>) {
  const changes = isPlainObject(data.changes) ? data.changes : {}
  const stored = isPlainObject(data.current) ? data.current : isPlainObject(data.previous) ? data.previous : {}
  const before: Record<string, unknown> = { ...stored }
  const after: Record<string, unknown> = { ...stored }
  for (const [field, value] of Object.entries(changes)) {
    if (isChangePair(value)) {
      before[field] = value.from
      after[field] = value.to
    } else {
      after[field] = value
    }
  }
  return { fields: Object.keys(changes), before, after }
}

// An inline rättelse of a posted verifikat's text or date stages the old and
// new values side by side (correct_entry_metadata's dry run). They read as an
// update's { from, to } pairs, so the approver sees what the approval
// changes; a value it leaves alone is not listed.
function metadataCorrectionAsChanges(data: Record<string, unknown>): Record<string, unknown> {
  const { old_description, new_description, old_entry_date, new_entry_date, ...rest } = data
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  if (new_entry_date !== old_entry_date) changes.voucher_date = { from: old_entry_date, to: new_entry_date }
  if (new_description !== old_description) changes.voucher_description = { from: old_description, to: new_description }
  return { ...rest, changes }
}

/** The day a periodisering's months book on, as preview_value.release_day names it. */
function releaseDayCode(day: unknown): string {
  if (day == null || day === 1) return 'first'
  return day === 31 ? 'last' : String(day)
}

// A re-planned periodisering stages its last day, booking day and name before
// and after (replanRemainingInstallments' dry run). Each one that changes
// reads as an update's { from, to } pair; a name it keeps says which
// periodisering it is.
function accrualReplanAsChanges(data: Record<string, unknown>): Record<string, unknown> {
  const { period_end_before, period_end_after, release_day_before, release_day_after, description_before, description_after, ...rest } = data
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  if (description_after !== description_before) changes.description = { from: description_before, to: description_after }
  if (period_end_after !== period_end_before) changes.period_end = { from: period_end_before, to: period_end_after }
  const [dayBefore, dayAfter] = [releaseDayCode(release_day_before), releaseDayCode(release_day_after)]
  if (dayAfter !== dayBefore) changes.release_day = { from: dayBefore, to: dayAfter }
  return { ...rest, ...(changes.description ? {} : { description: description_after }), changes }
}

// A new periodisering states the day its months book on: the one chosen, or
// for an upplupen kostnad or intäkt always the last.
function newAccrualFacts(data: Record<string, unknown>): Record<string, unknown> {
  const { direction, balanceAccount, releaseDay } = data
  if ((direction !== 'expense' && direction !== 'revenue') || typeof balanceAccount !== 'string') return data
  return { ...data, release_day: isAccruedBalanceAccount(direction, balanceAccount) ? 'last' : releaseDayCode(releaseDay) }
}

// Employees named on a payslip card outside the review panel; more are counted.
const PAYSLIP_NAMES_COMPACT = 10

// The facts in the order they are read in. The database returns a stored
// preview's keys in an order of its own. What is not named in the order follows.
function inOrder(order: readonly string[], facts: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...new Set([...order, ...Object.keys(facts)])].map((key) => [key, facts[key]]))
}

// Absence, registered for an employee or reported by them: the decision,
// whose, what and when, then what the two say to each other.
const ABSENCE_FACT_ORDER = [
  'decision',
  'employee_name',
  'absence_type',
  'date_from',
  'date_to',
  'hours_per_day',
  'day_count',
  'days_to_register',
  'notes',
  'late_days',
  'overwritten_days',
  'employee_note',
  'decision_note',
]

// Each registered day the absence writes over (overwrittenAbsence) reads as
// one text: its date, its hours and its note, or its date alone when the key
// that proposed the absence may not read them. Outside the review panel the
// list stops after a week, as the one of worked days does.
function AbsencePreview({ data, detail }: { data: Record<string, unknown>; detail: boolean }) {
  const t = useTranslations('pending')
  const { overwritten_days: overwritten, overwritten_dates: dates, ...facts } = data
  const days = (Array.isArray(overwritten) ? overwritten : []).filter(isPlainObject)
  const note = ({ notes }: Record<string, unknown>) => (typeof notes === 'string' && !detail ? compactText(notes) : notes)
  const written = days.map((day) => [day.absence_date, t('preview_hours', { hours: Number(day.hours) }), note(day)].filter(Boolean).join(' · '))
  const lines = compactDays([...written, ...(Array.isArray(dates) ? dates : [])], detail, (count) => t('preview_entries_more', { count }))
  return <GenericPreview data={inOrder(ABSENCE_FACT_ORDER, { ...facts, ...(lines.length > 0 && { overwritten_days: lines }) })} detail={detail} />
}

// A salary run: which run, who, then from the gross pay to the net pay.
const SALARY_RUN_FACT_ORDER = [
  'salary_period',
  'pay_day',
  'employee_count',
  'payslip_employees',
  'employees_missing_email',
  'total_gross',
  'salary_tax',
  'total_avgifter',
  'rd_deduction_amount',
  'regional_support_amount',
  'avgifter_to_pay_amount',
  'total_net',
]

// A salary run's proposal states the run in the payroll's own field names: the
// month as one text or as two numbers, the payday, the run's totals and, for
// payslips, one row per employee. They read here as the facts the approver
// checks, under labels only a salary run uses (another preview's
// payment_date or total_tax is not a payday or a skatteavdrag).
function salaryRunFacts(data: Record<string, unknown>, detail: boolean): Record<string, unknown> {
  const { period, period_year, period_month, payment_date, total_tax, recipients, ...rest } = data
  const month =
    period ?? (typeof period_year === 'number' && typeof period_month === 'number' ? `${period_year}-${String(period_month).padStart(2, '0')}` : null)
  const names = (Array.isArray(recipients) ? recipients : []).flatMap((row) =>
    isPlainObject(row) && typeof row.employee_name === 'string' && row.employee_name !== '' ? [row.employee_name] : [],
  )
  const facts: Record<string, unknown> = { ...rest, salary_period: month, pay_day: payment_date, salary_tax: total_tax }
  if (detail || names.length <= PAYSLIP_NAMES_COMPACT) facts.payslip_employees = names
  else facts.employee_count = names.length
  return inOrder(SALARY_RUN_FACT_ORDER, facts)
}

// Keys a staging tool adds about the change itself, beside the record it
// stages (update_supplier's payment_details_changed): stated even when the
// record's own fields are not.
const UPDATE_SUMMARY_KEYS = new Set(['payment_details_changed'])

// An update staged as the record it leaves: the agent's dry-run answer
// (company settings, the tax profile, the bookkeeping lock, a supplier), so
// every changed field is also a top-level key, beside every field the update
// leaves alone. Those unchanged fields are not what the approval does: the
// card listed a company's address, bank details and org number under a
// change of two invoice texts it did not show (crm#1605).
function isResultingRecord(data: Record<string, unknown>, changedFields: string[]): boolean {
  return changedFields.length > 0 && changedFields.every((field) => field in data)
}

// A changed value the card cannot state on one line (an email-text bag, the
// per-currency payment accounts): the change shows under its label as
// changed, without the structure.
function isStructuredValue(value: unknown): boolean {
  if (isPlainObject(value)) return Object.keys(value).length > 0
  return Array.isArray(value) && value.length > 0 && !value.every((v) => typeof v === 'string')
}

// A changed text longer than this (an invoice footer, a late-fee text) shows
// before and after on lines of their own, and outside the review panel is
// cut (compactText).
const LONG_TEXT = 80

function isLongText(value: unknown): value is string {
  return typeof value === 'string' && (value.length > LONG_TEXT || value.includes('\n'))
}

// Outside the detail panel (the chat card, the confirm dialog) a long list of
// verifikat stops after a few; the Granskning panel shows them all.
const ENTRY_LIST_COMPACT = 3

// Free text a person wrote: a value shaped like a uuid is still their text,
// not a database handle, and the approver sees it like any other.
const FREE_TEXT_FIELDS = new Set(['voucher_description', 'employee_note', 'decision_note'])

// Whom and when a proposal is about, and nothing of what it does: a card that
// states no more says so as well. An employee's terms are what a salary run
// takes over from the register (set_run_salary, add_salary_run_employee).
const CONTEXT_FIELDS = new Set([
  'employee_name',
  'first_name',
  'last_name',
  'date_from',
  'date_to',
  'salary_type',
  'monthly_salary',
  'hourly_rate',
  'employment_degree',
  'tax_table_number',
  'tax_column',
])

function isHandle(key: string, value: unknown): boolean {
  return !FREE_TEXT_FIELDS.has(key) && isUuid(value)
}

function GenericPreview({ data, detail = false }: { data: Record<string, unknown>; detail?: boolean }) {
  const t = useTranslations('pending')
  const template = useIsTemplate()
  // A uuid is a database handle, not something the approver can check
  // against anything: the title already names the objects involved.
  // `will` is the staging tool's note to the agent, in English: on the
  // review template the bar states what the approval does, in the person's
  // language.
  const entries = Object.entries(data).filter(
    ([k, v]) => v != null && v !== '' && !GENERIC_PREVIEW_SKIPPED_KEYS.has(k) && !isHandle(k, v) && !(template && k === 'will'),
  )
  const entryPreviews = entries.filter(([, v]) => isEntryPreview(v))
  const entryLists = entries.filter(([, v]) => isEntryPreviewList(v))
  const konteringEntries = entries.filter(([, v]) => isKonteringLines(v))
  // preview_data keys are the staging tools' field names: a field shows only
  // under a preview_field label (sv and en), never as its raw key, and a
  // number shows as money when it is one (crm#1104). What the approval posts
  // is the verifikat above, from the executor's own builders.
  const stated = (key: string, v: unknown): v is string | number | boolean | string[] =>
    v != null && v !== '' && !isHandle(key, v) && isFactValue(v)
  const labelled = (obj: Record<string, unknown>) =>
    Object.entries(obj).filter(([k, v]) => stated(k, v) && t.has(`preview_field.${k}`)) as Array<
      [string, string | number | boolean | string[]]
    >
  const update = readUpdate(data)
  // An update staged as its resulting record states its changes, not the
  // record (crm#1605).
  const record = isResultingRecord(data, update.fields)
  const facts = labelled(Object.fromEntries(entries)).filter(([k]) => !record || UPDATE_SUMMARY_KEYS.has(k))
  // A labelled group shows its own labelled fields, one level down, instead
  // of a JSON dump of raw keys. An update's changes are the one group read
  // against what the record held, below.
  const groups = entries
    .filter(([k, v]) => !record && k !== 'changes' && isPlainObject(v) && !isEntryPreview(v) && t.has(`preview_field.${k}`))
    .map(([k, v]) => [k, v as Record<string, unknown>, labelled(v as Record<string, unknown>)] as const)
    .filter(([, , rows]) => rows.length > 0)
  // Each changed field with what it held, when the preview says, so the
  // approver judges the change without opening the record (crm#1300). A
  // field cleared shows as a change when its old value is known; a
  // structured one shows as changed.
  const changeFields = update.fields.filter((field) => {
    const after = update.after[field]
    const before = update.before[field]
    const cleared = after == null || after === ''
    return (
      t.has(`preview_field.${field}`) &&
      (stated(field, after) || (cleared && stated(field, before)) || isStructuredValue(after) || isStructuredValue(before))
    )
  })
  const fact = (key: string, value: string | number | boolean | string[], scope: Record<string, unknown>): ReactNode => {
    if (typeof value === 'boolean') return value ? t('preview_yes') : t('preview_no')
    if (typeof value === 'number') return formatPreviewNumber(key, value, scope)
    // A code (customer_type: eu_business) reads as its word where one exists.
    const word = (code: string) => (t.has(`preview_value.${key}.${code}`) ? t(`preview_value.${key}.${code}`) : code)
    return Array.isArray(value) ? value.map(word).join(', ') : word(value)
  }
  const factRow = (key: string, value: string | number | boolean | string[], scope: Record<string, unknown>, nested = false) => (
    <Fact key={key} label={t(`preview_field.${key}`)} mono={typeof value === 'number'} nested={nested}>
      {fact(key, value, scope)}
    </Fact>
  )
  // An empty or unreadable value (a dimension bag) shows as '-'. A long text
  // is cut outside the review panel, where the whole text is a click away.
  const changeValue = (field: string, value: unknown, scope: Record<string, unknown>): ReactNode => {
    if (!stated(field, value)) return '-'
    if (!detail && isLongText(value)) return compactText(value)
    return fact(field, value, scope)
  }
  const changeRow = (field: string) => {
    const before = update.before[field]
    const after = update.after[field]
    const known = field in update.before && (stated(field, before) || before == null || before === '')
    const beforeScope = { ...data, ...update.before }
    const afterScope = { ...data, ...update.after }
    const label = t(`preview_field.${field}`)
    if (isStructuredValue(after) || isStructuredValue(before)) {
      return (
        <Fact key={field} label={label} nested>
          {t('preview_change_structured')}
        </Fact>
      )
    }
    // A text too long for one line reads as the old text struck above the
    // new one, each kept as written (line breaks included).
    if (isLongText(before) || isLongText(after)) {
      return (
        <Fact key={field} label={label} nested>
          <span className="block space-y-1 text-left">
            {known && stated(field, before) && (
              <del className="block whitespace-pre-wrap text-muted-foreground">{changeValue(field, before, beforeScope)}</del>
            )}
            <ins className="block whitespace-pre-wrap no-underline">{changeValue(field, after, afterScope)}</ins>
          </span>
        </Fact>
      )
    }
    return (
      <Fact key={field} label={label} nested mono={typeof after === 'number' || typeof before === 'number'}>
        {known ? (
          <ValueChange before={changeValue(field, before, beforeScope)} after={changeValue(field, after, afterScope)} />
        ) : (
          changeValue(field, after, afterScope)
        )}
      </Fact>
    )
  }
  // An empty box under the title reads as "nothing to review", and so does one
  // that only names whom it is about. Say so.
  const statesWhat =
    entryPreviews.length + entryLists.length + konteringEntries.length + groups.length + changeFields.length > 0 ||
    facts.some(([key]) => !CONTEXT_FIELDS.has(key))
  const nothingStated = !statesWhat && <p className="text-sm text-muted-foreground">{t('preview_generic_none')}</p>
  if (nothingStated && facts.length === 0) return nothingStated
  return (
    <div className="space-y-3">
      {entryPreviews.map(([key, value]) => (
        <VoucherPreview key={key} data={value as Record<string, unknown>} showSeries={statesSeries(value as Record<string, unknown>)} />
      ))}
      {entryLists.map(([key, value]) => {
        const list = value as Record<string, unknown>[]
        const shown = detail ? list : list.slice(0, ENTRY_LIST_COMPACT)
        return (
          <div key={key} className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {t('preview_entries_heading', { count: list.length })}
            </p>
            {shown.map((entry, i) => (
              <div key={i} className={cn(i > 0 && !template && 'border-t-hairline pt-3')}>
                <VoucherPreview data={entry} showSeries={statesSeries(entry)} />
              </div>
            ))}
            {shown.length < list.length && (
              <p className="text-xs text-muted-foreground">
                {t('preview_entries_more', { count: list.length - shown.length })}
              </p>
            )}
          </div>
        )
      })}
      {konteringEntries.map(([key, value]) => (
        <PreviewKonteringTable key={key} lines={value as PostingLineLike[]} />
      ))}
      {facts.length + groups.length + changeFields.length > 0 && (
        <FactList compactClassName="grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          {facts.map(([key, value]) => factRow(key, value, data))}
          {groups.map(([key, obj, rows]) => (
            <Fragment key={key}>
              <FactGroupLabel>{t(`preview_field.${key}`)}</FactGroupLabel>
              {rows.map(([k, v]) => factRow(k, v, { ...data, ...obj }, true))}
            </Fragment>
          ))}
          {changeFields.length > 0 && (
            <>
              <FactGroupLabel>{t('preview_field.changes')}</FactGroupLabel>
              {changeFields.map(changeRow)}
            </>
          )}
        </FactList>
      )}
      <FactRows groups={[openedYearFact(data)]} />
      {nothingStated}
    </div>
  )
}

const lineTags = (row: PreviewInvoiceLine) => Object.entries(row.dimensions ?? {}).map(([dim, code]) => `${dim}: ${code}`).sort()

/** The lines a recurring invoice bills, with their amounts, article and tags. */
function ScheduleLines({ label, items, currency }: { label: string; items: PreviewInvoiceLine[]; currency: string }) {
  const t = useTranslations('pending')
  const priced = items.map((row) => ({
    ...row,
    line_total: computeLineNet(row.quantity, row.unit_price ?? 0),
    // A text row is saved without either.
    assigned:
      row.line_type === 'text' ? '' : [...(row.article_name ? [t('preview_line_article', { name: row.article_name })] : []), ...lineTags(row)].join(' · '),
  }))
  return (
    <div className="space-y-1">
      <div className="text-xs text-muted-foreground">{label}</div>
      <InvoiceLineRows items={priced} currency={currency} />
    </div>
  )
}

// A new recurring invoice: when it bills, and the lines each invoice carries.
function NewRecurringSchedulePreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const [head = [], totals = []] = proposalFacts('create_recurring_schedule', data) ?? []
  return (
    <div className="space-y-3 text-sm">
      <FactRows groups={[head]} />
      {isPreviewInvoiceLines(data.items) && data.items.length > 0 && (
        <ScheduleLines label={t('preview_schedule_lines')} items={data.items} currency={String(data.currency ?? 'SEK')} />
      )}
      <FactRows groups={[totals]} totalsFrom={0} />
    </div>
  )
}

// A recurring schedule's change reads as any update's, in the words of a new
// one and with what moves along: the next run, the new customer's name. The
// lines it replaces, and those for its next invoice only, are listed with
// their amounts, since an auto-sending schedule sends them with no further
// approval.
function RecurringSchedulePreview({ data, detail }: { data: Record<string, unknown>; detail: boolean }) {
  const t = useTranslations('pending')
  const [changes, current, proposed] = [data.changes, data.current, data.proposed].map((part) => (isPlainObject(part) ? part : {}))
  const before = String(current.currency ?? 'SEK')
  const after = String(proposed.currency ?? before)
  const { items, one_off_items: oneOff, ...fields } = changes
  for (const field of ['customer_name', 'next_run_date', 'invoice_design_name']) {
    if (field in current && field in proposed && proposed[field] !== current[field]) fields[field] = proposed[field]
  }
  const stated = (field: string, value: unknown) => (isPlainObject(value) ? value : factValueText(recurringScheduleValue(field, value), t))
  const words = Object.fromEntries(
    Object.keys(fields).map((field) => {
      const to = stated(field, field in proposed ? proposed[field] : fields[field])
      return [
        t.has(`preview_field.schedule_${field}`) ? `schedule_${field}` : field,
        field in current ? { from: stated(field, current[field]), to } : to,
      ]
    }),
  )
  const lines = isPreviewInvoiceLines(oneOff) ? oneOff : []
  const waiting = isPreviewInvoiceLines(oneOff) && isPreviewInvoiceLines(current.one_off_items) ? current.one_off_items : []
  // What the card shows of a line. A text row is its text: the rest is stored as zeroes.
  const shown = (row: PreviewInvoiceLine, currency: string) =>
    JSON.stringify(
      row.line_type === 'text'
        ? ['text', row.description]
        : [
            row.description,
            row.quantity,
            row.unit,
            row.unit_price,
            currency,
            row.vat_rate ?? null,
            Boolean(row.accrue_to_period),
            row.article_id ?? null,
            lineTags(row),
          ],
    )
  // A proposed line keeps one waiting line like it: of two alike, the second comes off.
  const unmatched = [...lines]
  const removed = waiting.filter((row) => {
    const kept = unmatched.findIndex((line) => shown(line, after) === shown(row, before))
    if (kept >= 0) unmatched.splice(kept, 1)
    return kept < 0
  })
  const blocks = [
    { label: t('update_invoice_current_rows'), items: isPreviewInvoiceLines(items) && isPreviewInvoiceLines(current.items) ? current.items : [], currency: before },
    { label: t('preview_new_lines'), items: isPreviewInvoiceLines(items) ? items : [], currency: after },
    { label: t('preview_one_off_lines', { date: String(proposed.next_run_date ?? current.next_run_date ?? '') }), items: lines, currency: after },
    { label: t('preview_one_off_lines_removed'), items: removed, currency: before },
  ].filter((block) => block.items.length > 0)
  const customer = 'customer_name' in fields ? null : proposed.customer_name ?? current.customer_name
  return (
    <div className="space-y-3 text-sm">
      {customer != null && (
        <FactList>
          <Fact label={t('preview_field.customer_name')}>{String(customer)}</Fact>
        </FactList>
      )}
      {(Object.keys(fields).length > 0 || blocks.length === 0) && <GenericPreview data={{ changes: words }} detail={detail} />}
      {blocks.map((block) => (
        <ScheduleLines key={block.label} {...block} />
      ))}
    </div>
  )
}

// update_account stages { account_number, current, changes }: the stored row
// and the fields the edit sets. One "before → after" row per changed field,
// instead of two JSON objects the approver has to diff by eye.
function UpdateAccountPreview({ data }: { data: Record<string, unknown> }) {
  const t = useTranslations('pending')
  const tAccounts = useTranslations('chart_of_accounts')
  const current = isPlainObject(data.current) ? data.current : {}
  const changes = isPlainObject(data.changes) ? data.changes : {}
  const label = (field: string) =>
    t.has(`preview_account_${field}`) ? t(`preview_account_${field}`) : field.replace(/_/g, ' ')
  const show = (field: string, value: unknown): string => {
    // null or '' clears the field (back to the BAS default where one exists).
    if (value == null || value === '') return '-'
    if (typeof value === 'boolean') return value ? t('preview_yes') : t('preview_no')
    if (field === 'default_vat_rate' && typeof value === 'number') {
      return `${Math.round(value * 10000) / 100} %`
    }
    if (field === 'default_vat_treatment' && tAccounts.has(`vat_treatment_${value}`)) {
      return tAccounts(`vat_treatment_${value}`)
    }
    return String(value)
  }
  return (
    <FactList>
      <Fact label={t('preview_account')}>
        <span className="font-mono tabular-nums">{String(data.account_number ?? '')}</span>
        {current.account_name ? ` ${String(current.account_name)}` : null}
      </Fact>
      {Object.entries(changes).map(([field, value]) => (
        <Fact key={field} label={label(field)}>
          <ValueChange before={show(field, current[field])} after={show(field, value)} />
        </Fact>
      ))}
    </FactList>
  )
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/**
 * The posted lines of the verifikat a link_document_to_voucher review points
 * at, fetched when the review opens. The staged preview carries the voucher's
 * label, date and text but not its kontering, and the kontering is what tells
 * whether the document belongs to it. The result is tagged with the id it
 * belongs to, so a slow answer for the previous review never renders under
 * the next one (the DocumentViewerPane idiom).
 */
function useVoucherLines(journalEntryId: string | null) {
  const [fetched, setFetched] = useState<{ id: string; lines: PostingLineLike[] | null } | null>(null)
  useEffect(() => {
    if (!journalEntryId) return
    let cancelled = false
    fetch(`/api/bookkeeping/journal-entries/${journalEntryId}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { data?: { lines?: unknown } } | null) => {
        if (cancelled) return
        const raw = body?.data?.lines
        const lines = Array.isArray(raw)
          ? (raw as Array<Record<string, unknown>>)
              .slice()
              .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0))
              .map((line) => ({
                account_number: String(line.account_number ?? ''),
                debit_amount: Number(line.debit_amount) || 0,
                credit_amount: Number(line.credit_amount) || 0,
                line_description: readString(line.line_description),
              }))
          : null
        setFetched({ id: journalEntryId, lines })
      })
      .catch(() => {
        if (!cancelled) setFetched({ id: journalEntryId, lines: null })
      })
    return () => {
      cancelled = true
    }
  }, [journalEntryId])
  const current = fetched?.id === journalEntryId ? fetched : null
  return { loading: journalEntryId != null && current == null, lines: current?.lines ?? null }
}

function LinkPreviewRows({ rows }: { rows: Array<{ label: string; value: ReactNode; tabular?: boolean }> }) {
  return (
    <FactList compactClassName="grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-3">
      {rows.map((row) => (
        <Fact key={row.label} label={row.label} numeric={row.tabular}>
          {row.value}
        </Fact>
      ))}
    </FactList>
  )
}

/**
 * link_document_to_voucher, the most staged operation type: a document is
 * attached to an already posted verifikat. It fell through to GenericPreview,
 * which printed the staging tool's field names ("voucher date", "document
 * currently linked to other") and raw values ("posted", "false") (crm#1003).
 *
 * `detail` is the Granskning drawer: there the review also shows the
 * verifikat's kontering and the document itself, so the approver can tell
 * what is being linked without leaving the view. The confirm dialog and the
 * chat card stay compact (no fetch, no embedded document).
 */
function LinkDocumentToVoucherPreview({
  data,
  params,
  detail,
  ownDocument,
}: {
  data: Record<string, unknown>
  params: Record<string, unknown>
  detail: boolean
  /** False where the surface shows the file itself, in its underlag slot. */
  ownDocument: boolean
}) {
  const t = useTranslations('pending')
  const tStatus = useTranslations('journal_status')
  const documentId = isUuid(params.document_id) ? params.document_id : null
  const journalEntryId = isUuid(params.journal_entry_id) ? params.journal_entry_id : null
  const fileName = readString(data.document_file_name)
  const mimeType = readString(data.document_mime_type)
  const voucherLabel = readString(data.voucher_label)
  const voucherDate = readString(data.voucher_date)
  const voucherText = readString(data.voucher_description)
  const voucherStatus = readString(data.voucher_status)
  const statusLabel =
    voucherStatus && tStatus.has(`status_${voucherStatus}`) ? tStatus(`status_${voucherStatus}`) : voucherStatus
  const { loading: linesLoading, lines } = useVoucherLines(detail ? journalEntryId : null)

  const voucherRows = [
    { label: t('preview_link_number'), value: voucherLabel ?? '-', tabular: true },
    { label: t('preview_link_date'), value: voucherDate ? formatDate(voucherDate) : '-', tabular: true },
    ...(voucherText ? [{ label: t('preview_link_description'), value: voucherText }] : []),
    ...(statusLabel ? [{ label: t('preview_link_status'), value: statusLabel }] : []),
  ]

  const voucherCard = (
    <PreviewBlock label={t('preview_link_voucher_heading')}>
      <LinkPreviewRows rows={voucherRows} />
      {detail && journalEntryId && (
        <div className="space-y-2 pt-1">
          {linesLoading ? (
            <LateReveal className="space-y-1.5">
              <Skeleton className="h-4 w-full rounded-sm" />
              <Skeleton className="h-4 w-full rounded-sm" />
            </LateReveal>
          ) : lines && lines.length > 0 ? (
            <StagedLinesTable lines={lines} showTotals />
          ) : (
            <p className="text-xs text-muted-foreground">{t('preview_link_lines_failed')}</p>
          )}
          <Link href={`/bookkeeping/${journalEntryId}`} className={QUIET_LINK_CLASS}>
            {t('preview_link_open_voucher')}
          </Link>
        </div>
      )}
    </PreviewBlock>
  )

  const showViewer = detail && ownDocument && documentId != null
  const documentCard = (
    <PreviewBlock label={t('preview_link_document_heading')}>
      {/* The viewer's own header names the file. */}
      {!showViewer && <LinkPreviewRows rows={[{ label: t('preview_link_file'), value: fileName ?? '-' }]} />}
      {data.document_already_linked === true && (
        <p className="text-xs text-muted-foreground">{t('preview_link_already_linked')}</p>
      )}
      {data.document_currently_linked_to_other === true && (
        <p className="text-xs text-attn">{t('preview_link_linked_elsewhere')}</p>
      )}
      {documentId &&
        (showViewer ? (
          <DocumentViewerPane
            documentId={documentId}
            mime={mimeType}
            fileName={fileName}
            className="h-[56vh]"
          />
        ) : ownDocument ? (
          <div className="pt-1">
            <DocumentViewButton documentId={documentId} />
          </div>
        ) : null)}
    </PreviewBlock>
  )

  if (detail) {
    return (
      <div className="space-y-3 text-sm">
        {voucherCard}
        {documentCard}
      </div>
    )
  }
  return (
    <div className="space-y-3 text-sm">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {voucherCard}
        {documentCard}
      </div>
      <div className="flex items-center justify-center text-xs text-muted-foreground">
        <ArrowDownIcon className="mr-1 h-3.5 w-3.5" aria-hidden />
        {t('preview_link_caption')}
      </div>
    </div>
  )
}

/** The warning as the approver reads it: the UI's own words where the UI owns them. */
export function useComplianceWarningText(): (warning: ComplianceWarning) => string {
  const t = useTranslations('pending')
  return (warning) => {
    if (warning.kind === 'missing_underlag') return t('warning_missing_underlag')
    if (warning.kind === 'salary_unpaid') return t('warning_salary_unpaid')
    return warning.text
  }
}

/**
 * `template`: the review of one proposal (ProposalReview). The preview then
 * sets its fields as the template's hairline rows and leaves the warning and
 * the underlag to the template, which has a fixed place for each.
 */
export function OperationPreview({
  op: proposal,
  detail = false,
  template = false,
}: {
  op: OperationPreviewInput
  detail?: boolean
  template?: boolean
}) {
  const chart = useContext(AccountNamesContext)
  const op = { ...proposal, preview_data: withoutAccountsInChart(proposal, chart) }
  const warningText = useComplianceWarningText()
  const warning = complianceWarningOf(op)
  const body = (() => {
    switch (op.operation_type) {
      case 'categorize_transaction':
        return <CategorizePreview data={op.preview_data} />
      // Typed fields only: review-model's customerFacts and transactionFacts.
      case 'create_customer':
      case 'create_transaction':
        return <FactRows groups={proposalFacts(op.operation_type, op.preview_data) ?? []} />
      case 'create_invoice':
        return isRegisterBookedInvoiceParams(op.preview_data)
          ? <RegisterBookedInvoicePreview data={op.preview_data} />
          : <InvoicePreview data={op.preview_data} />
      case 'create_self_billed_invoice':
        return <InvoicePreview data={op.preview_data} selfBilled />
      case 'create_supplier_invoice_from_inbox':
        return isRegisterBookedInvoiceParams(op.preview_data)
          ? <RegisterBookedSupplierInvoicePreview data={op.preview_data} />
          : template
            ? <SupplierInvoicePreview data={op.preview_data} />
            : (
                <div className="space-y-3">
                  <GenericPreview data={op.preview_data} />
                  <AccrualFacts data={op.preview_data} />
                </div>
              )
      case 'update_invoice':
        return <UpdateInvoicePreview data={op.preview_data} />
      case 'create_voucher':
      case 'post_draft_entry':
        return <VoucherPreview data={op.preview_data} />
      case 'bulk_book_transactions':
        return <BulkBookPreview data={op.preview_data} />
      case 'correct_entry':
        return <CorrectEntryPreview data={op.preview_data} />
      case 'correct_entry_metadata':
        return <GenericPreview data={metadataCorrectionAsChanges(op.preview_data)} detail={detail} />
      case 'replan_accrual_schedule':
        return <GenericPreview data={accrualReplanAsChanges(op.preview_data)} detail={detail} />
      case 'create_accrual_schedule':
        return <GenericPreview data={newAccrualFacts(op.preview_data)} detail={detail} />
      case 'create_employee':
        return <GenericPreview data={newEmployeeFacts(op.preview_data, op.params)} detail={detail} />
      case 'update_employee':
        return <GenericPreview data={changedEmployeeFacts(op.preview_data)} detail={detail} />
      case 'add_salary_run_employee':
        return <GenericPreview data={addedToRunFacts(op.preview_data)} detail={detail} />
      case 'register_absence':
      case 'decide_absence_request':
        return <AbsencePreview data={op.preview_data} detail={detail} />
      case 'create_salary_run':
      case 'approve_salary_run':
      case 'book_salary_run':
      case 'mark_salary_run_paid':
      case 'send_payslips':
        return <GenericPreview data={salaryRunFacts(op.preview_data, detail)} detail={detail} />
      case 'submit_agi':
        // A proposal staged before its figures were: the plain review.
        if (op.preview_data.total_gross === undefined) return <GenericPreview data={op.preview_data} detail={detail} />
      // falls through
      case 'generate_agi':
        // The title names the month it is declared for, the card the run it declares.
        return <GenericPreview data={salaryRunFacts({ ...op.preview_data, period: op.preview_data.earned_period }, detail)} detail={detail} />
      case 'submit_vat_declaration':
        // A proposal staged before its rows were: the plain review.
        return Array.isArray(op.preview_data.filing_rows) ? <VatFilingPreview data={op.preview_data} /> : <GenericPreview data={op.preview_data} detail={detail} />
      case 'create_recurring_schedule':
        return <NewRecurringSchedulePreview data={op.preview_data} />
      case 'update_recurring_schedule':
        return <RecurringSchedulePreview data={op.preview_data} detail={detail} />
      case 'update_account':
        return <UpdateAccountPreview data={op.preview_data} />
      case 'attach_document_to_transaction':
        // In the template the file and the bank row sit in the underlag
        // slot: the proposal states the pairing as typed fields.
        return template ? (
          <AttachDocumentFacts data={op.preview_data} />
        ) : (
          <AttachDocumentPreview data={op.preview_data} params={op.params ?? {}} detail={detail} />
        )
      case 'match_transaction_invoice':
        return template ? <MatchInvoiceFacts data={op.preview_data} /> : <MatchTransactionInvoicePreview data={op.preview_data} />
      case 'link_documents_to_vouchers':
        return <LinkDocumentsPreview data={op.preview_data} />
      case 'bulk_send_invoices':
        return <BulkSendInvoicesPreview data={op.preview_data} />
      case 'match_ready_supplier_payments':
        return <ReadySupplierPaymentsPreview data={op.preview_data} />
      case 'link_document_to_voucher':
        return (
          <LinkDocumentToVoucherPreview
            data={op.preview_data}
            params={op.params ?? {}}
            detail={detail}
            ownDocument={!template}
          />
        )
      case 'reconciliation_match':
        // An operation staged before the pairs were described (crm#1147)
        // carries ids only: it keeps the generic preview.
        return hasReconciliationMatchDetails(op.preview_data)
          ? <ReconciliationMatchPreview data={op.preview_data} detail={detail} />
          : <GenericPreview data={op.preview_data} detail={detail} />
      case 'set_inbox_purchase_category':
        return <PurchaseCategoryPreview data={op.preview_data} />
      case 'create_vat_registration':
      case 'update_vat_registration':
        return <VatRegistrationPreview data={op.preview_data} />
      case 'update_arsredovisning_narrative':
      case 'update_arsredovisning_compliance':
        return <AnnualReportChangePreview data={op.preview_data} detail={detail} />
      case 'set_worked_days':
      case 'delete_worked_days':
      case 'decide_worked_hours_report': {
        const days = stagedWorkedDays(op.preview_data)
        return days ? <WorkedDaysPreview data={op.preview_data} days={days} detail={detail} /> : <GenericPreview data={op.preview_data} detail={detail} />
      }
      case 'prepare_salary_payment_orders': {
        // Each payment as the run page's Betala via banken lists it: the
        // staged preview is that dialog's dry run.
        const salary = stagedSalaryPayees(op.preview_data)
        return salary ? <SalaryPayeeList payees={salary.payees} total={salary.total} /> : <GenericPreview data={op.preview_data} detail={detail} />
      }
      case 'prepare_payment_orders': {
        // Each supplier payment as Betala via banken lists it: the staged
        // preview is that dialog's dry run. A payment in to the skattekonto
        // states no lines and keeps the plain review.
        const supplier = stagedSupplierPayees(op.preview_data)
        return (
          <div className="space-y-3">
            {supplier ? <SupplierPayeeList payees={supplier.payees} total={supplier.total} /> : <GenericPreview data={op.preview_data} detail={detail} />}
            <LooksPaidLines payments={stagedLooksPaid(op.preview_data.lines)} />
          </div>
        )
      }
      case 'create_supplier_payment_batch':
        // The plain review, and under it what looks paid already, as Skapa
        // betalfil says it: the items are a list, which the plain review leaves out.
        return (
          <div className="space-y-3">
            <GenericPreview data={op.preview_data} detail={detail} />
            <LooksPaidLines payments={stagedLooksPaid(op.preview_data.items)} />
          </div>
        )
      case 'approve_payment_orders': {
        // An agent's approval of drafts: each payment as the dry run of
        // gnubok_approve_payment_orders states it, payee, account and amount.
        const orders = stagedOrderPayees(op.preview_data)
        return orders ? <SupplierPayeeList payees={orders.payees} total={orders.total} /> : <GenericPreview data={op.preview_data} detail={detail} />
      }
      case 'approve_payment_orders_new_payee': {
        // A person's approval of drafts to an account nobody confirmed: each
        // payment with the account they confirm (in full on Att göra, read by
        // GET /api/pending-operations), why a person approves it, the day and
        // the account paid from.
        const staged = stagedPersonApproval(op.preview_data)
        return staged ? <PersonApprovalPayeeList payments={staged.payments} total={staged.total} /> : <GenericPreview data={op.preview_data} detail={detail} />
      }
      default:
        return <GenericPreview data={op.preview_data} detail={detail} />
    }
  })()
  if (template) return <PreviewDensityContext.Provider value="template">{body}</PreviewDensityContext.Provider>
  // One line above every preview type, from the same reading the Granskning
  // row uses. The VAT explanation stays inside the invoice previews, next to
  // the lines it is about.
  // The underlag closes every preview that does not render its own, in the
  // same place whatever the operation type.
  const docRef = proposalDocumentRef(op)
  const line = warning && warning.kind !== 'vat' ? warning : null
  if (!line && !docRef) return body
  return (
    <div className="space-y-3">
      {line && <AttnLine className="break-words">{warningText(line)}</AttnLine>}
      {body}
      {docRef && <ProposalDocument docRef={docRef} detail={detail} />}
    </div>
  )
}
