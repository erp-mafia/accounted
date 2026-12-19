'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { ChevronRightIcon } from '@/components/icons'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { fetchWithTimeout } from '@/lib/http/fetch-with-timeout'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import type { EInvoiceView, EInvoiceViewLine } from '@/lib/invoices/e-invoice-view'
import type { PeppolInboundParty } from '@/lib/invoices/peppol-inbound-ubl'

const E_INVOICE_FETCH_TIMEOUT_MS = 15_000

type ViewState = { documentId: string; view: EInvoiceView | null }

/**
 * A received e-invoice whose only underlag is its Peppol XML, drawn as an
 * invoice from the document parsed at receipt (GET /api/documents/[id]/e-invoice).
 * A document that is no received e-invoice, or a read that fails, shows
 * `fallback`: the file as the browser renders it, as before.
 */
export function EInvoicePreview({
  documentId,
  fileUrl,
  fallback,
  className,
}: {
  documentId: string
  /** The archived XML, for the link under the invoice. */
  fileUrl: string
  fallback: React.ReactNode
  className?: string
}) {
  const [state, setState] = useState<ViewState | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetchWithTimeout(
          `/api/documents/${documentId}/e-invoice`,
          { method: 'GET' },
          { timeoutMs: E_INVOICE_FETCH_TIMEOUT_MS, description: `e-invoice ${documentId}` },
        )
        const json = res.ok ? ((await res.json()) as { data?: EInvoiceView }) : null
        if (!cancelled) setState({ documentId, view: json?.data ?? null })
      } catch {
        if (!cancelled) setState({ documentId, view: null })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [documentId])

  if (!state || state.documentId !== documentId) {
    return (
      <LateReveal className={cn('flex w-full', className)}>
        <Skeleton className="w-full rounded-lg" />
      </LateReveal>
    )
  }
  if (!state.view) return <>{fallback}</>
  return <EInvoiceSheet view={state.view} fileUrl={fileUrl} className={className} />
}

