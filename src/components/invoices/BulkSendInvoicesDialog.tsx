'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { NoMailInvoicesNotice } from '@/components/invoices/NoMailInvoicesNotice'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { LoadError } from '@/components/ui/empty-state'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { ACTIVE_COMPANY_CHANGED } from '@/lib/company/active-company-changed'
import { DIGITAL_MAILBOX_PROVIDER_NAMES } from '@/lib/digital-mailboxes/sending-status'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  BULK_SEND_PLAN_MAX_IDS,
  bulkSendErrorCode,
  bulkSendOutcome,
  bulkSendRequest,
  orderBulkSendSteps,
  resendableCount,
  withResends,
  type BulkSendStep,
  type BulkSendWay,
} from '@/lib/invoices/bulk-send-steps'
import { chunk, cn, formatCurrency, formatDate } from '@/lib/utils'

/**
 * "Bokför och skicka (N)" and "Skicka (N)" from the invoice list: one dialog
 * listing each ticked invoice with the way it goes, the way the invoice
 * editor would send it (the customer card's Skickas som, then the company's
 * send order, then e-post), or why it is left out. A draft is issued on the
 * way; an unpaid invoice that was only marked sent goes as it stands (by
 * email as a copy). One Accounted already delivered is left out, and one
 * already emailed gets a copy again only when the person ticks it. Sending
 * runs each invoice's own send route one at a time and reports each invoice
 * in its row. The plan comes from GET /api/invoices/send-plan
 * (lib/invoices/bulk-send-plan.ts). An invoice whose email goes to a domain
 * that takes no mail is named before the person sends, and still sent.
 *
 * Mount it while it is open: it reads the plan when it mounts.
 */

export interface BulkSendInvoice {
  id: string
  invoiceNumber: string | null
  customerName: string | null
  invoiceDate: string
  /** The amount the list row shows: getDisplayTotal's, öresavrundning applied. */
  shownAmount: number
  currency: string | null
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoices: BulkSendInvoice[]
  /** The company books an invoice when it is issued: the drafts get their verifikat as they go out. */
  booksAtIssue: boolean
  /** A switch of the active company in another tab stopped the batch: ask the tab guard to check. */
  onCompanyChanged: (code: string) => void
  /** After the run, with the ids that went out or may have: they leave the selection and the list is read again. */
  onDone: (sentIds: string[]) => void
}

type RowOutcome =
  | { state: 'sending' }
  | { state: 'sent'; followUpFailed: boolean }
  | { state: 'unclear'; message: string }
  | { state: 'failed'; message: string }
  | { state: 'stopped' }

type Plan = { state: 'loading' } | { state: 'failed'; message: string | null } | ({ state: 'ready' } & ReadPlan)

interface ReadPlan {
  steps: BulkSendStep[]
  /** The domains each invoice's email would go to, by invoice id. */
  mailDomains: Record<string, string[]>
}

/**
 * The plan, a slice of ids at a time. Each slice is told how many e-fakturor
 * the slices before it planned, so the month's sends left are counted down
 * across the whole batch.
 */
async function readPlan(ids: readonly string[]): Promise<({ ok: true } & ReadPlan) | { ok: false; body: unknown; status: number }> {
  const steps: BulkSendStep[] = []
  const mailDomains: ReadPlan['mailDomains'] = {}
  for (const slice of chunk([...ids], BULK_SEND_PLAN_MAX_IDS)) {
    const peppolPlanned = steps.filter((step) => step.action !== 'skip' && step.way === 'peppol').length
    const response = await fetch(
      `/api/invoices/send-plan?ids=${slice.map(encodeURIComponent).join(',')}&peppol_planned=${peppolPlanned}`,
    )
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) return { ok: false, body, status: response.status }
    const data = (body as { data?: { steps?: unknown; mail_domains?: ReadPlan['mailDomains'] } } | null)?.data
    if (!Array.isArray(data?.steps)) return { ok: false, body: null, status: response.status }
    steps.push(...(data.steps as BulkSendStep[]))
    Object.assign(mailDomains, data.mail_domains)
  }
  return { ok: true, steps, mailDomains }
}

