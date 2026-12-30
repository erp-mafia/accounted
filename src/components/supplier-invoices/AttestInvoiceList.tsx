'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { STANDALONE_LINK_CLASS as LINK_CLASS } from '@/components/standalone/StandalonePage'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Textarea } from '@/components/ui/textarea'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { AttestBatchDecisionResult, AttestBatchInvoiceView, AttestStandingRejection } from '@/lib/supplier-invoices/attest-batch-route'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

type Texts = ReturnType<typeof useTranslations<'attest_batch_page'>>

export function supplierOf(invoice: AttestBatchInvoiceView, t: Texts): string {
  return invoice.supplier_name ?? t('supplier_fallback')
}

function labelOf(invoice: AttestBatchInvoiceView, t: Texts): string {
  return invoice.supplier_invoice_number ? t('invoice_number', { number: invoice.supplier_invoice_number }) : t('arrival_number', { number: invoice.arrival_number })
}

/** One answer as every door takes it; a door that wants more adds it (`decisionFields`). */
interface AttestAnswer {
  invoice_id: string
  decision: 'approve' | 'reject'
  comment?: string | null
}

/**
 * The answers to a list of supplier invoices to attest, for the page the
 * batched attest mail opens (AttestBatchPage) and the attest page of the app
 * (AttestQueue): every invoice ticked for approval, each can be left for
 * later or rejected with a comment, and one button sends them all to `url`,
 * which records them invoice by invoice and answers with the list as it is
 * after. An invoice someone rejected waits for a new round and is not ticked.
 */
