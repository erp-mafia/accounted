'use client'

import { useEffect, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { CheckIcon, Square2StackIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { AttnLine } from '@/components/ui/attn-line'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { copyToClipboard } from '@/lib/browser/copy-to-clipboard'
import { plainAmount } from '@/lib/inkorg/pay-in-bank'
import { runPayInBank, type PayInBankStep, type PayInBankTarget } from './pay-in-bank-flow'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { shortDate } from '@/lib/inkorg/dates'
import { formatDate } from '@/lib/utils'

export type { PayInBankTarget } from './pay-in-bank-flow'

type Load = { status: 'loading' } | PayInBankStep

async function readJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return ((await res.json()) as { data: T }).data
}

/**
 * The answer itself, kept on the invoice: the same "Jag betalar i banken" tick
 * as on the invoice's own page (POST /api/supplier-invoices/:id/bank-entered),
 * so it leaves Att betala until its due date and reads "Betalas 20 dec, du
 * betalar i banken". False when the server takes no tick (the invoice waits
 * for its attest, or is paid meanwhile) or could not be reached: the invoice
 * then stays among what is to be paid, and the panel says nothing of it.
 */
async function markPaidInBank(supplierInvoiceId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/supplier-invoices/${supplierInvoiceId}/bank-entered`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entered: true }),
    })
    return res.ok
  } catch {
    // Unreached: the invoice stays among what is to be paid, which is true either way.
    return false
  }
}

/**
 * "Jag betalar i banken", after the registration: what to type in the bank's
 * app, read off the invoice as it was registered, each with a copy button.
 * A changed or new account on the invoice is never handed over to copy while
 * it waits for a person; the line sends them to the invoice instead, and the
 * invoice is not marked as being paid.
 *
 * Lives on the page, not in the focus stage: the registered item leaves the
 * queue (and its stage) while this is still open.
 */
export function PayInBankDialog({ target, onClose }: { target: PayInBankTarget | null; onClose: () => void }) {
  const t = useTranslations('inkorg')
  const locale = useLocale()
  // Keyed by the target, so a new one reads as loading without a reset in the effect.
  const [answer, setAnswer] = useState<{ target: PayInBankTarget; load: Load } | null>(null)
  const load: Load = answer && answer.target === target ? answer.load : { status: 'loading' }

  useEffect(() => {
    if (!target) return
    let cancelled = false
    const setLoad = (next: PayInBankStep) => {
      if (!cancelled) setAnswer({ target, load: next })
    }
    void runPayInBank(target, { readJson, setTick: markPaidInBank, closed: () => cancelled }, setLoad)
    return () => {
      cancelled = true
    }
  }, [target])

  const covered = load.status === 'ready' ? load.covered : null
  // Already paid through Betalningar or a payment file: nothing is typed in the bank by hand.
  const details = load.status === 'ready' && !covered ? load.details : null
  const invoiceHref = load.status !== 'loading' && load.supplierInvoiceId ? `/supplier-invoices/${load.supplierInvoiceId}` : null

  return (
    <Dialog open={!!target} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle data-ph-mask="">
            {load.status === 'ready' && load.details.supplierName ? t('pay_title_named', { name: load.details.supplierName }) : t('pay_title')}
          </DialogTitle>
          <DialogDescription>{covered ? t('pay_intro_registered') : t(target?.inboxItemId === null ? 'pay_intro_cancelled' : 'pay_intro')}</DialogDescription>
        </DialogHeader>

        {load.status === 'loading' && (
          <LateReveal className="space-y-3">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-8 w-full rounded-sm" />
            ))}
          </LateReveal>
        )}

        {load.status === 'failed' && (
          <AttnLine action={invoiceHref ? { label: t('pay_open_invoice'), href: invoiceHref } : undefined}>
            {t('pay_load_failed')}
          </AttnLine>
        )}

        {/* Where the payment already is, and the way to it: Betalningar, the payment files, or the invoice, where a provider's hold and the tick of somebody who pays it in the bank are followed and taken back. */}
        {load.status === 'ready' && covered && (
          <AttnLine
            action={
              covered === 'bank_order'
                ? { label: t('pay_open_payments'), href: '/payments' }
                : covered === 'payment_file'
                  ? { label: t('pay_open_payment_files'), href: '/supplier-invoices/payment-files' }
                  : invoiceHref
                    ? { label: t('pay_open_invoice'), href: invoiceHref }
                    : undefined
            }
          >
            {covered === 'payment_provider'
              ? t('pay_covered_payment_provider', { provider: load.providerName ?? t('pay_payment_provider') })
              : t(`pay_covered_${covered}`)}
          </AttnLine>
        )}

        {details?.settled && <p className="text-[13px] text-muted-foreground">{t('pay_nothing_left')}</p>}

        {details && !details.settled && (
          <dl className="divide-y-hairline border-y-hairline">
            {details.held ? (
              <div className="py-3">
                <dt className="sr-only">{t('pay_account')}</dt>
                <dd>
                  <AttnLine action={invoiceHref ? { label: t('pay_open_invoice'), href: invoiceHref } : undefined}>
                    {t('pay_account_held')}
                  </AttnLine>
                </dd>
              </div>
            ) : details.account ? (
              <CopyRow label={t(`pay_${details.account.kind}`)} value={details.account.value} />
            ) : (
              <div className="py-3">
                <dt className="sr-only">{t('pay_account')}</dt>
                <dd className="text-[13px] text-muted-foreground">{t('pay_account_missing')}</dd>
              </div>
            )}
            {details.reference && (
              <CopyRow label={details.reference.kind === 'ocr' ? t('pay_ocr') : t('pay_message')} value={details.reference.value} />
            )}
            {/* As a bank's amount field takes it; the currency beside it is not copied. */}
            <CopyRow label={t('pay_amount')} value={plainAmount(details.amount)} suffix={details.currency} />
            {details.dueDate && <CopyRow label={t('pay_due')} value={formatDate(details.dueDate)} />}
          </dl>
        )}

        {details && !details.settled && (
          <p className="text-xs text-muted-foreground">
            {/* The tick covers the invoice until its due date; past it the invoice is among what is to be paid. */}
            {load.status === 'ready' && load.tick === 'set' && details.dueDate && !isPastDue(details.dueDate, todayIsoStockholm())
              ? t('pay_after_marked', { date: shortDate(details.dueDate, locale).replace('.', '') })
              : t('pay_after')}
          </p>
        )}

        <DialogFooter>
          <Button onClick={onClose}>{t('done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * One value to type in the bank, with its copy button. The clipboard write is
 * the click's first await (after another it runs outside the click's user
 * activation and is refused); when it is refused the value is selected, so
 * Cmd+C or Ctrl+C takes it, and the line says so.
 */
export function CopyRow({ label, value, suffix }: { label: string; value: string; suffix?: string }) {
  const t = useTranslations('inkorg')
  const valueRef = useRef<HTMLElement | null>(null)
  const [state, setState] = useState<'idle' | 'copied' | 'selected'>('idle')

  async function copy() {
    const result = await copyToClipboard(value)
    if (result === 'copied') {
      setState('copied')
      return
    }
    const el = valueRef.current
    if (el) {
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
    setState('selected')
  }

  return (
    <div className="flex items-center gap-3 py-2">
      <dt className="w-28 shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1">
        <span ref={valueRef} data-ph-mask="" className="select-all break-all text-[13px] tabular-nums">
          {value}
        </span>
        {suffix && <span className="ml-1 text-[13px] text-muted-foreground">{suffix}</span>}
        {state === 'selected' && <span className="block text-xs text-muted-foreground">{t('pay_copy_selected')}</span>}
      </dd>
      <Button variant="ghost" onClick={() => void copy()} aria-label={t('pay_copy_aria', { label })}>
        {state === 'copied' ? <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" /> : <Square2StackIcon aria-hidden="true" className="h-3.5 w-3.5" />}
        {state === 'copied' ? t('copied') : t('copy')}
      </Button>
      <span className="sr-only" aria-live="polite">
        {state === 'copied' ? t('copied') : ''}
      </span>
    </div>
  )
}
