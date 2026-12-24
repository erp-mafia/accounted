'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { PlusIcon, SpinnerIcon } from '@/components/icons'

export interface ActivateAccountsDialogProps {
  open: boolean
  accountNumbers: string[]
  onConfirm: () => Promise<void> | void
  onCancel: () => void
  // Optional: invoked when the user wants to create a custom (non-BAS) account
  // for a number that isn't in the BAS catalogue. The host should close this
  // dialog and open AddAccountDialog prefilled with the number.
  onCreateUnknown?: (accountNumber: string) => void
  // Confirm button label. Defaults to the bookkeeping wording; non-booking
  // hosts (e.g. the article register) pass their own.
  confirmLabel?: string
}

interface BasLookupRow {
  account_number: string
  account_name: string | null
  known: boolean
  // Present since the lookup learned about the company's own chart: an account
  // that is in_chart but not is_active is being reactivated, not added.
  in_chart?: boolean
  is_active?: boolean
}

export function ActivateAccountsDialog({
  open,
  accountNumbers,
  onConfirm,
  onCancel,
  onCreateUnknown,
  confirmLabel,
}: ActivateAccountsDialogProps) {
  const [rows, setRows] = useState<BasLookupRow[]>([])
  const t = useTranslations('chart_of_accounts')
  const tCommon = useTranslations('common')
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open || accountNumbers.length === 0) return
    let cancelled = false
    setLoading(true)
    fetch(`/api/bookkeeping/accounts/bas-lookup?numbers=${encodeURIComponent(accountNumbers.join(','))}`)
      .then((r) => r.json())
      .then((body) => {
        if (cancelled) return
        setRows((body?.data as BasLookupRow[]) || [])
      })
      .catch(() => {
        if (cancelled) return
        setRows(
          accountNumbers.map((n) => ({
            account_number: n,
            account_name: null,
            known: false,
            in_chart: false,
            is_active: false,
          })),
        )
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, accountNumbers])

  const knownRows = rows.filter((r) => r.known)
  const unknownRows = rows.filter((r) => !r.known)
  // Disable confirm when any entered number isn't a valid BAS account: activating
  // only the knowns would leave the unknowns to fail again on retry.
  const canConfirm = knownRows.length > 0 && unknownRows.length === 0 && !submitting

  async function handleConfirm() {
    setSubmitting(true)
    try {
      await onConfirm()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('activate_title')}</DialogTitle>
          <DialogDescription>
            {knownRows.length > 0 ? t('activate_description') : t('activate_none')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2 text-sm">
          {loading && (
            <div className="flex items-center gap-2 text-muted-foreground">
              <SpinnerIcon className="h-4 w-4 animate-spin" />
              {t('activate_loading')}
            </div>
          )}

          {!loading && knownRows.length > 0 && (
            <ul className="divide-y-hairline">
              {knownRows.map((r) => (
                <li key={r.account_number} className="flex items-baseline gap-3 px-3 py-2">
                  <span className="font-mono text-foreground w-14 shrink-0">{r.account_number}</span>
                  <span className="truncate">{r.account_name}</span>
                  {r.in_chart && !r.is_active && (
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{t('activate_again')}</span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {!loading && unknownRows.length > 0 && (
            // Flat, as every block in a dialog (convention 13: no boxes inside).
            <div className="text-xs text-attn">
              <p className="font-medium">{t('activate_unknown_heading')}</p>
              <p className="mt-1 font-mono">{unknownRows.map((r) => r.account_number).join(', ')}</p>
              <p className="mt-1 text-attn/80">{t('activate_unknown_hint')}</p>
              {onCreateUnknown && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {unknownRows.map((r) => (
                    <Button
                      key={r.account_number}
                      type="button"
                      variant="outline"
                      onClick={() => onCreateUnknown(r.account_number)}
                    >
                      <PlusIcon className="h-4 w-4" />
                      {t.rich('activate_create', { number: r.account_number, mask: (chunks) => <span data-ph-mask="">{chunks}</span> })}
                    </Button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onCancel} disabled={submitting}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={handleConfirm} disabled={!canConfirm} loading={submitting}>
            {submitting ? (
              t('activating')
            ) : (
              <>
                <PlusIcon className="h-4 w-4" />
                {confirmLabel ?? t('activate_and_book')}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
