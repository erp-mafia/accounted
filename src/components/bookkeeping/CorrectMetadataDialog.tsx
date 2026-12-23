'use client'

import { useState, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
  DialogConsequence,
} from '@/components/ui/dialog'
import { submitOnEnter } from '@/components/ui/dialog-keyboard'
import { Button } from '@/components/ui/button'
import RattelseExplainer from '@/components/bookkeeping/RattelseExplainer'
import { useVoucherWarningsAsk } from '@/components/bookkeeping/VoucherWarningsDialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { voucherWarningsOfRefusal } from '@/lib/bookkeeping/voucher-warnings-refusal'
import { useFiledVatPeriod } from '@/lib/hooks/use-filed-vat-period'
import { ISO_DATE_RE } from '@/lib/invariants'
import { formatDate } from '@/lib/utils'
import type { JournalEntry } from '@/types'

interface Props {
  entry: JournalEntry
  open: boolean
  onOpenChange: (open: boolean) => void
  onCorrected: () => void
  /** The filed momsperiod the verifikat is dated in, when its date is open and the record has one. */
  filedVat?: { tax_period: string; filed_on: string; period_start: string; period_end: string } | null
  /**
   * The verifikat a booked transition to K3 was posted with
   * (k3TransitionRecordsVoucher): the database keeps its date, so only its
   * text is corrected here.
   */
  k3TransitionVoucher?: boolean
}

/**
 * Metadata rättelse (BFL 5 kap 9 §): correct the verifikationstext and/or
 * the date (within the same fiscal period) of a posted verifikat without an
 * ändringsverifikation. Who/when is recorded in the immutable rättelse log
 * and shown in the verifikat's history. Stays Swedish (verifikat surface).
 */
export default function CorrectMetadataDialog({ entry, open, onOpenChange, onCorrected, filedVat, k3TransitionVoucher = false }: Props) {
  const { toast } = useToast()
  const t = useTranslations('journal_detail')
  const [description, setDescription] = useState('')
  const [entryDate, setEntryDate] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  // A refused rättelse says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  // The server's question about a date after today (VOUCHER_NEEDS_CONFIRMATION):
  // "Bokför ändå" saves the same rättelse with the codes shown.
  const warningsAsk = useVoucherWarningsAsk((codes) => void handleSubmit(codes), isSubmitting)

  useEffect(() => {
    if (open) {
      setDescription(entry.description || '')
      setEntryDate(entry.entry_date?.slice(0, 10) || '')
    }
  }, [open, entry.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const descriptionChanged = description.trim() !== (entry.description || '')
  const dateChanged = entryDate !== (entry.entry_date?.slice(0, 10) || '')
  // A date moved across a momsperiod boundary changes the declarations on
  // both sides. Only a filed one is worth a line: the period the verifikat
  // lands in, else the one it leaves. Inside its own period nothing changes,
  // and that is known without asking.
  const dateMoved = dateChanged && ISO_DATE_RE.test(entryDate)
  const staysInOwnPeriod =
    !!filedVat && entryDate >= filedVat.period_start && entryDate <= filedVat.period_end
  const movedInto = useFiledVatPeriod(entryDate, open && dateMoved && !staysInOwnPeriod)
  const filedDateHint =
    !dateMoved || staysInOwnPeriod
      ? null
      : movedInto
        ? t('recordate_period_filed', { period: movedInto.tax_period, date: formatDate(movedInto.filed_on) })
        : filedVat
          ? t('correct_menu_period_filed', { period: filedVat.tax_period, date: formatDate(filedVat.filed_on) })
          : null
  const hasChange = (descriptionChanged && description.trim().length > 0) || (dateChanged && entryDate.length > 0)

  async function handleSubmit(acknowledgedWarnings?: string[]) {
    if (!hasChange) return
    setDialogFailure(null)
    setIsSubmitting(true)
    try {
      const payload: { description?: string; entry_date?: string; acknowledged_warnings?: string[] } = {}
      if (descriptionChanged && description.trim().length > 0) payload.description = description.trim()
      if (dateChanged && entryDate.length > 0) payload.entry_date = entryDate
      if (acknowledgedWarnings && acknowledgedWarnings.length > 0) payload.acknowledged_warnings = acknowledgedWarnings

      const res = await fetch(`/api/bookkeeping/journal-entries/${entry.id}/correct-metadata`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const result = await res.json()
      const warnings = voucherWarningsOfRefusal(result)
      if (warnings) {
        warningsAsk.ask(warnings)
        return
      }
      if (!res.ok) {
        const error = new Error('Failed to correct metadata') as Error & { body?: unknown; status?: number }
        error.body = result
        error.status = res.status
        throw error
      }
      toast({
        title: 'Verifikatet rättat',
        description: 'Ändringen har loggats i verifikatets rättelsehistorik.',
      })
      onOpenChange(false)
      onCorrected()
    } catch (err) {
      const anyErr = err as { body?: unknown; status?: number }
      setDialogFailure(`${'Kunde inte rätta verifikatet'}: ${getErrorMessage(anyErr.body ?? err, { context: 'journal_entry', statusCode: anyErr.status })}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm" onKeyDown={(e) => submitOnEnter(e, () => void handleSubmit(), hasChange && !isSubmitting)}>
        <DialogHeader>
          {/* Convention 7: the how-it-works copy lives behind the "?", not in
              the dialog flow. */}
          <div className="flex items-center gap-2">
            <DialogTitle>Ändra text eller datum</DialogTitle>
            <RattelseExplainer>
              <p>
                Verifikattexten och datumet kan rättas här utan
                ändringsverifikat.
              </p>
              <p>
                Varje rättelse loggas med vem och när, och det ursprungliga
                innehållet förblir synligt i verifikatets rättelsehistorik.
              </p>
              <p>
                Om månaden redan är momsdeklarerad kan en datumflytt påverka
                den inlämnade deklarationen.
              </p>
            </RattelseExplainer>
          </div>
          <DialogDescription>
            Datumet kan bara flyttas inom samma bokföringsperiod: använd
            &quot;Flytta till annat datum&quot; för att byta period.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="rattelse-description">Verifikattext</Label>
            <Input
              id="rattelse-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={500}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="rattelse-date">Datum</Label>
            <Input
              id="rattelse-date"
              type="date"
              value={entryDate}
              onChange={(e) => setEntryDate(e.target.value)}
              disabled={['storno', 'opening_balance', 'year_end'].includes(entry.source_type) || k3TransitionVoucher}
            />
            {['storno', 'opening_balance', 'year_end'].includes(entry.source_type) && (
              <p className="text-xs text-muted-foreground">
                Datumet på den här verifikattypen kan inte ändras.
              </p>
            )}
            {k3TransitionVoucher && (
              <p className="text-xs text-muted-foreground">{t('correct_metadata_date_k3_transition')}</p>
            )}
            {filedDateHint && <p className="text-xs text-muted-foreground">{filedDateHint}</p>}
          </div>
        </div>

        <DialogFooter>
          {dialogFailure ? (
            <DialogFailure>{dialogFailure}</DialogFailure>
          ) : (
            <DialogConsequence>{t('correct_metadata_consequence')}</DialogConsequence>
          )}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSubmitting}>
            Avbryt
          </Button>
          <Button onClick={() => handleSubmit()} disabled={!hasChange || isSubmitting}>
            {isSubmitting ? t('correcting') : 'Spara rättelse'}
          </Button>
        </DialogFooter>
      </DialogContent>

      {warningsAsk.dialog}
    </Dialog>
  )
}