export function useAttestAnswers<P extends { invoices: AttestBatchInvoiceView[] }>({
  initial,
  url,
  decisionFields,
}: {
  initial: P
  url: string
  decisionFields?: (invoice: AttestBatchInvoiceView) => Record<string, unknown>
}) {
  const t = useTranslations('attest_batch_page')
  const locale = useLocale() as ErrorLocale
  const [page, setPage] = useState(initial)
  const [approve, setApprove] = useState<Set<string>>(
    () => new Set(initial.invoices.filter((i) => i.state === 'open' && i.may_approve && !i.rejection).map((i) => i.id)),
  )
  // Invoice id to the comment of a rejection.
  const [reject, setReject] = useState<Map<string, string>>(new Map())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<Map<string, string>>(new Map())
  // Answers that were not recorded for an invoice the list no longer holds.
  const [missed, setMissed] = useState<Array<{ id: string; supplier: string; message: string }>>([])
  const [answered, setAnswered] = useState<{ approved: number; rejected: number } | null>(null)

  const open = page.invoices.filter((i) => i.state === 'open')
  const approveIds = open.filter((i) => i.may_approve && approve.has(i.id) && !reject.has(i.id)).map((i) => i.id)
  const rejectIds = open.filter((i) => i.may_reject && reject.has(i.id)).map((i) => i.id)
  const allApprovable = open.filter((i) => i.may_approve)
  const approvesAll = rejectIds.length === 0 && approveIds.length === allApprovable.length && allApprovable.length === open.length

  function toggleApprove(id: string, on: boolean) {
    setApprove((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function setRejection(id: string, comment: string | null) {
    setReject((current) => {
      const next = new Map(current)
      if (comment === null) next.delete(id)
      else next.set(id, comment)
      return next
    })
  }

  async function submit() {
    if (approveIds.length + rejectIds.length === 0) {
      setError(t('nothing_selected'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const shown = new Map(page.invoices.map((i) => [i.id, i]))
      const answers: AttestAnswer[] = [
        ...approveIds.map((id) => ({ invoice_id: id, decision: 'approve' as const })),
        ...rejectIds.map((id) => ({ invoice_id: id, decision: 'reject' as const, comment: reject.get(id)?.trim() || null })),
      ]
      const decisions = decisionFields ? answers.map((answer) => ({ ...answer, ...decisionFields(shown.get(answer.invoice_id)!) })) : answers
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisions }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.data) {
        setError(getErrorMessage(body, { statusCode: res.status, locale, context: 'supplier_invoice' }))
        return
      }
      const results = (body.data.results ?? []) as AttestBatchDecisionResult[]
      const next = body.data.page as P
      const listed = new Set(next.invoices.map((i) => i.id))
      const failed = new Map<string, string>()
      for (const result of results) {
        if (!result.ok) failed.set(result.invoice_id, getErrorMessage({ error: { code: result.code } }, { locale, context: 'supplier_invoice' }))
      }
      setFailures(failed)
      setMissed(
        [...failed].filter(([id]) => !listed.has(id) && shown.has(id)).map(([id, message]) => ({ id, supplier: supplierOf(shown.get(id)!, t), message })),
      )
      setAnswered({
        approved: results.filter((r) => r.ok && r.decision === 'approved').length,
        rejected: results.filter((r) => r.ok && r.decision === 'rejected').length,
      })
      setPage(next)
      // What is still open was left on purpose (or failed): nothing is ticked for it again by itself.
      setApprove(new Set())
      setReject(new Map())
    } catch (err) {
      setError(getErrorMessage(err, { locale, context: 'supplier_invoice' }))
    } finally {
      setBusy(false)
    }
  }

  const submitLabel =
    rejectIds.length === 0
      ? approvesAll
        ? t('submit_approve_all', { count: approveIds.length })
        : t('submit_approve_some', { count: approveIds.length })
      : approveIds.length === 0
        ? t('submit_reject', { count: rejectIds.length })
        : t('submit_mixed', { approve: approveIds.length, reject: rejectIds.length })

  return {
    /** The list as it stands, `initial` until something is answered. */
    page,
    open,
    approve,
    reject,
    failures,
    missed,
    answered,
    error,
    busy,
    submitLabel,
    canSubmit: approveIds.length + rejectIds.length > 0,
    toggleApprove,
    setRejection,
    submit,
  }
}

export type AttestAnswers<P extends { invoices: AttestBatchInvoiceView[] }> = ReturnType<typeof useAttestAnswers<P>>

/** The rows of useAttestAnswers: a tick for approval, the invoice, its document a click away, and Neka with a comment. */
export function AttestInvoiceList<P extends { invoices: AttestBatchInvoiceView[] }>({
  answers,
  documentHref,
  className,
}: {
  answers: AttestAnswers<P>
  documentHref: (invoiceId: string) => string
  className?: string
}) {
  const t = useTranslations('attest_batch_page')
  const { approve, reject, failures, toggleApprove, setRejection } = answers

  function stateLine(invoice: AttestBatchInvoiceView): string | null {
    switch (invoice.state) {
      case 'approved':
        return t('state_approved')
      case 'attested':
        return t('state_attested')
      case 'rejected':
        return t('state_rejected')
      case 'closed':
        return invoice.reason === 'registrant'
          ? t('state_registrant')
          : invoice.reason === 'limit' || invoice.reason === 'key_limit'
            ? t('state_limit')
            : invoice.reason === 'other_step'
              ? t('state_other_step')
              : t('state_closed')
      default:
        return !invoice.may_approve && invoice.may_reject ? t('limit_reject_only') : null
    }
  }

  function rejectionLine(rejection: AttestStandingRejection): string {
    const date = formatDate(rejection.at)
    const who = rejection.own ? t('rejected_by_you', { date }) : rejection.by ? t('rejected_by', { name: rejection.by, date }) : t('rejected_on', { date })
    return rejection.comment ? t('rejected_comment', { who, comment: rejection.comment }) : who
  }

  return (
    <ul className={cn('border-t-hairline', className)} data-ph-mask="">
      {answers.page.invoices.map((invoice) => {
        const rejecting = reject.has(invoice.id)
        const line = stateLine(invoice)
        const failure = failures.get(invoice.id)
        const checkboxId = `attest-${invoice.id}`
        return (
          <li key={invoice.id} className="space-y-3 border-b-hairline py-3">
            <div className="flex items-start gap-3">
              {invoice.state === 'open' && invoice.may_approve ? (
                <Checkbox
                  id={checkboxId}
                  className="mt-1"
                  checked={approve.has(invoice.id) && !rejecting}
                  disabled={rejecting}
                  onCheckedChange={(checked) => toggleApprove(invoice.id, checked === true)}
                  aria-label={t('approve_label', { supplier: supplierOf(invoice, t) })}
                />
              ) : (
                <span className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-baseline justify-between gap-4">
                  {invoice.state === 'open' && invoice.may_approve ? (
                    <label htmlFor={checkboxId} className="truncate text-[13px] font-medium">
                      {supplierOf(invoice, t)}
                    </label>
                  ) : (
                    <span className="truncate text-[13px] font-medium">{supplierOf(invoice, t)}</span>
                  )}
                  <span className="text-[13px] font-medium tabular-nums">{formatCurrency(invoice.total, invoice.currency)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{labelOf(invoice, t)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{t('due', { date: formatDate(invoice.due_date) })}</span>
                  {invoice.overdue && invoice.state !== 'attested' && <Badge variant="warning">{t('overdue')}</Badge>}
                  {invoice.registered_by && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{t('registered_by', { name: invoice.registered_by })}</span>
                    </>
                  )}
                  {invoice.stage && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{t(invoice.stage === 'pre' ? 'stage_pre' : 'stage_final')}</span>
                    </>
                  )}
                  {invoice.acts_for_name && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{t('acts_for', { name: invoice.acts_for_name })}</span>
                    </>
                  )}
                </div>
                {line && <p className="text-xs text-muted-foreground">{line}</p>}
                {invoice.state === 'open' && invoice.rejection && (
                  <p className="text-xs text-muted-foreground">{rejectionLine(invoice.rejection)}</p>
                )}
                {failure && <AttnLine>{t('result_failed', { message: failure })}</AttnLine>}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {invoice.has_document && (
                    <a
                      href={documentHref(invoice.id)}
                      target="_blank"
                      rel="noreferrer"
                      className={cn(LINK_CLASS, 'text-xs')}
                    >
                      {t('open_document')}
                    </a>
                  )}
                  {invoice.state === 'open' && invoice.may_reject && !rejecting && (
                    <Button type="button" variant="outline" onClick={() => setRejection(invoice.id, '')}>
                      {t('reject')}
                    </Button>
                  )}
                  {rejecting && (
                    <Button type="button" variant="outline" onClick={() => setRejection(invoice.id, null)}>
                      {t('undo_reject')}
                    </Button>
                  )}
                </div>
                {rejecting && (
                  <Textarea
                    value={reject.get(invoice.id) ?? ''}
                    onChange={(e) => setRejection(invoice.id, e.target.value)}
                    maxLength={1000}
                    placeholder={t('comment_placeholder')}
                    aria-label={t('comment_label', { supplier: supplierOf(invoice, t) })}
                  />
                )}
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
