'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogFailure, useDialogFailure, DialogConsequence } from '@/components/ui/dialog'
import { AttnLine } from '@/components/ui/attn-line'
import { LoadError } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isIsoDateShaped } from '@/lib/invariants'
import { formatAmountInput, parseAmountInput, roundOre, sumOre } from '@/lib/money'
import type { CreditSetoffView } from '@/lib/invoices/supplier-credit-setoff/book'
import { referencedFirst, suggestReferencedSetoff } from '@/lib/invoices/supplier-credit-setoff/plan'
import { formatCurrency, formatDate } from '@/lib/utils'

/** The route's answer: the set-off view and the invoice the credit note names (lib/supplier-invoices/credit-reference.ts). */
type SetoffDialogView = CreditSetoffView & { referenced_invoice_id?: string | null }

/**
 * "Kvitta mot fakturor": a supplier's credit set off against the same
 * supplier's open invoices, in whole or in part
 * (lib/invoices/supplier-credit-setoff/book.ts). Opens with the credit spread over
 * the invoices: first the one the credit note says it credits, then oldest due
 * first. The person changes the amounts, and nothing is booked before they
 * confirm. Mounted per opening.
 */
export function CreditSetoffDialog({
  invoiceId,
  title,
  onOpenChange,
  onDone,
}: {
  /** The credit: a supplier invoice below zero. */
  invoiceId: string
  /** The credit as the page names it ("Kreditfaktura K-12"). */
  title: string
  onOpenChange: (open: boolean) => void
  onDone: () => void
}) {
  const t = useTranslations('supplier_invoice_detail')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [view, setView] = useState<SetoffDialogView | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [amounts, setAmounts] = useState<Record<string, string>>({})
  const today = todayIsoStockholm()
  const [setoffDate, setSetoffDate] = useState(today)
  const [sending, setSending] = useState(false)
  // A failed set-off says so in the footer (DialogFailure), never in a toast.
  // Mounted per opening, so the hook needs no open flag.
  const [dialogFailure, setDialogFailure] = useDialogFailure()

  const load = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch(`/api/supplier-invoices/${invoiceId}/setoff`, { cache: 'no-store' })
      if (!res.ok) throw new Error(String(res.status))
      const { data } = (await res.json()) as { data: SetoffDialogView }
      const eligible = data.invoices.filter((i) => !i.ineligible_reason)
      setView(data)
      setAmounts(
        Object.fromEntries(
          suggestReferencedSetoff(
            data.credit.remaining_amount,
            eligible.map((i) => ({ id: i.supplier_invoice_id, remaining: i.remaining_amount })),
            data.referenced_invoice_id ?? null,
          ).map((a) => [a.supplierInvoiceId, formatAmountInput(a.amount)]),
        ),
      )
    } catch {
      setLoadFailed(true)
    }
  }, [invoiceId])

  useEffect(() => {
    void load()
  }, [load])

  const referencedId = view?.referenced_invoice_id ?? null
  const eligible = view?.credit.ineligible_reason
    ? []
    : referencedFirst(
        (view?.invoices ?? []).filter((i) => !i.ineligible_reason).map((i) => ({ ...i, id: i.supplier_invoice_id })),
        referencedId,
      )
  const blocked = (view?.invoices ?? []).filter((i) => i.ineligible_reason)
  // An emptied field is an invoice left out; anything else has to be an amount.
  const rows = eligible.map((invoice) => {
    const text = (amounts[invoice.supplier_invoice_id] ?? '').trim()
    const amount = text ? parseAmountInput(text) : 0
    const valid = amount != null && amount >= 0 && amount <= invoice.remaining_amount
    return { invoice, amount: amount ?? 0, valid }
  })
  const chosen = rows.filter((row) => row.amount > 0)
  const total = sumOre(chosen.map((row) => row.amount))
  const left = roundOre((view?.credit.remaining_amount ?? 0) - total)
  const ready = chosen.length > 0 && rows.every((row) => row.valid) && left >= 0 && isIsoDateShaped(setoffDate)

  async function book() {
    setDialogFailure(null)
    setSending(true)
    try {
      const res = await fetch(`/api/supplier-invoices/${invoiceId}/setoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          allocations: chosen.map((row) => ({ supplier_invoice_id: row.invoice.supplier_invoice_id, amount: row.amount })),
          setoff_date: setoffDate,
        }),
      })
      if (!res.ok) {
        notifySessionExpired(res)
        setDialogFailure(`${t('setoff_failed')}: ${await getResponseErrorMessage(res, 'supplier_invoice', locale)}`)
        // What was refused may have changed since the dialog opened.
        void load()
        return
      }
      toast({ title: t('setoff_done'), description: t('setoff_done_description', { amount: formatCurrency(total) }) })
      onOpenChange(false)
      onDone()
    } catch (err) {
      setDialogFailure(`${t('setoff_failed')}: ${getErrorMessage(err, { context: 'supplier_invoice', locale })}`)
    } finally {
      setSending(false)
    }
  }

  const labelOf = (invoice: CreditSetoffView['invoices'][number]) =>
    invoice.number ?? t('arrival_header', { number: invoice.arrival_number ?? '' })

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>{t('setoff_title', { credit: title })}</DialogTitle>
          <DialogDescription>{t('setoff_description')}</DialogDescription>
        </DialogHeader>

        {loadFailed ? (
          <LoadError title={t('setoff_load_failed')} onRetry={() => void load()} />
        ) : !view ? (
          <LateReveal>
            <Skeleton className="h-24 w-full" />
          </LateReveal>
        ) : view.credit.ineligible_reason ? (
          <AttnLine>{t(`setoff_credit_${view.credit.ineligible_reason}`)}</AttnLine>
        ) : eligible.length === 0 ? (
          <p className="text-[13px]">{t('setoff_none')}</p>
        ) : (
          <div className="space-y-4">
            <ul>
              {rows.map(({ invoice, valid }) => {
                const inputId = `setoff-${invoice.supplier_invoice_id}`
                return (
                  <li key={invoice.supplier_invoice_id} className="flex items-center gap-3 border-t-hairline py-2 first:border-t-0">
                    <Label htmlFor={inputId} className="min-w-0 flex-1 font-normal">
                      <span className="block truncate text-[13px] font-medium">{labelOf(invoice)}</span>
                      <span className="block text-xs text-muted-foreground tabular-nums">
                        {invoice.supplier_invoice_id === referencedId ? t('setoff_row_referenced') + ' · ' : ''}
                        {invoice.due_date ? t('setoff_row_due', { date: formatDate(invoice.due_date) }) + ' · ' : ''}
                        {t('setoff_row_left', { amount: formatCurrency(invoice.remaining_amount) })}
                      </span>
                    </Label>
                    <Input
                      id={inputId}
                      inputMode="decimal"
                      className="w-32 text-right tabular-nums"
                      placeholder="0"
                      aria-invalid={!valid}
                      value={amounts[invoice.supplier_invoice_id] ?? ''}
                      onChange={(e) => setAmounts((prev) => ({ ...prev, [invoice.supplier_invoice_id]: e.target.value }))}
                    />
                  </li>
                )
              })}
            </ul>

            <p className={left < 0 ? 'text-[13px] text-destructive' : 'text-[13px]'} aria-live="polite">
              {left < 0
                ? t('setoff_over', { amount: formatCurrency(-left) })
                : t('setoff_summary', { amount: formatCurrency(total), left: formatCurrency(left) })}
            </p>

            <div className="space-y-1.5">
              <Label htmlFor="setoff-date">{t('setoff_date')}</Label>
              <Input
                id="setoff-date"
                type="date"
                className="w-40"
                value={setoffDate}
                max={today}
                onChange={(e) => setSetoffDate(e.target.value)}
              />
            </div>
            <p className="text-xs text-muted-foreground">{t('setoff_note')}</p>
          </div>
        )}

        {blocked.length > 0 && !view?.credit.ineligible_reason && (
          <ul className="space-y-1 text-xs text-muted-foreground">
            {blocked.map((invoice) => (
              <li key={invoice.supplier_invoice_id}>
                {labelOf(invoice)}
                {invoice.supplier_invoice_id === referencedId ? ' · ' + t('setoff_row_referenced') : ''}:{' '}
                {t(`setoff_reason_${invoice.ineligible_reason!}`)}
              </li>
            ))}
          </ul>
        )}

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : isIsoDateShaped(setoffDate) ? (
            <DialogConsequence>{t('setoff_consequence', { date: formatDate(setoffDate) })}</DialogConsequence>
          ) : null}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={sending}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void book()} loading={sending} disabled={!ready}>
            {t('setoff_confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