function EInvoiceSheet({ view, fileUrl, className }: { view: EInvoiceView; fileUrl: string; className?: string }) {
  const t = useTranslations('inkorg')
  const money = (amount: number | null) => (amount === null ? '' : formatCurrency(amount, view.currency))
  const { totals } = view
  const payment = view.paymentMeans.find((p) => p.bankgiro || p.plusgiro || p.iban || p.paymentId) ?? null
  const references = [
    view.buyerReference ? [t('einvoice_buyer_reference'), view.buyerReference] : null,
    view.orderReference ? [t('einvoice_order_reference'), view.orderReference] : null,
    view.billingReferences.length ? [t('einvoice_credits'), view.billingReferences.join(', ')] : null,
  ].filter((row): row is [string, string] => row !== null)

  return (
    <div data-ph-mask="" className={cn('w-full overflow-y-auto bg-card text-sm text-foreground', className)}>
      <div className="space-y-6 p-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-medium">
              {view.documentType === 'CreditNote' ? t('einvoice_credit_note') : t('einvoice_invoice')} {view.documentId}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('einvoice_caption')}</p>
          </div>
          <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 text-right">
            {view.issueDate && <Fact label={t('einvoice_issue_date')} value={formatDate(view.issueDate)} />}
            {view.dueDate && <Fact label={t('einvoice_due_date')} value={formatDate(view.dueDate)} />}
            {references.map(([label, value]) => (
              <Fact key={label} label={label} value={value} />
            ))}
          </dl>
        </header>

        <div className="grid gap-6 sm:grid-cols-2">
          <Party title={t('einvoice_seller')} party={view.supplier} orgLabel={t('einvoice_org_number')} vatLabel={t('einvoice_vat_number')} />
          <Party title={t('einvoice_buyer')} party={view.customer} orgLabel={t('einvoice_org_number')} vatLabel={t('einvoice_vat_number')} />
        </div>

        <table className="w-full border-collapse">
          <thead>
            <tr className="border-b-hairline text-left text-xs text-muted-foreground">
              <th className="py-2 pr-3 font-medium">{t('einvoice_line_description')}</th>
              <th className="py-2 pr-3 text-right font-medium">{t('einvoice_line_quantity')}</th>
              <th className="py-2 pr-3 text-right font-medium">{t('einvoice_line_price')}</th>
              <th className="py-2 pr-3 text-right font-medium">{t('einvoice_line_vat')}</th>
              <th className="py-2 text-right font-medium">{t('einvoice_line_amount')}</th>
            </tr>
          </thead>
          <tbody>
            {view.lines.map((line, index) => (
              <LineRow key={line.id ?? index} line={line} money={money} />
            ))}
          </tbody>
        </table>

        <div className="flex flex-wrap justify-between gap-6">
          <div className="space-y-1 text-xs text-muted-foreground">
            {view.taxSubtotals.map((sub, index) => (
              <p key={index} className="tabular-nums">
                {t('einvoice_vat_subtotal', { percent: sub.percent ?? 0, base: money(sub.taxableAmount), vat: money(sub.taxAmount) })}
                {sub.exemptionReason ? `: ${sub.exemptionReason}` : ''}
              </p>
            ))}
          </div>
          <dl className="grid min-w-[14rem] grid-cols-[1fr_auto] gap-x-6 gap-y-1 tabular-nums">
            {totals.taxExclusive !== null && <Fact label={t('einvoice_total_net')} value={money(totals.taxExclusive)} />}
            {totals.taxAmount !== null && <Fact label={t('einvoice_total_vat')} value={money(totals.taxAmount)} />}
            {totals.prepaid ? <Fact label={t('einvoice_total_prepaid')} value={money(-totals.prepaid)} /> : null}
            {totals.payableRounding ? <Fact label={t('einvoice_total_rounding')} value={money(totals.payableRounding)} /> : null}
            {totals.payable !== null && (
              <>
                <dt className="border-t-hairline pt-1 font-medium">{t('einvoice_total_payable')}</dt>
                <dd className="border-t-hairline pt-1 text-right font-medium">{money(totals.payable)}</dd>
              </>
            )}
          </dl>
        </div>

        {(payment || view.paymentTermsNote || view.note) && (
          <div className="space-y-1 border-t-hairline pt-4 text-xs text-muted-foreground">
            {payment?.bankgiro && <p>{t('einvoice_bankgiro', { value: payment.bankgiro })}</p>}
            {payment?.plusgiro && <p>{t('einvoice_plusgiro', { value: payment.plusgiro })}</p>}
            {payment?.iban && <p>{t('einvoice_iban', { value: payment.iban })}</p>}
            {payment?.paymentId && <p>{t('einvoice_payment_reference', { value: payment.paymentId })}</p>}
            {view.paymentTermsNote && <p>{view.paymentTermsNote}</p>}
            {view.note && <p className="whitespace-pre-wrap">{view.note}</p>}
          </div>
        )}

        {view.attachments.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('einvoice_attachments', { names: view.attachments.map((a) => a.filename ?? a.description ?? '').filter(Boolean).join(', ') })}
          </p>
        )}

        <EInvoiceXmlPanel fileUrl={fileUrl} />
      </div>
    </div>
  )
}

/**
 * The archived XML itself, folded away: the invoice drawn above is what a
 * person reads, the raw file is there for whoever needs to check it. The
 * file is read once the panel is first opened, so a closed panel loads
 * nothing, and shown as text: never framed, so nothing in the sender's
 * XML (a stylesheet, a script) runs.
 */
