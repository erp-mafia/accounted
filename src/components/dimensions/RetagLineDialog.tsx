'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { AccountNumber } from '@/components/ui/account-number'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { formatCurrency } from '@/lib/utils'

export interface RetagLine {
  id: string
  account_number: string
  line_description: string | null
  debit_amount: number
  credit_amount: number
  dimensions?: Record<string, string> | null
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  line: RetagLine | null
  /** Fired after a successful retag so the host refetches the entry. */
  onRetagged: () => void
}

/**
 * Tier-2 retro-tagging on a posted voucher line (dimensions plan PR6).
 * Edits ONLY the dimension tags via the audited retag RPC; the verifikat
 * itself is untouchable. Dims other than 1/6 pass through unedited (same
 * merge semantics as the voucher editor). Hardcoded Swedish: voucher
 * detail is a stays-Swedish surface.
 */
export default function RetagLineDialog({ open, onOpenChange, line, onRetagged }: Props) {
  const { toast } = useToast()
  const t = useTranslations('dimensions')
  const tCommon = useTranslations('common')
  const [dims, setDims] = useState<Record<string, string>>({})
  const [reason, setReason] = useState('')
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (open && line) {
      setDims({ ...(line.dimensions ?? {}) })
      setReason('')
      setError(null)
    }
  }, [open, line])

  if (!line) return null

  const amount = Number(line.debit_amount) > 0 ? Number(line.debit_amount) : Number(line.credit_amount)
  const side = Number(line.debit_amount) > 0 ? t('retag_debit') : t('retag_credit')

  const handleChange = (dimNo: string, code: string | null) => {
    setDims((prev) => {
      const next = { ...prev }
      if (code) next[dimNo] = code
      else delete next[dimNo]
      return next
    })
  }

  const handleSave = async () => {
    setIsSaving(true)
    setError(null)
    try {
      const res = await fetch(`/api/bookkeeping/journal-entry-lines/${line.id}/retag`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dimensions: dims, reason }),
      })
      const payload = await res.json()
      if (!res.ok) {
        setError(getErrorMessage(payload, { fallback: t('retag_failed') }))
        return
      }
      if (payload.data?.changed === false) {
        toast({ title: t('retag_unchanged_title'), description: t('retag_unchanged_description') })
      } else {
        toast({ title: t('retag_done_title'), description: t('retag_done_description') })
      }
      onOpenChange(false)
      onRetagged()
    } catch {
      setError(t('retag_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  const reasonValid = reason.trim().length >= 3

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('retag_title')}</DialogTitle>
          <DialogDescription>{t('retag_description')}</DialogDescription>
        </DialogHeader>

        {/* A flat block, not a box inside the dialog (convention 13). */}
        <div className="text-sm">
          <AccountNumber number={line.account_number} showName />
          <div className="mt-1 flex items-center justify-between text-muted-foreground">
            <span className="truncate">{line.line_description || '-'}</span>
            <span className="tabular-nums shrink-0 ml-3">
              {formatCurrency(amount)} {side}
            </span>
          </div>
        </div>

        <LineDimensionFields dimensions={dims} onChange={handleChange} />

        <div className="space-y-2">
          <Label htmlFor="retag-reason">{t('retag_reason')}</Label>
          <Input
            id="retag-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t('retag_reason_placeholder')}
            maxLength={500}
          />
        </div>


        <DialogFooter>
          {error && <DialogFailure>{error}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isSaving}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={handleSave} disabled={!reasonValid} loading={isSaving}>
            {t('retag_save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
