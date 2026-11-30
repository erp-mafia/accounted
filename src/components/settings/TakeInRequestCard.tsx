'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

interface TakeInRequest {
  id: string
  byra_name: string
  requested_by: string
  created_at: string
  brand_domain: string | null
}

/**
 * A byrå's ask to take the company into its client list, shown to the
 * company's owner above the members (GET /api/company/team-transfer; nothing
 * for anyone else, nothing without an ask). Godkänn moves the company to the
 * byrå (POST /api/company/team-transfer/:id) and reloads, since the company
 * may now open on the byrå's own domain; Avböj closes the ask.
 */
export function TakeInRequestCard() {
  const t = useTranslations('settings_company')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [request, setRequest] = useState<TakeInRequest | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [declining, setDeclining] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetch('/api/company/team-transfer')
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { data?: { request?: TakeInRequest | null } } | null) => {
        if (!cancelled) setRequest(body?.data?.request ?? null)
      })
      .catch(() => {
        // The card is an extra above the members: a failed read shows nothing, and the ask stays for the next visit.
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (!request) return null

  async function decide(decision: 'accept' | 'decline'): Promise<boolean> {
    if (!request) return false
    const res = await fetch(`/api/company/team-transfer/${request.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    }).catch(() => {
      // A network failure is shown as the failed toast below; the ask stays open.
      return null
    })
    if (!res?.ok) {
      const body = res ? await res.json().catch(() => ({})) : {}
      toast({ title: t('take_in_request_failed'), description: getErrorMessage(body, { locale, statusCode: res?.status }), variant: 'destructive' })
      return false
    }
    return true
  }

  return (
    <section className="mb-6 rounded-lg border border-border px-4 py-4">
      <h3 className="text-sm font-medium text-foreground">{t('take_in_request_title', { byra: request.byra_name })}</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        {t('take_in_request_body', { person: request.requested_by || request.byra_name, byra: request.byra_name })}
      </p>
      {request.brand_domain && (
        <p className="mt-1 text-sm text-muted-foreground">{t('take_in_request_domain', { domain: request.brand_domain })}</p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="toolbar" onClick={() => setConfirmOpen(true)} disabled={declining}>
          {t('take_in_request_accept')}
        </Button>
        <Button
          size="toolbar"
          variant="outline"
          disabled={declining}
          onClick={async () => {
            setDeclining(true)
            const ok = await decide('decline')
            setDeclining(false)
            if (ok) {
              setRequest(null)
              toast({ title: t('take_in_request_declined') })
            }
          }}
        >
          {t('take_in_request_decline')}
        </Button>
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('take_in_request_confirm_title', { byra: request.byra_name })}
        description={t('take_in_request_confirm_body', { byra: request.byra_name })}
        confirmLabel={t('take_in_request_accept')}
        cancelLabel={t('take_in_request_cancel')}
        onConfirm={async () => {
          if (await decide('accept')) {
            toast({ title: t('take_in_request_accepted', { byra: request.byra_name }) })
            // The company may now open on the byrå's own domain: reload once the toast has been read.
            window.setTimeout(() => window.location.reload(), 1500)
          }
        }}
      />
    </section>
  )
}
