'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { LoadError } from '@/components/ui/empty-state'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import {
  COPY_TO_CUSTOMERS_MAX,
  type CopiedInvoiceDraft,
  type FailedInvoiceCopy,
} from '@/lib/invoices/copy-to-customers-rules'
import { useCustomers } from '@/lib/reference-data/hooks'
import type { Customer } from '@/types'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'

/** How many customers a toast sentence names; the rest are counted. */
const NAMED_CUSTOMERS = 3
/**
 * Customers per request: well under the route's COPY_TO_CUSTOMERS_MAX, so
 * the button counts on visibly and a lost answer costs few drafts.
 */
const SLICE = Math.min(10, COPY_TO_CUSTOMERS_MAX)

function matches(customer: Customer, query: string): boolean {
  if (!query) return true
  const needle = query.toLowerCase()
  return [customer.name, customer.customer_number, customer.org_number, customer.email].some(
    (value) => typeof value === 'string' && value.toLowerCase().includes(needle),
  )
}

/**
 * Skapa för fler kunder on an invoice draft: the company's customers (the
 * draft's own left out), picked one by one or all that the search shows,
 * and one unnumbered draft per picked customer once confirmed (POST
 * /api/invoices/[id]/copy-to-customers, in slices of COPY_TO_CUSTOMERS_MAX).
 * The dialog states the outcome before the click: drafts with the same rows,
 * dates and currency, nothing sent or booked.
 */