export function EInvoiceXmlPanel({ fileUrl, className }: { fileUrl: string; className?: string }) {
  const t = useTranslations('inkorg')
  const [opened, setOpened] = useState(false)
  const [xml, setXml] = useState<{ url: string; text: string | null } | null>(null)

  useEffect(() => {
    if (!opened) return
    let cancelled = false
    ;(async () => {
      try {
        const res = await fetchWithTimeout(fileUrl, { method: 'GET' }, { timeoutMs: E_INVOICE_FETCH_TIMEOUT_MS, description: 'e-invoice xml' })
        const text = res.ok ? await res.text() : null
        if (!cancelled) setXml({ url: fileUrl, text })
      } catch {
        if (!cancelled) setXml({ url: fileUrl, text: null })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [opened, fileUrl])

  const read = xml && xml.url === fileUrl ? xml : null
  return (
    <details className={cn('group text-xs', className)} onToggle={(e) => { if (e.currentTarget.open) setOpened(true) }}>
      <summary className="flex cursor-pointer list-none items-center gap-1 text-muted-foreground transition-colors duration-150 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="h-3.5 w-3.5 transition-transform duration-150 group-open:rotate-90" aria-hidden />
        {t('einvoice_show_xml')}
      </summary>
      {opened && (
        <div className="space-y-2 pt-2">
          {!read ? (
            <Skeleton className="h-24 w-full rounded-md" />
          ) : read.text === null ? (
            <p className="text-muted-foreground">{t('einvoice_xml_failed')}</p>
          ) : (
            <pre data-ph-mask="" className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md border-hairline bg-muted/40 p-3 font-mono text-[11px] leading-4 text-foreground">
              {read.text}
            </pre>
          )}
          <a href={fileUrl} target="_blank" rel="noopener noreferrer" className="block text-muted-foreground underline">
            {t('einvoice_open_xml')}
          </a>
        </div>
      )}
    </details>
  )
}

/**
 * An XML document that could not be drawn as an invoice (no e-invoice reading
 * of it, or the read failed): said in a line, the raw file folded away below.
 */
export function EInvoiceXmlOnly({ fileUrl, className }: { fileUrl: string; className?: string }) {
  const t = useTranslations('inkorg')
  return (
    <div className={cn('w-full space-y-3 p-6 text-sm text-muted-foreground', className)}>
      <p>{t('einvoice_xml_not_drawn')}</p>
      <EInvoiceXmlPanel fileUrl={fileUrl} />
    </div>
  )
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right">{value}</dd>
    </>
  )
}

function Party({ title, party, orgLabel, vatLabel }: { title: string; party: PeppolInboundParty; orgLabel: string; vatLabel: string }) {
  const place = [party.postalZone, party.city].filter(Boolean).join(' ')
  const orgNumber = party.legalCompanyId ?? party.orgNumber
  return (
    <div className="space-y-0.5">
      <p className="text-xs text-muted-foreground">{title}</p>
      {party.name && <p className="font-medium">{party.name}</p>}
      {party.street && <p>{party.street}</p>}
      {party.additionalStreet && <p>{party.additionalStreet}</p>}
      {(place || party.countryCode) && <p>{[place, party.countryCode && party.countryCode !== 'SE' ? party.countryCode : null].filter(Boolean).join(', ')}</p>}
      {orgNumber && <p className="text-xs text-muted-foreground">{orgLabel} {orgNumber}</p>}
      {party.vatNumber && <p className="text-xs text-muted-foreground">{vatLabel} {party.vatNumber}</p>}
    </div>
  )
}

function LineRow({ line, money }: { line: EInvoiceViewLine; money: (amount: number | null) => string }) {
  const quantity = line.quantity === null ? '' : `${line.quantity.toLocaleString('sv-SE')}${line.unit ? ` ${line.unit}` : ''}`
  return (
    <tr className="border-b-hairline align-top">
      <td className="py-2 pr-3">
        <span>{line.name}</span>
        {line.description && line.description !== line.name && <span className="block text-xs text-muted-foreground">{line.description}</span>}
      </td>
      <td className="py-2 pr-3 text-right tabular-nums">{quantity}</td>
      <td className="py-2 pr-3 text-right tabular-nums">{money(line.priceAmount)}</td>
      <td className="py-2 pr-3 text-right tabular-nums">{line.vatPercent === null ? '' : `${line.vatPercent} %`}</td>
      <td className="py-2 text-right tabular-nums">{money(line.lineExtensionAmount)}</td>
    </tr>
  )
}
