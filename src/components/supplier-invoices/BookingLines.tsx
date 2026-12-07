'use client'

import Link from 'next/link'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { VoucherLinesTable } from '@/components/bookkeeping/VoucherLinesTable'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { voucherLineViews } from '@/lib/bookkeeping/voucher-line-view'
import type { BookingLine, SupplierInvoiceBookingLines } from '@/lib/supplier-invoices/booking-lines'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { formatDate } from '@/lib/utils'

/**
 * The kontering of a supplier invoice, debet and kredit per account, where
 * the invoice is opened: on the invoice page and on its document in Arkiv.
 * As posted once booked (the registration verifikat, or under kontantmetoden
 * the payment's); before that, the lines Bokför will post, read from
 * that step's own dry run (GET /api/supplier-invoices/[id]/booking-lines),
 * so what is shown is what gets booked; or the step's own words for why it
 * books nothing (yet). Line texts are left out: the account and the amounts
 * are the kontering, and the verifikat behind the link has the rest.
 */

async function fetchData<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(String(res.status))
  return ((await res.json()) as { data: T }).data
}

/**
 * What the preview depends on, as a string that changes when one of them does:
 * an edited row (account, amount, moms, periodisering), the invoice's own
 * fields (its updated_at) and the booking itself (registration, or under
 * kontantmetoden the payment). The page passes it so a change on the page
 * refetches the lines.
 */
export function bookingLinesVersion(
  invoice: Pick<SupplierInvoice, 'registration_journal_entry_id' | 'payment_journal_entry_id' | 'updated_at'> & {
    items?: SupplierInvoiceItem[] | null
  },
): string {
  return JSON.stringify([
    invoice.registration_journal_entry_id ?? null,
    invoice.payment_journal_entry_id ?? null,
    invoice.updated_at ?? null,
    (invoice.items ?? []).map((item) => [
      item.id,
      item.account_number,
      item.line_total,
      item.vat_rate,
      item.vat_amount,
      item.accrual_period_start ?? null,
      item.accrual_period_end ?? null,
      item.accrual_balance_account ?? null,
    ]),
  ])
}

/** The kontering of a supplier invoice: posted, previewed or the reason there is none. */
export function SupplierInvoiceBookingLines({ supplierInvoiceId, version = '' }: { supplierInvoiceId: string; version?: string }) {
  const { data, error } = useSWR<SupplierInvoiceBookingLines>(
    [`/api/supplier-invoices/${supplierInvoiceId}/booking-lines`, version],
    ([url]: [string, string]) => fetchData<SupplierInvoiceBookingLines>(url),
    { revalidateOnFocus: false },
  )
  return <BookingLinesBody view={data} failed={!!error} />
}

interface JournalEntryRead {
  id: string
  entry_date: string
  status: string
  reversed_by_id: string | null
  lines: Array<BookingLine & { sort_order?: number | null }> | null
}

/** The posted lines of the verifikat a document is underlag on, in the same form. */
export function JournalEntryBookingLines({ journalEntryId, voucher }: { journalEntryId: string; voucher: string }) {
  const { data, error } = useSWR<JournalEntryRead>(`/api/bookkeeping/journal-entries/${journalEntryId}`, fetchData, {
    revalidateOnFocus: false,
  })
  const view: SupplierInvoiceBookingLines | undefined = data && {
    state: 'booked',
    journal_entry: {
      id: data.id,
      voucher,
      entry_date: data.entry_date,
      reversed: data.status === 'reversed' || !!data.reversed_by_id,
    },
    lines: [...(data.lines ?? [])].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0)),
  }
  return <BookingLinesBody view={view} failed={!!error} />
}

function BookingLinesBody({ view, failed }: { view: SupplierInvoiceBookingLines | undefined; failed: boolean }) {
  const t = useTranslations('supplier_invoice_booking_lines')
  const locale = useLocale()

  if (failed) return <p className="text-xs text-muted-foreground">{t('load_failed')}</p>
  if (!view) {
    return (
      <LateReveal>
        <Skeleton className="h-24 w-full" />
      </LateReveal>
    )
  }

  if (view.state === 'none') {
    return <p className="text-[13px] text-muted-foreground">{locale === 'en' ? view.message_en : view.message_sv}</p>
  }

  // Account and amounts only: the line texts repeat the verifikat's description.
  const table = (
    <VoucherLinesTable
      lines={voucherLineViews(view.lines.map((line) => ({ ...line, line_description: null })))}
      showTotals
      aria-label={t('title')}
    />
  )

  if (view.state === 'booked') {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">
          {t('booked_on')}{' '}
          <Link href={`/bookkeeping/${view.journal_entry.id}`} className={QUIET_LINK_CLASS}>
            {view.journal_entry.voucher}
          </Link>
          {', '}
          <span className="whitespace-nowrap">{formatDate(view.journal_entry.entry_date)}</span>
        </p>
        {view.journal_entry.reversed && <p className="text-xs text-attn">{t('reversed')}</p>}
        {table}
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {t.rich('preview_caption', { date: formatDate(view.entry_date), d: (chunks) => <span className="whitespace-nowrap">{chunks}</span> })}
      </p>
      {table}
      {!view.balanced && <p className="text-xs text-attn">{t('preview_unbalanced')}</p>}
      {view.creates_accrual_schedules && <p className="text-xs text-muted-foreground">{t('preview_accruals')}</p>}
    </div>
  )
}
