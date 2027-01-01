'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { useDialogFailure } from '@/components/ui/dialog'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { DestructiveConfirmDialog } from '@/components/ui/destructive-confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatCurrency, formatDate } from '@/lib/utils'

interface SelfBillingDraftRow {
  id: string
  supplier_name: string | null
  invoice_date: string
  currency: string
  total: number
  issuing: boolean
}

/**
 * Självfakturor att utfärda (#4105): self-billing invoices a billing system
 * prepared as drafts, without a number. A person opens each preview (stamped
 * UTKAST), then issues it, which draws the number from the self-billing
 * series and registers it like any självfaktura, or deletes it, which leaves
 * no gap. Renders nothing when the company has no drafts.
 */
export function SelfBillingDraftsSection({ onIssued }: { onIssued: () => void }) {
  const t = useTranslations('supplier_invoices')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const [drafts, setDrafts] = useState<SelfBillingDraftRow[]>([])
  const [busyId, setBusyId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<SelfBillingDraftRow | null>(null)
  // A failed issue says so under its draft (RowFailure); a failed delete in its confirm.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [deleteFailure, setDeleteFailure] = useDialogFailure(deleting !== null)

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/supplier-invoices/self-billing-drafts')
      if (!res.ok) return
      const body = (await res.json()) as { data?: SelfBillingDraftRow[] }
      setDrafts(body.data ?? [])
    } catch {
      // A failed read shows no section: the drafts are still there on the next visit,
      // and nothing on the page depends on them.
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function issue(draft: SelfBillingDraftRow) {
    clearRowFailure()
    setBusyId(draft.id)
    try {
      const res = await fetch(`/api/supplier-invoices/self-billing-drafts/${draft.id}/issue`, { method: 'POST' })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        failRow(draft.id, `${t('self_billing_draft_issue_failed_title')}: ${getErrorMessage(body, { context: 'supplier_invoice', locale })}`)
        return
      }
      const answer = body as { data?: { supplier_invoice_number?: string | null }; warnings?: AnswerWarning[] } | null
      const number = answer?.data?.supplier_invoice_number ?? ''
      toast(outcomeToast(
        { title: t('self_billing_draft_issued_title', { number }), description: t('self_billing_draft_issued_description') },
        answer?.warnings,
        locale,
      ))
      onIssued()
    } catch (error) {
      failRow(draft.id, `${t('self_billing_draft_issue_failed_title')}: ${getErrorMessage(error, { context: 'supplier_invoice', locale })}`)
    } finally {
      setBusyId(null)
      void load()
    }
  }

  /** Deletes the draft; answers why it failed (the confirm says it), null when it went through. */
  async function remove(draft: SelfBillingDraftRow): Promise<string | null> {
    setBusyId(draft.id)
    try {
      const res = await fetch(`/api/supplier-invoices/self-billing-drafts/${draft.id}`, { method: 'DELETE' })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        return `${t('self_billing_draft_delete_failed_title')}: ${getErrorMessage(body, { context: 'supplier_invoice', locale })}`
      }
      toast({ title: t('self_billing_draft_deleted_title') })
      return null
    } finally {
      setBusyId(null)
      void load()
    }
  }

  if (drafts.length === 0) return null

  return (
    <section aria-labelledby="self-billing-drafts-heading" className="space-y-2">
      <div>
        <h2 id="self-billing-drafts-heading" className="text-sm font-medium">
          {t('self_billing_drafts_heading', { count: drafts.length })}
        </h2>
        <p className="text-[13px] text-muted-foreground">{t('self_billing_drafts_help')}</p>
      </div>
      <ul className="divide-y-hairline rounded-lg border border-border">
        {drafts.map((draft) => {
          const busy = busyId === draft.id || draft.issuing
          return (
            <li key={draft.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-medium" data-ph-mask="">
                  {draft.supplier_name ?? t('self_billing_draft_unknown_supplier')}
                </p>
                <p className="text-[13px] tabular-nums text-muted-foreground">
                  {formatDate(draft.invoice_date)} · {formatCurrency(draft.total, draft.currency)}
                  {draft.issuing ? ` · ${t('self_billing_draft_issuing')}` : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="outline" asChild>
                  <a
                    href={`/api/supplier-invoices/self-billing-drafts/${draft.id}/pdf?disposition=inline`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t('self_billing_draft_preview')}
                  </a>
                </Button>
                <Button onClick={() => void issue(draft)} disabled={busy || !canWrite}>
                  {busyId === draft.id ? t('self_billing_draft_issuing') : t('self_billing_draft_issue')}
                </Button>
                <Button variant="ghost" onClick={() => setDeleting(draft)} disabled={busy || !canWrite}>
                  {t('self_billing_draft_delete')}
                </Button>
              </div>
              <RowFailure className="basis-full">{failureFor(draft.id)}</RowFailure>
            </li>
          )
        })}
      </ul>
      <DestructiveConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
        title={t('self_billing_draft_delete_confirm_title')}
        description={t('self_billing_draft_delete_confirm_description')}
        confirmLabel={t('self_billing_draft_delete')}
        cancelLabel={t('self_billing_draft_delete_cancel')}
        onConfirm={async () => {
          if (!deleting) return
          const failed = await remove(deleting)
          if (!failed) return
          setDeleteFailure(failed)
          return false
        }}
        failure={deleteFailure}
      />
    </section>
  )
}
