'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { useSupplierPaymentAccount } from '@/components/supplier-invoices/use-supplier-payment-account'
import { formatAccountWithName } from '@/lib/bookkeeping/client-account-names'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { FocusDesk } from '@/components/inkorg/FocusDesk'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { formatCurrency, formatDate } from '@/lib/utils'
import type { SupplierInvoice } from '@/types'
import type { StageContext } from '../stage-context'
import {
  DocumentSheet,
  PaneFacts,
  PaneHead,
  RecordLine,
  RecordSheet,
  STAGE_ACTION_WIDTH,
  StageActions,
  StageEvidence,
  StageLink,
  StageLinks,
  StageQuestion,
} from '../stage-parts'

// The invoice's own payment dialog, loaded when it is opened.
const SupplierPaymentDialog = dynamic(() => import('@/components/supplier-invoices/SupplierPaymentDialog').then((mod) => mod.SupplierPaymentDialog))

async function readInvoice(id: string): Promise<SupplierInvoice | null> {
  const res = await fetch(`/api/supplier-invoices/${encodeURIComponent(id)}`)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return ((await res.json()) as { data?: SupplierInvoice }).data ?? null
}

/**
 * A supplier invoice to pay (Betala), or whose payment one posted verifikat
 * already books (Koppla). On the left the invoice itself (its file, else its
 * facts); on the right who it is from, when it falls due and what is left,
 * and the step it steers to, named for its outcome: linked to that verifikat,
 * or marked paid today from the account the company pays its suppliers from,
 * both in the invoice's own payment dialog (SupplierPaymentDialog), where the
 * day and the account can be changed. The quiet ways to change course:
 * another verifikat, not paid yet (on to the next row), the invoice's page.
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
  const { settings } = useCompanySettings()
  const { data: invoice, error } = useSWR(['decision-inbox:supplier-invoice', supplierInvoiceId], ([, id]: [string, string]) => readInvoice(id))
  // The payment dialog: on the verifikat that books the payment, or with nothing linked.
  const [paying, setPaying] = useState<'link' | 'pay' | null>(null)
  const row = ctx.row
  const name = invoice?.supplier?.name ?? row.name
  const amount = row.figure.amount != null ? formatCurrency(row.figure.amount, row.figure.currency ?? 'SEK') : null
  const loading = invoice === undefined && !error
  // The account the payment dialog starts on, named on the button that opens it.
  const payFrom = formatAccountWithName(useSupplierPaymentAccount(settings?.last_supplier_payment_account).account)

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
        // Förfallen is the one exception the head marks; the question already asks about the verifikat.
        chip={row.overdue ? <Badge variant="destructive">{t('overdue')}</Badge> : null}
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
          <Button className={STAGE_ACTION_WIDTH} onClick={() => setPaying(bookedVerifikat ? 'link' : 'pay')} disabled={!ctx.canWrite || !invoice}>
            {bookedVerifikat
              ? t('link_paid', { voucher: bookedVerifikat.voucher })
              : t('mark_paid_from', { account: payFrom })}
          </Button>
        </StageActions>
        <StageLinks>
          {bookedVerifikat && ctx.canWrite && (
            <StageLink onClick={() => setPaying('pay')} disabled={!invoice}>
              {t('link_other', { voucher: bookedVerifikat.voucher })}
            </StageLink>
          )}
          <StageLink onClick={ctx.skip}>{t('not_paid_yet')}</StageLink>
          <StageLink href={`/supplier-invoices/${supplierInvoiceId}`}>{t('open_invoice')}</StageLink>
        </StageLinks>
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
          open={paying !== null}
          onOpenChange={(open) => {
            if (!open) setPaying(null)
          }}
          defaultPaymentAccount={settings?.last_supplier_payment_account}
          linkTo={paying === 'link' && bookedVerifikat ? { journalEntryId: bookedVerifikat.journalEntryId, label: bookedVerifikat.voucher } : null}
          onPaid={async () => {
            setPaying(null)
            await ctx.handled('supplier_invoice')
          }}
        />
      )}
    </FocusDesk>
  )
}
