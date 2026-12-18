'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SupplierInvoice } from '@/types'
import type { StageContext } from '../stage-context'
import { DocumentSheet, PaneFacts, PaneHead, RecordLine, RecordSheet, STAGE_ACTION_WIDTH, StageActions, StageEvidence, StageQuestion } from '../stage-parts'

// The invoice's own payment dialog, loaded when it is opened.
const SupplierPaymentDialog = dynamic(() => import('@/components/supplier-invoices/SupplierPaymentDialog').then((mod) => mod.SupplierPaymentDialog))

async function readInvoice(id: string): Promise<SupplierInvoice | null> {
  const res = await fetch(`/api/supplier-invoices/${encodeURIComponent(id)}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return ((await res.json()) as { data?: SupplierInvoice }).data ?? null
}

/**
 * A supplier invoice to pay (Betala), or whose payment one posted verifikat
 * already books (Koppla). On the left the invoice itself (its file, else
 * its facts); on the right who it is from, when it falls due and what is
 * left, and its own payment dialog (SupplierPaymentDialog), opened on that
 * verifikat when there is one. The invoice's page is one quiet press away.
 */
export default function SupplierInvoiceStage({
  supplierInvoiceId,
  bookedVerifikat,
  ctx,
}: {
  supplierInvoiceId: string
  bookedVerifikat: { journalEntryId: string; voucher: string } | null
  ctx: StageContext
}) {
  const t = useTranslations('decision_inbox')
  const tSupplier = useTranslations('supplier_invoices')
  const { settings } = useCompanySettings()
  const { data: invoice, error } = useSWR(['decision-inbox:supplier-invoice', supplierInvoiceId], ([, id]: [string, string]) => readInvoice(id))
  const [paying, setPaying] = useState(false)
  const row = ctx.row
  const name = invoice?.supplier?.name ?? row.name
  const amount = row.figure.amount != null ? formatCurrency(row.figure.amount, row.figure.currency ?? 'SEK') : null
  const loading = invoice === undefined && !error

  const sheet = loading ? (
    <Skeleton className="aspect-[210/297] w-full rounded-lg lg:h-[calc(100vh-12rem)] lg:w-auto" />
  ) : invoice?.document_id ? (
    <DocumentSheet documentId={invoice.document_id} />
  ) : (
    <RecordSheet label={t('supplier_invoice')} missing={t('record_no_file')}>
      <RecordLine label={t('fact_number')} value={invoice?.supplier_invoice_number ?? ''} />
      <RecordLine label={t('fact_due')} value={invoice?.due_date ? formatDate(invoice.due_date) : ''} />
      <RecordLine label={t('record_amount')} value={amount} strong />
    </RecordSheet>
  )

  return (
    <FocusDesk sheet={sheet}>
      <PaneHead
        name={name || t('supplier_invoice')}
        meta={[t('supplier_invoice'), invoice?.supplier_invoice_number].filter(Boolean).join(' · ')}
        amount={amount}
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
      <StageQuestion
        id={row.key}
        question={bookedVerifikat ? t('q_link_paid', { voucher: bookedVerifikat.voucher }) : t('q_pay')}
        evidence={
          <StageEvidence>
            {bookedVerifikat
              ? t('ev_link_paid', { voucher: bookedVerifikat.voucher })
              : row.date
                ? t(row.overdue ? 'ev_pay_overdue' : 'ev_pay_due', { date: formatDate(row.date) })
                : null}
          </StageEvidence>
        }
      >
        <StageActions>
          <Button className={STAGE_ACTION_WIDTH} onClick={() => setPaying(true)} disabled={!ctx.canWrite || !invoice}>
            {bookedVerifikat ? t('link_paid', { voucher: bookedVerifikat.voucher }) : t('mark_paid')}
          </Button>
          <Button asChild variant="ghost" className={STAGE_ACTION_WIDTH}>
            <Link href={`/supplier-invoices/${supplierInvoiceId}`}>{t('open_invoice')}</Link>
          </Button>
        </StageActions>
      </StageQuestion>
      {!loading && (
        <PaneFacts
          rows={[
            !!invoice?.payment_reference && { label: t('fact_reference'), value: invoice.payment_reference },
          ]}
        />
      )}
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
    </FocusDesk>
  )
}
