'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import useSWR from 'swr'
import { AttnLine } from '@/components/ui/attn-line'
import { RowFailure } from '@/components/ui/row-failure'
import { useCompany } from '@/contexts/CompanyContext'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

const ROUTE = '/api/extensions/ext/arcim-migration/customer-payment-links'

async function readLinkable(url: string): Promise<number> {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new Error('Customer payment link status unavailable')
  return ((await response.json()) as { data: { linkable: number } }).data.linkable
}

/**
 * On the import page, when paid customer invoices moved in from another
 * system can be linked to the verifikat that booked their payment: says how
 * many, and links them on one press. Nothing is booked and no amount changes.
 * Renders nothing when there are none, and when the count could not be read:
 * the step is offered, never announced as broken.
 */
export function PaidCustomerInvoicesLine() {
  const t = useTranslations('extensions')
  const locale: ErrorLocale = useLocale() === 'en' ? 'en' : 'sv'
  const { company } = useCompany()
  const { canWrite } = useCanWrite()
  const { data: linkable, mutate } = useSWR(
    company && canWrite ? [ROUTE, company.id] : null,
    ([url]) => readLinkable(url),
    { revalidateOnFocus: false },
  )
  const [running, setRunning] = useState(false)
  const [linked, setLinked] = useState<number | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  async function link() {
    setFailure(null)
    setRunning(true)
    try {
      const response = await fetch(ROUTE, { method: 'POST' })
      if (!response.ok) {
        setFailure(await getResponseErrorMessage(response, undefined, locale))
        return
      }
      const result = ((await response.json()) as { data: { linked: number; failed: number } }).data
      // None when another session linked them first: nothing to say, and no line.
      setLinked(result.linked || null)
      if (result.failed > 0) setFailure(t('ext_arcim_paid_customer_invoices_failed', { count: result.failed }))
      await mutate(result.failed, { revalidate: false })
    } catch (error) {
      setFailure(getErrorMessage(error, { locale }))
    } finally {
      setRunning(false)
    }
  }

  const left = linkable ?? 0
  if (left === 0 && linked === null) return null
  return (
    <div role="status">
      {running ? (
        <AttnLine tone="info">{t('ext_arcim_paid_customer_invoices_linking')}</AttnLine>
      ) : linked !== null && left === 0 ? (
        <AttnLine tone="info">{t('ext_arcim_paid_customer_invoices_linked', { count: linked })}</AttnLine>
      ) : (
        <AttnLine
          tone="info"
          action={{ label: t('ext_arcim_paid_customer_invoices_link'), onClick: () => void link() }}
        >
          {t('ext_arcim_paid_customer_invoices_left', { count: left })}
        </AttnLine>
      )}
      <RowFailure className="mt-0.5">{failure}</RowFailure>
    </div>
  )
}
