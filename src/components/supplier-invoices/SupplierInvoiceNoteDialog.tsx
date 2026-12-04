'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'

/** As long as the agent's tools take a note. */
const NOTE_MAX_LENGTH = 2000

/**
 * The free note of a supplier invoice not yet paid ("this is a payment
 * reminder"), written or changed after it was registered. The note is
 * metadata, so PUT /api/supplier-invoices/[id] takes it on any unsettled
 * invoice without touching the verifikat; an empty note clears it. The
 * agent reads it in its invoice list and changes it with
 * gnubok_update_supplier_invoice. Mounted per opening, so the field starts
 * from the stored value each time.
 */
export function SupplierInvoiceNoteDialog({
  invoiceId,
  current,
  onOpenChange,
  onSaved,
}: {
  invoiceId: string
  current: string | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const t = useTranslations('supplier_invoice_detail')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const [value, setValue] = useState(current ?? '')
  const [saving, setSaving] = useState(false)
  const note = value.trim()
  const unchanged = note === (current ?? '').trim()

  async function save() {
    setSaving(true)
    try {
      const res = await fetch(`/api/supplier-invoices/${invoiceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: note }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        toast({ title: t('notes_save_failed'), description: getErrorMessage(body, { context: 'supplier_invoice' }), variant: 'destructive' })
        return
      }
      onSaved()
      onOpenChange(false)
    } catch (err) {
      toast({ title: t('notes_save_failed'), description: getErrorMessage(err, { context: 'supplier_invoice' }), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => (saving ? undefined : onOpenChange(open))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('notes_dialog_title')}</DialogTitle>
          <DialogDescription>{t('notes_dialog_description')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-2">
          <Label htmlFor="supplier-invoice-note">{t('notes_input_label')}</Label>
          <Textarea
            id="supplier-invoice-note"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            maxLength={NOTE_MAX_LENGTH}
            rows={4}
            autoFocus
            data-ph-mask
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} loading={saving} disabled={unchanged}>
            {tCommon('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
