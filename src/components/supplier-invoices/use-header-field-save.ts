'use client'

import { useState } from 'react'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'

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
 * is a toast under `failedTitle`; a save closes the dialog.
 */
export function useHeaderFieldSave({ invoiceId, onOpenChange, onSaved }: HeaderFieldDialogProps, failedTitle: string) {
  const { toast } = useToast()
  const [saving, setSaving] = useState(false)

  async function save(fields: Record<string, string>) {
    setSaving(true)
    try {
      const res = await fetch(`/api/supplier-invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        toast({ title: failedTitle, description: getErrorMessage(body, { context: 'supplier_invoice' }), variant: 'destructive' })
        return
      }
      onSaved()
      onOpenChange(false)
    } catch (err) {
      toast({ title: failedTitle, description: getErrorMessage(err, { context: 'supplier_invoice' }), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return { saving, save }
}
