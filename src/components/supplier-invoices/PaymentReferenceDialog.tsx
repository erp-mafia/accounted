'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFailure, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { validateOcrReference } from '@/lib/bankgiro/luhn'
import { useHeaderFieldSave, type HeaderFieldDialogProps } from './use-header-field-save'

/**
 * The OCR number of a supplier invoice not yet paid, added or corrected after
 * it was registered. A bankgiro under hard OCR control takes nothing else: a
 * payment with a message instead is refused (OCR_REF_REQUIRED). The
 * reference is metadata, so PUT /api/supplier-invoices/[id] takes it on any
 * unsettled invoice without touching the verifikat. Mounted per opening, so
 * the field starts from the stored value each time.
 */
export function PaymentReferenceDialog(props: HeaderFieldDialogProps) {
  const { current, onOpenChange } = props
  const t = useTranslations('supplier_invoice_detail')
  const tCommon = useTranslations('common')
  const [value, setValue] = useState(current ?? '')
  const { saving, failure, save: saveFields } = useHeaderFieldSave(props, t('ocr_save_failed'))
  const reference = value.trim()
  // A reference that fails the check digit is still kept, and the payment
  // carries it as a message instead of an OCR (resolvePaymentReference): say so.
  const notOcr = reference !== '' && !validateOcrReference(reference.replace(/[\s-]/g, ''))

  const save = () => saveFields({ payment_reference: reference })

  return (
    <Dialog open onOpenChange={(open) => (saving ? undefined : onOpenChange(open))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('ocr_dialog_title')}</DialogTitle>
          <DialogDescription>{t('ocr_dialog_description')}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (reference && !saving) void save()
          }}
        >
          <Label htmlFor="payment-reference">{t('ocr_input_label')}</Label>
          <Input
            id="payment-reference"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            inputMode="numeric"
            autoComplete="off"
            maxLength={40}
            autoFocus
            className="tabular-nums"
            data-ph-mask
          />
          {notOcr && <p className="text-[13px] text-muted-foreground">{t('ocr_not_valid')}</p>}
        </form>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void save()} loading={saving} disabled={!reference || reference === (current ?? '')}>
            {tCommon('save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