export function CopyInvoiceToCustomersDialog({
  open,
  onOpenChange,
  invoiceId,
  sourceCustomerId,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  invoiceId: string
  sourceCustomerId: string
}) {
  const t = useTranslations('invoice_copy_to_customers')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const router = useRouter()
  const { toast } = useToast()
  const { customers, isLoading, error: loadError, refresh: reloadCustomers } = useCustomers()
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)

  const candidates = useMemo(
    () => customers.filter((customer) => customer.id !== sourceCustomerId),
    [customers, sourceCustomerId],
  )
  const shown = useMemo(() => candidates.filter((customer) => matches(customer, query.trim())), [candidates, query])
  // What the click sends, in the order the list shows it (so the drafts number
  // in that order when sent): a pick the refreshed list no longer holds is
  // neither counted nor sent.
  const pickedIds = useMemo(
    () => candidates.filter((customer) => picked.has(customer.id)).map((customer) => customer.id),
    [candidates, picked],
  )
  const allShownPicked = shown.length > 0 && shown.every((customer) => picked.has(customer.id))

  function toggle(id: string, next: boolean) {
    setPicked((current) => {
      const copy = new Set(current)
      if (next) copy.add(id)
      else copy.delete(id)
      return copy
    })
  }

  function toggleShown(next: boolean) {
    setPicked((current) => {
      const copy = new Set(current)
      for (const customer of shown) {
        if (next) copy.add(customer.id)
        else copy.delete(customer.id)
      }
      return copy
    })
  }

  function nameList(rows: Array<{ customer_name: string | null }>): string {
    const names = rows.slice(0, NAMED_CUSTOMERS).map((row) => row.customer_name ?? t('unnamed_customer'))
    const rest = rows.length - names.length
    return rest > 0 ? t('names_more', { names: names.join(', '), count: rest }) : names.join(', ')
  }

  /** How many customers got no draft, then each reason with the customers it stopped. */
  function failureSentence(failed: FailedInvoiceCopy[]): string {
    const byCode = new Map<string, FailedInvoiceCopy[]>()
    for (const failure of failed) byCode.set(failure.code, [...(byCode.get(failure.code) ?? []), failure])
    const groups = [...byCode.values()].map((group) =>
      t('failed_group', { names: nameList(group), reason: getErrorMessage(group[0], { locale }) }),
    )
    return [t('failed_count', { count: failed.length }), ...groups].join(' ')
  }

  /** Makes the copies; answers why none was made (the confirm says it and stays open), null otherwise. */
  async function create(): Promise<string | null> {
    const ids = pickedIds
    const created: CopiedInvoiceDraft[] = []
    const failed: FailedInvoiceCopy[] = []
    let stopped: string | null = null
    setProgress({ done: 0, total: ids.length })
    try {
      for (let start = 0; start < ids.length; start += SLICE) {
        const slice = ids.slice(start, start + SLICE)
        let response: Response
        let json: { data?: { created: CopiedInvoiceDraft[]; failed: FailedInvoiceCopy[] } } | null = null
        try {
          response = await fetch(`/api/invoices/${encodeURIComponent(invoiceId)}/copy-to-customers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ customer_ids: slice }),
          })
          json = await response.json().catch(() => null)
        } catch (error) {
          stopped = getErrorMessage(error, { locale })
          break
        }
        if (!response.ok || !json?.data) {
          stopped = getErrorMessage(json, { locale, statusCode: response.status })
          break
        }
        created.push(...json.data.created)
        failed.push(...json.data.failed)
        setProgress({ done: Math.min(start + slice.length, ids.length), total: ids.length })
      }
    } finally {
      setProgress(null)
    }

    const viewDrafts = (
      <ToastAction altText={t('view_drafts')} onClick={() => router.push('/invoices?tab=draft')}>
        {t('view_drafts')}
      </ToastAction>
    )
    // A draft whose VAT the builder explained (as the editor shows it) is named, to be read before it is sent.
    const warned = created.filter((draft) => (draft.warnings?.length ?? 0) > 0)
    const warnedNote = warned.length > 0 ? [t('warned_description', { count: warned.length, names: nameList(warned) })] : []
    if (stopped !== null) {
      // A slice may have been made before its answer was lost: the list says
      // what exists, so it is checked before the same customers are picked again.
      const notes = [
        ...(created.length > 0 ? [t('stopped_after', { count: created.length })] : []),
        stopped,
        ...(failed.length > 0 ? [failureSentence(failed)] : []),
        ...warnedNote,
        t('stopped_check'),
      ]
      // Some may exist now: the toast carries the way to them.
      toast({ title: t('stopped_title'), description: notes.join(' '), variant: 'destructive', action: viewDrafts })
      return null
    }
    if (created.length === 0) {
      // Nothing was made: the confirm stays open with the reason.
      return `${t('none_created_title')}: ${failureSentence(failed)}`
    }
    setPicked(new Set())
    setQuery('')
    const notes = [...(failed.length > 0 ? [failureSentence(failed)] : []), ...warnedNote]
    toast({
      title: t('created_title', { count: created.length }),
      description: notes.length > 0 ? notes.join(' ') : t('created_description'),
      variant: failed.length > 0 ? 'destructive' : undefined,
      action: viewDrafts,
    })
    return null
  }

  const confirmLabel = progress
    ? t('creating', { done: progress.done, total: progress.total })
    : pickedIds.length > 0
      ? t('confirm', { count: pickedIds.length })
      : t('confirm_none')

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('title')}
      description={t('description')}
      confirmLabel={confirmLabel}
      confirmDisabled={pickedIds.length === 0}
      onConfirm={create}
    >
      <div className="space-y-2">
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('search_placeholder')}
          aria-label={t('search_placeholder')}
        />
        {isLoading ? (
          <LateReveal className="space-y-2 py-2" role="status" aria-label={t('loading')}>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-9 w-full" />
          </LateReveal>
        ) : loadError ? (
          <LoadError title={t('load_failed')} onRetry={() => void reloadCustomers()} />
        ) : candidates.length === 0 ? (
          <p className="py-2 text-[13px] text-muted-foreground">{t('no_customers')}</p>
        ) : (
          <>
            <div className="flex min-h-9 items-center gap-3 border-b-hairline text-[13px]">
              <Checkbox
                id="copy-to-customers-all"
                checked={allShownPicked}
                disabled={shown.length === 0}
                onCheckedChange={(next) => toggleShown(next === true)}
              />
              <label htmlFor="copy-to-customers-all" className="flex flex-1 items-baseline justify-between gap-3">
                <span>{t('pick_all_shown', { count: shown.length })}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{t('picked_count', { count: pickedIds.length })}</span>
              </label>
            </div>
            <ul className="max-h-72 space-y-1 overflow-y-auto text-[13px]">
              {shown.map((customer) => {
                const id = `copy-to-customers-${customer.id}`
                return (
                  <li key={customer.id} className="flex min-h-9 items-center gap-3">
                    <Checkbox
                      id={id}
                      checked={picked.has(customer.id)}
                      onCheckedChange={(next) => toggle(customer.id, next === true)}
                    />
                    <label htmlFor={id} className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate" data-ph-mask>
                        {customer.name}
                      </span>
                      {customer.customer_number && (
                        <span className="shrink-0 tabular-nums text-muted-foreground" data-ph-mask>
                          {customer.customer_number}
                        </span>
                      )}
                    </label>
                  </li>
                )
              })}
              {shown.length === 0 && <li className="py-2 text-muted-foreground">{t('no_match')}</li>}
            </ul>
          </>
        )}
      </div>
    </ConfirmDialog>
  )
}
