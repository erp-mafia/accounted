'use client'

import { useRef, type ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { PaneHead, StageLink, StageLinks } from '@/components/decision-inbox/stage-parts'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { INBOX_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { NO_REJECTION } from '@/lib/supplier-invoices/attest-reject-reason'
import { formatCurrency } from '@/lib/utils'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { AttestFacts } from './AttestFacts'
import { RejectFields } from './RejectFields'
import type { AttestView } from './use-attest-view'

/** The invoice and what a yes rests on: who, how much, the account and why, and what is wrong once Avvisa is pressed. */
export function AttestPane({
  invoice,
  view,
  head = true,
  headClassName,
  links,
  children,
}: {
  invoice: SupplierInvoiceAttestDue
  view: AttestView
  /** False where the page heads the invoice itself. */
  head?: boolean
  headClassName?: string
  /** More quiet ways to change course, after the view's own. */
  links?: ReactNode
  /** The answers, where they stand under the facts. */
  children?: ReactNode
}) {
  const t = useTranslations('attest_view')
  const picture = useRef<HTMLInputElement>(null)
  const pathname = usePathname()
  const invoiceHref = `/supplier-invoices/${invoice.supplier_invoice_id}`
  const { facts } = view
  const number = invoice.supplier_invoice_number ? t('invoice', { number: invoice.supplier_invoice_number }) : t('arrival', { number: invoice.arrival_number })
  const missingPicture = facts !== null && facts.document_id === null

  return (
    <>
      {head && (
        <PaneHead
          className={headClassName}
          name={invoice.supplier_name ?? t('supplier')}
          meta={[number, facts?.what].filter(Boolean).join(' · ')}
          amount={formatCurrency(invoice.total, invoice.currency)}
          chip={isPastDue(invoice.due_date, todayIsoStockholm()) ? <Badge variant="destructive">{t('overdue')}</Badge> : null}
        />
      )}
      {facts ? (
        <AttestFacts
          className={head ? 'border-t-0 -mt-6' : undefined}
          facts={facts}
          due={invoice.due_date}
          booksOn={view.booksOn}
          rejected={view.rejected}
          onMoveAccount={view.busy ? undefined : view.moveAccount}
        />
      ) : view.factsFailed ? (
        <p className="text-[13px] text-muted-foreground">
          {t('facts_failed')}{' '}
          <Button variant="link" onClick={view.retryFacts}>
            {t('retry')}
          </Button>
        </p>
      ) : (
        <Skeleton className="h-28 w-full" />
      )}
      {view.rejection && <RejectFields value={view.rejection} onChange={view.setRejection} disabled={view.busy !== null} />}
      {view.standing && (
        <p data-ph-mask="" className="text-[13px] text-muted-foreground">
          {view.standing}
        </p>
      )}
      {children}
      <StageLinks>
        {missingPicture && view.addPicture && (
          <>
            <StageLink onClick={() => picture.current?.click()} disabled={view.busy !== null}>
              {t('add_picture')}
            </StageLink>
            <input
              ref={picture}
              type="file"
              accept={INBOX_UPLOAD_ACCEPT}
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void view.addPicture?.(file)
              }}
            />
          </>
        )}
        {pathname !== invoiceHref && <StageLink href={invoiceHref}>{t('open_invoice')}</StageLink>}
        {links}
      </StageLinks>
    </>
  )
}

/**
 * The two answers: the quiet no, and the yes named for what it does. While a
 * no is being said: back, and the no itself. In a dialog's foot the main one
 * stands last, at the corner; on a page it stands first, as every decision's.
 */
export function AttestAnswers({ view, className, mainFirst = false }: { view: AttestView; className?: string; mainFirst?: boolean }) {
  const t = useTranslations('attest_view')
  const tCommon = useTranslations('common')
  const busy = view.busy !== null
  const answers = view.rejection
    ? [
        <Button key="back" variant="ghost" className={className} onClick={() => view.setRejection(null)} disabled={busy}>
          {tCommon('cancel')}
        </Button>,
        <Button key="reject" className={className} onClick={() => void view.reject()} loading={view.busy === 'reject'} disabled={busy || !view.mayAnswerNo}>
          {t('reject')}
        </Button>,
      ]
    : [
        view.mayReject && (
          <Button key="no" variant="ghost" className={className} onClick={() => view.setRejection(NO_REJECTION)} disabled={busy}>
            {t('reject')}
          </Button>
        ),
        (view.loading || view.main.may) && (
          <Button key="yes" className={className} onClick={() => void view.main.press()} loading={view.busy === 'approve'} disabled={busy || !view.main.may}>
            {view.main.label}
          </Button>
        ),
      ]
  return <>{mainFirst ? answers.reverse() : answers}</>
}