export function BulkSendInvoicesDialog({ open, onOpenChange, invoices, booksAtIssue, onCompanyChanged, onDone }: Props) {
  const t = useTranslations('invoices')
  const tWays = useTranslations('invoice_send_order')
  const tCommon = useTranslations('common')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const ids = useMemo(() => invoices.map((invoice) => invoice.id), [invoices])
  const byId = useMemo(() => new Map(invoices.map((invoice) => [invoice.id, invoice])), [invoices])
  const [plan, setPlan] = useState<Plan>({ state: 'loading' })
  // Bumped by "Försök igen": the plan is read again.
  const [attempt, setAttempt] = useState(0)
  const [outcomes, setOutcomes] = useState<Record<string, RowOutcome>>({})
  const [running, setRunning] = useState(false)
  const [ran, setRan] = useState(false)
  // The person chose to email a copy again to the invoices already emailed.
  const [resend, setResend] = useState(false)
  const [companyChanged, setCompanyChanged] = useState(false)

  useEffect(() => {
    let cancelled = false
    readPlan(ids).then(
      (result) => {
        if (cancelled) return
        setPlan(
          result.ok
            ? { state: 'ready', steps: result.steps, mailDomains: result.mailDomains }
            : { state: 'failed', message: result.body ? getErrorMessage(result.body, { statusCode: result.status, locale }) : null },
        )
      },
      () => {
        // Offline or a dropped connection: the dialog offers the read again.
        if (!cancelled) setPlan({ state: 'failed', message: null })
      },
    )
    return () => {
      cancelled = true
    }
  }, [ids, locale, attempt])

  const retry = () => {
    setPlan({ state: 'loading' })
    setAttempt((current) => current + 1)
  }

  const planned = plan.state === 'ready' ? plan.steps : []
  const resendable = resendableCount(planned)
  const steps = withResends(planned, resend)
  const stepById = new Map(steps.map((step) => [step.id, step]))
  const issues = steps.some((step) => step.action === 'issue')
  const toSend = orderBulkSendSteps(steps, (id) => byId.get(id)?.invoiceDate ?? '')
  const sent = Object.entries(outcomes).filter(([, outcome]) => outcome.state === 'sent')
  const failed = Object.values(outcomes).filter((outcome) => outcome.state === 'failed').length
  const followUpFailed = sent.filter(([, outcome]) => outcome.state === 'sent' && outcome.followUpFailed).length
  const unclear = Object.values(outcomes).filter((outcome) => outcome.state === 'unclear').length
  const done = sent.length + unclear + failed

  const wayLabel = (way: BulkSendWay): string =>
    way === 'email' ? tWays('way_email') : way === 'peppol' ? tWays('way_peppol') : DIGITAL_MAILBOX_PROVIDER_NAMES[way]
  // An issued invoice's email is a copy, marked so for the customer, unless
  // its first email never left.
  const stepWayLabel = (step: Exclude<BulkSendStep, { action: 'skip' }>): string =>
    step.action === 'deliver' && step.way === 'email' && !step.firstEmail ? t('bulk_send_way_email_copy') : wayLabel(step.way)

  function skipText(step: Extract<BulkSendStep, { action: 'skip' }>): string {
    if (step.reason === 'already_sent') {
      return step.way === 'email' && step.lastSentOn
        ? t('bulk_send_skip_already_emailed', { date: formatDate(step.lastSentOn) })
        : t('bulk_send_skip_already_sent', { way: step.way ? wayLabel(step.way) : '' })
    }
    if (step.reason === 'maybe_sent') return t('bulk_send_skip_maybe_sent')
    if (step.reason === 'not_found') return t('bulk_send_skip_not_found')
    if (step.reason === 'not_sendable') return t('bulk_send_skip_not_sendable')
    if (step.reason === 'no_copy') return t('bulk_send_skip_no_copy')
    return t('bulk_send_skip_no_way')
  }

  async function send() {
    setRan(true)
    setRunning(true)
    const sentIds: string[] = []
    for (let index = 0; index < toSend.length; index++) {
      const step = toSend[index]
      setOutcomes((current) => ({ ...current, [step.id]: { state: 'sending' } }))
      const request = bulkSendRequest(step)
      let outcome: RowOutcome
      try {
        const response = await fetch(request.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.body),
        })
        const body: unknown = await response.json().catch(() => null)
        const read = bulkSendOutcome(response.ok, response.status, body)
        if (read.state === 'failed' && bulkSendErrorCode(read.body) === ACTIVE_COMPANY_CHANGED) {
          // Not about this invoice: every one left would be refused the same way.
          onCompanyChanged(ACTIVE_COMPANY_CHANGED)
          setCompanyChanged(true)
          setOutcomes((current) => {
            const next = { ...current }
            for (const left of toSend.slice(index)) next[left.id] = { state: 'stopped' }
            return next
          })
          break
        }
        outcome =
          read.state === 'sent'
            ? { state: 'sent', followUpFailed: read.followUpFailed }
            : { state: read.state, message: getErrorMessage(read.body, { context: 'invoice', statusCode: read.status, locale }) }
      } catch (err) {
        outcome = { state: 'failed', message: getErrorMessage(err, { context: 'invoice', locale }) }
      }
      if (outcome.state === 'sent' || outcome.state === 'unclear') sentIds.push(step.id)
      setOutcomes((current) => ({ ...current, [step.id]: outcome }))
    }
    setRunning(false)
    onDone(sentIds)
  }

  function rowStatus(id: string): { text: string; tone: 'muted' | 'body' | 'attn' | 'error' } {
    const outcome = outcomes[id]
    const step = stepById.get(id)
    const way = step && step.action !== 'skip' ? stepWayLabel(step) : ''
    if (outcome?.state === 'sending') return { text: t('bulk_send_row_sending'), tone: 'muted' }
    if (outcome?.state === 'sent') {
      return outcome.followUpFailed
        ? { text: t('bulk_send_row_sent_followup', { way }), tone: 'attn' }
        : { text: t('bulk_send_row_sent', { way }), tone: 'body' }
    }
    if (outcome?.state === 'unclear') return { text: outcome.message, tone: 'attn' }
    if (outcome?.state === 'failed') return { text: t('bulk_send_row_failed', { message: outcome.message }), tone: 'error' }
    if (outcome?.state === 'stopped') return { text: t('bulk_send_row_stopped'), tone: 'muted' }
    if (!step) return { text: '', tone: 'muted' }
    if (step.action === 'skip') return { text: skipText(step), tone: step.reason === 'already_sent' ? 'muted' : 'attn' }
    return { text: way, tone: 'body' }
  }

  const finished = ran && !running
  const title =
    plan.state === 'ready' ? t('bulk_send_confirm_title', { count: toSend.length }) : t('bulk_send_title_loading')

  return (
    <Dialog open={open} onOpenChange={(next) => !running && onOpenChange(next)}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {t(booksAtIssue ? 'bulk_send_confirm_body' : 'bulk_send_confirm_body_unbooked')}
          </DialogDescription>
        </DialogHeader>

        {plan.state === 'failed' ? (
          <LoadError description={plan.message ?? undefined} onRetry={retry} />
        ) : (
          <div className="max-h-96 overflow-auto">
            <table className="w-full border-collapse text-sm" aria-label={t('bulk_send_table_label')}>
              <thead>
                <tr>
                  <th className={VTH_CLASS}>{t('bulk_send_col_invoice')}</th>
                  <th className={VTH_CLASS}>{t('bulk_send_col_customer')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('bulk_send_col_amount')}</th>
                  <th className={VTH_CLASS}>{t('bulk_send_col_way')}</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((invoice) => {
                  const status = rowStatus(invoice.id)
                  return (
                    <tr key={invoice.id}>
                      <td className={cn(VTD_CLASS, 'whitespace-nowrap tabular-nums')}>
                        {invoice.invoiceNumber ?? t('bulk_send_draft_label')}
                      </td>
                      <td className={cn(VTD_CLASS, 'min-w-0 max-w-48 truncate')} data-ph-mask="">
                        {invoice.customerName ?? ''}
                      </td>
                      <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                        {formatCurrency(invoice.shownAmount, invoice.currency ?? undefined)}
                      </td>
                      <td
                        className={cn(
                          VTD_CLASS,
                          'min-w-0 break-words',
                          status.tone === 'muted' && 'text-muted-foreground',
                          status.tone === 'attn' && 'text-attn',
                          status.tone === 'error' && 'text-destructive',
                        )}
                      >
                        {plan.state === 'loading' ? <Skeleton className="h-4 w-20 rounded-sm" /> : status.text}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {plan.state === 'ready' && !ran && (
          <NoMailInvoicesNotice
            emails={invoices.map(({ id, invoiceNumber, customerName }) => {
              const step = stepById.get(id)
              return {
                id,
                name: [invoiceNumber, customerName].filter(Boolean).join(' ') || t('bulk_send_draft_label'),
                domains: plan.mailDomains[id] ?? [],
                goes: step !== undefined && step.action !== 'skip' && step.way === 'email',
              }
            })}
          />
        )}
        {resendable > 0 && !ran && (
          <div className="flex items-start gap-2">
            <Checkbox
              id="bulk-send-resend"
              checked={resend}
              onCheckedChange={(checked) => setResend(checked === true)}
              className="mt-0.5"
            />
            <Label htmlFor="bulk-send-resend" className="text-[13px] font-normal leading-5">
              {t('bulk_send_resend_label', { count: resendable })}
            </Label>
          </div>
        )}
        {plan.state === 'ready' && toSend.length === 0 && !ran && (
          <p className="text-[13px] text-muted-foreground">{t('bulk_send_none')}</p>
        )}
        {finished && (
          <div className="space-y-1 text-[13px]">
            <p>
              {companyChanged
                ? t('bulk_send_company_changed', { sent: sent.length, total: toSend.length })
                : failed > 0
                  ? t('bulk_send_partial_description', { sent: sent.length, failed })
                  : t('bulk_send_done_sent', { count: sent.length })}
            </p>
            {unclear > 0 && <p className="text-attn">{t('bulk_send_unclear', { count: unclear })}</p>}
            {followUpFailed > 0 && <p className="text-attn">{t('bulk_send_followup_failed', { count: followUpFailed })}</p>}
          </div>
        )}

        <DialogFooter>
          {finished ? (
            <Button onClick={() => onOpenChange(false)}>{tCommon('close')}</Button>
          ) : (
            <>
              <DialogConsequence>
                {t(
                  !issues
                    ? 'bulk_send_confirm_warning_copies'
                    : booksAtIssue
                      ? 'bulk_send_confirm_warning'
                      : 'bulk_send_confirm_warning_unbooked',
                )}
              </DialogConsequence>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={running}>
                {tCommon('cancel')}
              </Button>
              <Button
                onClick={() => void send()}
                loading={running}
                disabled={plan.state !== 'ready' || toSend.length === 0 || ran}
              >
                {running
                  ? t('bulk_send_progress', { done, total: toSend.length })
                  : t(issues && booksAtIssue ? 'bulk_send_confirm_label' : 'bulk_send_confirm_label_plain')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
