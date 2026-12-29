'use client'

import { useState } from 'react'
import { useLocale } from 'next-intl'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/** A dialog that edits one header field of a supplier invoice not yet paid. */
export interface HeaderFieldDialogProps {
  invoiceId: string
  current: string | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}

/**
 * Saves one header field through PUT /api/supplier-invoices/[id], which takes
 * metadata on any unsettled invoice without touching the verifikat. A refusal
 * is `failure` (`failedTitle` and the reason), which the dialog says in its
 * footer (DialogFailure); a save closes the dialog.
 */
export function useHeaderFieldSave({ invoiceId, onOpenChange, onSaved }: HeaderFieldDialogProps, failedTitle: string) {
  const locale = useLocale() as ErrorLocale
  const [saving, setSaving] = useState(false)
  // The dialogs mount per opening, so a reason never outlives its dialog.
  const [failure, setFailure] = useState<string | null>(null)

  async function save(fields: Record<string, string>) {
    setFailure(null)
    setSaving(true)
    try {
      const res = await fetch(`/api/supplier-invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(`${failedTitle}: ${getErrorMessage(body, { context: 'supplier_invoice', locale })}`)
        return
      }
      onSaved()
      onOpenChange(false)
    } catch (err) {
      setFailure(`${failedTitle}: ${getErrorMessage(err, { context: 'supplier_invoice', locale })}`)
    } finally {
      setSaving(false)
    }
  }

  return { saving, save, failure }
}
