'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * Byt kort: a Stripe portal session opened straight on the card change
 * (POST /api/clients/billing/portal), back on this page when it is done.
 */
export function ChangeCardButton() {
  const t = useTranslations('clients')
  const locale = useLocale() as ErrorLocale
  const [pending, setPending] = useState(false)
  // A portal that could not open says so under the button (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)

  async function open() {
    if (pending) return
    setFailure(null)
    setPending(true)
    try {
      const res = await fetch('/api/clients/billing/portal', { method: 'POST' })
      const body = (await res.json().catch(() => ({}))) as { url?: string; error?: unknown }
      if (res.ok && body.url) {
        window.location.assign(body.url)
        return
      }
      setFailure(`${t('billing_portal_failed')}: ${getErrorMessage(body, { locale, statusCode: res.status })}`)
    } catch (error) {
      setFailure(`${t('billing_portal_failed')}: ${getErrorMessage(error, { locale })}`)
    }
    setPending(false)
  }

  return (
    <div className="space-y-1">
      <Button variant="outline" loading={pending} onClick={() => void open()}>
        {t('billing_change_card')}
      </Button>
      <RowFailure>{failure}</RowFailure>
    </div>
  )
}

/**
 * Stäng av for one company the byrå pays for: after one confirm that says
 * what follows, DELETE /api/clients/:companyId/access, and the page reads
 * again.
 */
export function StopPayingButton({ companyId, clientName }: { companyId: string; clientName: string }) {
  const t = useTranslations('clients')
  const locale = useLocale() as ErrorLocale
  const router = useRouter()
  const { toast } = useToast()
  const [open, setOpen] = useState(false)

  async function stop() {
    const res = await fetch(`/api/clients/${companyId}/access`, { method: 'DELETE' }).catch(() => {
      // A network failure is shown as the failed toast below; nothing was changed.
      return null
    })
    const body = res ? ((await res.json().catch(() => ({}))) as { data?: unknown; error?: unknown }) : {}
    if (!res?.ok || !body.data) {
      return [t('billing_stop_failed'), getErrorMessage(body, { locale, statusCode: res?.status })].filter(Boolean).join(': ')
    }
    toast({ title: t('billing_stopped', { client: clientName }) })
    router.refresh()
  }

  return (
    <>
      <Button variant="ghost" className="text-muted-foreground hover:text-foreground" aria-label={t('billing_stop_aria', { client: clientName })} onClick={() => setOpen(true)}>
        {t('billing_stop')}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t('billing_stop_title', { client: clientName })}
        description={t('billing_stop_description')}
        confirmLabel={t('billing_stop_confirm')}
        destructive
        onConfirm={stop}
      />
    </>
  )
}
