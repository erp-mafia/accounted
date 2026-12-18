'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { ConnectHeader } from '@/components/connect/connect-header'
import type { PaymentFeedCredentialFieldJson, PaymentFeedProviderJson } from './types'

/**
 * The connect form of one payment provider, built from the credential fields
 * Accounted Connect lists for it: a secret field is typed hidden, a field
 * that may span lines is a textarea, and the provider's own note says where
 * in its portal the values are created.
 *
 * The values live in this dialog only while it is open. They are sent once,
 * to POST /api/webshop-orders/payment-feeds/connections, and cleared when the
 * request answers or the dialog closes: nothing typed here is shown again.
 */
export function ConnectPaymentFeedDialog({
  provider,
  explained = true,
  onOpenChange,
  onConnected,
}: {
  /** The provider to connect; null keeps the dialog closed. */
  provider: PaymentFeedProviderJson | null
  /** A first connection wears the connect dialog's picture and lines; Koppla igen does not. */
  explained?: boolean
  onOpenChange: (open: boolean) => void
  onConnected: (reconnected: boolean) => void
}) {
  return (
    <Dialog open={provider !== null} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        {/* Keyed by provider and unmounted on close: every opening starts empty. */}
        {provider ? (
          <ConnectForm key={provider.ref} provider={provider} explained={explained} onClose={() => onOpenChange(false)} onConnected={onConnected} />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function ConnectForm({
  provider,
  explained,
  onClose,
  onConnected,
}: {
  provider: PaymentFeedProviderJson
  explained: boolean
  onClose: () => void
  onConnected: (reconnected: boolean) => void
}) {
  const t = useTranslations('payment_feeds')
  const errorLocale = useLocale() as ErrorLocale
  const [values, setValues] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [refusal, setRefusal] = useState<string | null>(null)

  const fields = provider.credentials
  const filled = (field: PaymentFeedCredentialFieldJson) => (values[field.key] ?? '').trim() !== ''
  const complete = fields.every((field) => !field.required || filled(field))

  async function submit() {
    if (!complete) return
    setSubmitting(true)
    setRefusal(null)
    // Only the fields that hold something: an optional field left empty is not sent.
    const credentials = Object.fromEntries(fields.filter(filled).map((field) => [field.key, values[field.key]]))
    try {
      const res = await fetch('/api/webshop-orders/payment-feeds/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: provider.ref, credentials }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setRefusal(getErrorMessage(json, { statusCode: res.status, locale: errorLocale }))
        return
      }
      setValues({})
      onConnected(json.data?.reconnected === true)
      onClose()
    } catch {
      setRefusal(t('connect_failed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <>
      {/* The connect dialog's picture and lines (components/connect): this dialog is the step before the provider. */}
      {explained ? <ConnectHeader service="payment_feed" name={provider.displayName} /> : null}
      <DialogHeader>
        <DialogTitle>{t('connect_title', { provider: provider.displayName })}</DialogTitle>
      </DialogHeader>
      {explained ? <ConnectHeader service="payment_feed" name={provider.displayName} part="lines" /> : null}
      {provider.setupNoteSv ? <DialogDescription>{provider.setupNoteSv}</DialogDescription> : null}
      <form
        id="payment-feed-connect"
        className="space-y-4"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        {fields.map((field) => {
          const id = `payment-feed-credential-${field.key}`
          const label = field.required ? field.labelSv : t('field_optional', { label: field.labelSv })
          const onChange = (value: string) => setValues((current) => ({ ...current, [field.key]: value }))
          return (
            <div key={field.key} className="space-y-1.5">
              <Label htmlFor={id}>{label}</Label>
              {field.multiline ? (
                <Textarea
                  id={id}
                  // ph-no-capture: a credential is never part of a session replay.
                  className={field.secret ? 'ph-no-capture font-mono [-webkit-text-security:disc]' : 'ph-no-capture font-mono'}
                  autoComplete="off"
                  spellCheck={false}
                  value={values[field.key] ?? ''}
                  onChange={(event) => onChange(event.target.value)}
                  disabled={submitting}
                />
              ) : (
                <Input
                  id={id}
                  className="ph-no-capture"
                  type={field.secret ? 'password' : 'text'}
                  autoComplete={field.secret ? 'new-password' : 'off'}
                  spellCheck={false}
                  value={values[field.key] ?? ''}
                  onChange={(event) => onChange(event.target.value)}
                  disabled={submitting}
                />
              )}
            </div>
          )
        })}
      </form>
      <DialogFooter>
        {refusal ? (
          <DialogConsequence role="alert" className="text-destructive">
            {refusal}
          </DialogConsequence>
        ) : (
          <DialogConsequence>{t('connect_consequence')}</DialogConsequence>
        )}
        <Button variant="ghost" onClick={onClose} disabled={submitting}>
          {t('cancel')}
        </Button>
        <Button type="submit" form="payment-feed-connect" disabled={!complete} loading={submitting}>
          {t('connect_submit')}
        </Button>
      </DialogFooter>
    </>
  )
}
