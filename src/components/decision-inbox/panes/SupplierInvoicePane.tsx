'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SupplierInvoice } from '@/types'
import type { PaneContext } from '../pane-context'
import { PaneActions, PaneFacts, PaneHead } from '../pane-parts'

// The invoice's own payment dialog, loaded when it is opened.
const SupplierPaymentDialog = dynamic(() => import('@/components/supplier-invoices/SupplierPaymentDialog').then((mod) => mod.SupplierPaymentDialog))

async function readInvoice(id: string): Promise<SupplierInvoice | null> {
  const res = await fetch(`/api/supplier-invoices/${encodeURIComponent(id)}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return ((await res.json()) as { data?: SupplierInvoice }).data ?? null
}

/**
 * A supplier invoice to pay (Betala), or whose payment one posted verifikat
 * already books (Koppla): who it is from, its number, when it falls due and
 * what is left, then its own payment dialog (SupplierPaymentDialog), opened
 * on that verifikat when there is one. The invoice's page is one quiet link
 * away for everything else it offers.
 */
export default function SupplierInvoicePane({
  supplierInvoiceId,
  bookedVerifikat,
  ctx,
}: {
  supplierInvoiceId: string
  bookedVerifikat: { journalEntryId: string; voucher: string } | null
  ctx: PaneContext
}) {
  const t = useTranslations('decision_inbox')
  const tSupplier = useTranslations('supplier_invoices')
  const { settings } = useCompanySettings()
  const { data: invoice, error } = useSWR(['decision-inbox:supplier-invoice', supplierInvoiceId], ([, id]: [string, string]) => readInvoice(id))
  const [paying, setPaying] = useState(false)
  const row = ctx.row
  const name = invoice?.supplier?.name ?? row.name

  return (
    <div className="space-y-6">
      <PaneHead
        name={name || t('supplier_invoice')}
        meta={t('supplier_invoice')}
        amount={row.figure.amount != null ? formatCurrency(row.figure.amount, row.figure.currency ?? 'SEK') : null}
        chip={
          row.overdue ? (
            <Badge variant="destructive">{t('overdue')}</Badge>
          ) : bookedVerifikat ? (
            <Badge variant="outline" className="text-attn">
              {tSupplier('chip_looks_booked', { voucher: bookedVerifikat.voucher })}
            </Badge>
          ) : null
        }
      />
      {invoice === undefined && !error ? (
        <Skeleton className="h-12 w-64 rounded-sm" />
      ) : (
        <PaneFacts
          rows={[
            !!invoice?.supplier_invoice_number && { label: t('fact_number'), value: invoice.supplier_invoice_number },
            !!invoice?.due_date && { label: t('fact_due'), value: formatDate(invoice.due_date) },
            !!invoice?.payment_reference && { label: t('fact_reference'), value: invoice.payment_reference },
          ]}
        />
      )}
      <PaneActions>
        <Button onClick={() => setPaying(true)} disabled={!ctx.canWrite || !invoice}>
          {bookedVerifikat ? t('link_paid', { voucher: bookedVerifikat.voucher }) : t('mark_paid')}
        </Button>
        <Button asChild variant="ghost">
          <Link href={`/supplier-invoices/${supplierInvoiceId}`}>{t('open_invoice')}</Link>
        </Button>
      </PaneActions>
      {invoice && (
        <SupplierPaymentDialog
          invoice={invoice}
          open={paying}
          onOpenChange={setPaying}
          defaultPaymentAccount={settings?.last_supplier_payment_account}
          linkTo={bookedVerifikat ? { journalEntryId: bookedVerifikat.journalEntryId, label: bookedVerifikat.voucher } : null}
          onPaid={async () => {
            setPaying(false)
            await ctx.handled('supplier_invoice')
          }}
        />
      )}
    </div>
  )
}
