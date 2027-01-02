'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { STANDALONE_LINK_CLASS as LINK_CLASS } from '@/components/standalone/StandalonePage'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { AttestBatchDecisionResult, AttestBatchInvoiceView, AttestEarlierRejection } from '@/lib/supplier-invoices/attest-batch-route'
import { NO_REJECTION, rejectionComment, type AttestRejection } from '@/lib/supplier-invoices/attest-reject-reason'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { RejectFields } from './attest/RejectFields'
import { useAccountWhy } from './attest/use-account-why'

type Texts = ReturnType<typeof useTranslations<'attest_view'>>

export function supplierOf(invoice: AttestBatchInvoiceView, tView: Texts): string {
  return invoice.supplier_name ?? tView('supplier')
}

function labelOf(invoice: AttestBatchInvoiceView, tView: Texts): string {
  return invoice.supplier_invoice_number ? tView('invoice', { number: invoice.supplier_invoice_number }) : tView('arrival', { number: invoice.arrival_number })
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
 * later or rejected with a reason, and one button sends them all to `url`,
 * which records them invoice by invoice and answers with the list as it is
 * after. One that seems paid already, and one sent for attest again after a
 * rejection the list tells of, is ticked by the person, never for them.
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
  const tView = useTranslations('attest_view')
  const locale = useLocale() as ErrorLocale
  const [page, setPage] = useState(initial)
  const [approve, setApprove] = useState<Set<string>>(
    () => new Set(initial.invoices.filter((i) => i.state === 'open' && i.may_approve && !i.facts?.looks_paid && !i.rejection).map((i) => i.id)),
  )
  // Invoice id to why it is rejected.
  const [reject, setReject] = useState<Map<string, AttestRejection>>(new Map())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failures, setFailures] = useState<Map<string, string>>(new Map())
  // Answers that were not recorded for an invoice the list no longer holds.
  const [missed, setMissed] = useState<Array<{ id: string; supplier: string; message: string }>>([])
  const [answered, setAnswered] = useState<{ approved: number; rejected: number } | null>(null)

  const open = page.invoices.filter((i) => i.state === 'open')
  const approveIds = open.filter((i) => i.may_approve && approve.has(i.id) && !reject.has(i.id)).map((i) => i.id)
  const rejectIds = open.filter((i) => i.may_reject && reject.has(i.id)).map((i) => i.id)
  const commentOf = (rejection: AttestRejection | undefined) => (rejection ? rejectionComment(rejection, (reason) => tView(`reject_${reason}`)) : null)

  function toggleApprove(id: string, on: boolean) {
    setApprove((current) => {
      const next = new Set(current)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  function setRejection(id: string, rejection: AttestRejection | null) {
    setReject((current) => {
      const next = new Map(current)
      if (rejection === null) next.delete(id)
      else next.set(id, rejection)
      return next
    })
  }

  async function submit() {
    setBusy(true)
    setError(null)
    try {
      const shown = new Map(page.invoices.map((i) => [i.id, i]))
      const answers: AttestAnswer[] = [
        ...approveIds.map((id) => ({ invoice_id: id, decision: 'approve' as const })),
        ...rejectIds.map((id) => ({ invoice_id: id, decision: 'reject' as const, comment: commentOf(reject.get(id)) })),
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
        [...failed].filter(([id]) => !listed.has(id) && shown.has(id)).map(([id, message]) => ({ id, supplier: supplierOf(shown.get(id)!, tView), message })),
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
      ? approveIds.length === 1
        ? tView('approve')
        : tView('approve_count', { count: approveIds.length })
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
    /** Something is answered, and every no has its reason. */
    canSubmit: approveIds.length + rejectIds.length > 0 && rejectIds.every((id) => commentOf(reject.get(id)) !== null),
    toggleApprove,
    setRejection,
    submit,
  }
}

export type AttestAnswers<P extends { invoices: AttestBatchInvoiceView[] }> = ReturnType<typeof useAttestAnswers<P>>

/** The rows of useAttestAnswers: a tick for approval, the invoice and the account it lands on, its document a click away, and Avvisa with a reason. */
export function AttestInvoiceList<P extends { invoices: AttestBatchInvoiceView[] }>({
  answers,
  documentHref,
  registrantSaid = false,
  className,
}: {
  answers: AttestAnswers<P>
  documentHref: (invoiceId: string) => string
  /** The page has said who registered them all: the rows leave it out. */
  registrantSaid?: boolean
  className?: string
}) {
  const t = useTranslations('attest_batch_page')
  const tView = useTranslations('attest_view')
  const accountWhy = useAccountWhy()
  const { approve, reject, failures, busy, toggleApprove, setRejection } = answers

  function stateLine(invoice: AttestBatchInvoiceView): string | null {
    switch (invoice.state) {
      case 'approved':
        return tView('done_waiting', { count: 1 })
      case 'attested':
        return tView('done_attested')
      case 'rejected':
        return tView('done_rejected')
      case 'closed':
        return invoice.reason === 'registrant'
          ? t('state_registrant')
          : invoice.reason === 'limit' || invoice.reason === 'key_limit'
            ? tView('over_limit')
            : invoice.reason === 'other_step'
              ? t('state_other_step')
              : t('state_closed')
      default:
        return !invoice.may_approve && invoice.may_reject ? tView('over_limit') : null
    }
  }

  function rejectionLine(rejection: AttestEarlierRejection): string {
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
        const [account] = invoice.facts?.accounts ?? []
        const why = accountWhy(invoice.facts?.reason ?? null)
        const paid = invoice.facts?.looks_paid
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
                  aria-label={t('approve_label', { supplier: supplierOf(invoice, tView) })}
                />
              ) : (
                <span className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-baseline justify-between gap-4">
                  {invoice.state === 'open' && invoice.may_approve ? (
                    <label htmlFor={checkboxId} className="truncate text-[13px] font-medium">
                      {supplierOf(invoice, tView)}
                    </label>
                  ) : (
                    <span className="truncate text-[13px] font-medium">{supplierOf(invoice, tView)}</span>
                  )}
                  <span className="text-[13px] font-medium tabular-nums">{formatCurrency(invoice.total, invoice.currency)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{labelOf(invoice, tView)}</span>
                  <span aria-hidden="true">·</span>
                  <span className="tabular-nums">{t('due', { date: formatDate(invoice.due_date) })}</span>
                  {invoice.overdue && invoice.state !== 'attested' && <Badge variant="destructive">{tView('overdue')}</Badge>}
                  {invoice.registered_by && !registrantSaid && (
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
                      <span>{tView('acts_for', { name: invoice.acts_for_name })}</span>
                    </>
                  )}
                </div>
                {invoice.facts && (
                  <p className="text-xs text-foreground">
                    {account ? [account.account, account.name].filter(Boolean).join(' ') : tView('account_none')}
                    {why && <span className={invoice.facts.reason?.kind === 'differs' ? 'text-attn' : 'text-muted-foreground'}> · {why}</span>}
                  </p>
                )}
                {paid && (
                  <p className="text-xs text-attn">
                    {paid.kind === 'verifikat' ? tView('paid_by_voucher', { voucher: paid.voucher }) : tView('paid_by_bank', { date: formatDate(paid.date) })}
                  </p>
                )}
                {line && <p className="text-xs text-muted-foreground">{line}</p>}
                {invoice.state === 'open' && invoice.rejection && (
                  <p className="text-xs text-muted-foreground">{rejectionLine(invoice.rejection)}</p>
                )}
                {failure && <AttnLine>{failure}</AttnLine>}
                <div className="flex flex-wrap items-center gap-4 pt-1">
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
                    <Button type="button" variant="link" onClick={() => setRejection(invoice.id, NO_REJECTION)}>
                      {tView('reject')}
                    </Button>
                  )}
                  {rejecting && (
                    <Button type="button" variant="link" onClick={() => setRejection(invoice.id, null)}>
                      {t('undo_reject')}
                    </Button>
                  )}
                </div>
                {rejecting && (
                  <RejectFields
                    value={reject.get(invoice.id) ?? NO_REJECTION}
                    onChange={(rejection) => setRejection(invoice.id, rejection)}
                    disabled={busy}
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
