'use client'

import { useTranslations } from 'next-intl'
import { outcomeToast, type OutcomeToast } from '@/components/common/outcome-toast'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { BULK_SEND_FAILURES_NAMED, bulkSendFailureLines } from '@/lib/invoices/bulk-send'
import { unfinishedWarningsOf } from '@/lib/pending-operations/unfinished-warnings'
import { unconfirmedPayslipsOf } from '@/lib/salary/payslips/delivery-status'
import { formatCurrency } from '@/lib/utils'
import type { PendingOperation } from '@/types'
import { SigningStep } from './SigningStep'

/**
 * What every surface that approves proposals does with the commit route's
 * answer beyond its own list: Att godkänna (/pending) and the decision inbox
 * (Inkorg) approve through the same route, so they say the same things.
 */

/**
 * Reads the chart again after approvals that may have added accounts to it,
 * so a proposal still waiting no longer says it adds one that is there.
 */
export function refreshChartAfter(approved: readonly PendingOperation[]): void {
  if (approved.some((op) => Array.isArray(op.preview_data?.will_activate_accounts))) void invalidateReferenceData('ref:accounts')
}

/**
 * Every answer of the commit route, before anything else: the chart read again
 * for the accounts the approval activated, and the tab guard told when a
 * company switch in another tab stopped a batch (bulk_send_invoices), part-way
 * or before anything went out.
 */
export function afterCommitAnswer(op: PendingOperation, json: { data?: { stopped?: unknown } | null; error?: { code?: unknown } | null } | null): void {
  refreshChartAfter([op])
  noteActiveCompanyChanged(json?.data?.stopped ?? json?.error?.code)
}

type PendingT = (key: string, values?: Record<string, string | number>) => string

/**
 * A batch send answers per draft (commitBulkSendInvoices): the proposal
 * leaving the list says the batch ran, so the drafts that did not go out are
 * said in a toast, or nobody would know. So are approved payslips the mail
 * provider gave no clear answer to: they may have arrived. Null when every
 * draft went out, or for any other operation.
 */
function bulkSendPartialToast(
  op: PendingOperation,
  data: { summary?: { sent?: unknown; failed?: unknown; unconfirmed?: unknown }; results?: unknown; unconfirmed?: unknown } | null | undefined,
  t: PendingT,
): { title: string; description: string; variant: 'destructive' } | null {
  const unclearPayslips = unconfirmedPayslipsOf(op.operation_type, data)
  if (unclearPayslips > 0) {
    return {
      title: t('payslips_unclear_title'),
      description: t('payslips_unclear_description', { count: unclearPayslips }),
      variant: 'destructive',
    }
  }
  const summary = op.operation_type === 'bulk_send_invoices' ? data?.summary : undefined
  if (typeof summary?.failed !== 'number' || summary.failed <= 0) return null
  // Mails that may have arrived are no failures: their own lines say to check.
  const notSent = summary.failed - (typeof summary.unconfirmed === 'number' ? summary.unconfirmed : 0)
  return {
    title: t(notSent > 0 ? 'bulk_send_partial_title' : 'bulk_send_unclear_title'),
    description: [
      notSent > 0
        ? t('bulk_send_partial_description', { sent: typeof summary.sent === 'number' ? summary.sent : 0, failed: notSent })
        : '',
      ...bulkSendFailureLines(op.preview_data, data?.results, {
        amount: (total, currency) => formatCurrency(total, currency),
        reason: (error) => getErrorMessage(error, { context: 'invoice' }),
      }),
      summary.failed > BULK_SEND_FAILURES_NAMED ? t('bulk_send_failed_more', { count: summary.failed - BULK_SEND_FAILURES_NAMED }) : '',
    ]
      .filter(Boolean)
      .join(' '),
    variant: 'destructive',
  }
}

/**
 * What an approval that went through still has to say: the drafts or payslips
 * of a batch that did not go out, or a step the write could not finish (a
 * duplicate check that could not be made). Null for nearly every approval:
 * the row leaving the list is the confirmation.
 */
export function approvedToast(
  op: PendingOperation,
  data: Parameters<typeof bulkSendPartialToast>[1],
  t: PendingT,
  locale: 'sv' | 'en',
): OutcomeToast | null {
  const partial = bulkSendPartialToast(op, data, t)
  if (partial) return partial
  const warnings = unfinishedWarningsOf(data)
  return warnings.length > 0 ? outcomeToast({ title: t('bulk_done_title') }, warnings, locale) : null
}

/** A filing approved that is filed only once someone signs it with BankID: what to sign, and where. */
export interface SigningPrompt {
  title: string
  url: string
}

/**
 * After approving a Skatteverket filing: the declaration is locked there and
 * filed only once someone signs with BankID (crm#1478). The dialog says so
 * with the signing step.
 */
export function SigningPromptDialog({ prompt, onClose }: { prompt: SigningPrompt | null; onClose: () => void }) {
  const tSigning = useTranslations('skv_signing')
  const tCommon = useTranslations('common')
  return (
    <Dialog
      open={prompt != null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{tSigning('sign_action')}</DialogTitle>
          <DialogDescription data-ph-mask="">{prompt?.title}</DialogDescription>
        </DialogHeader>
        {prompt && <SigningStep url={prompt.url} />}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {tCommon('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
