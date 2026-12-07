'use client'

import { useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { useViewerLock } from '@/components/ui/viewer-lock'
import ChangeAccountLedgerDialog from '@/components/accounts/ChangeAccountLedgerDialog'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { changeLedgerThrough } from '@/lib/cash-accounts/ledger-change-client'
import { isProviderBalanceLedger } from '@/lib/cash-accounts/provider-balance'
import { stripeRequest } from '../lib/settings-actions'
import type { StripeBalanceAccountView } from '../lib/balance-account-routes'

/**
 * Which account a Stripe account's balance books on, on its card: 1686 for
 * the company's first Stripe account unless the company keeps Stripe on an
 * account of its own (a number its earlier system used), a bank account of
 * its own in 1931-1959 for each further one. Byt konto opens the ledger
 * change every account has; it can be made before the first sync, so that
 * sync already reads the balance the chosen account carries.
 */
export function StripeBalanceAccountRow({
  connectionId,
  refreshKey,
  onChanged,
}: {
  connectionId: string
  /** Changes when any card's sync, backfill or change may have moved the numbers: the row reads again. */
  refreshKey?: string
  /** After this card's change: the other cards read again, a further account's planned number may be taken. */
  onChanged?: () => void
}) {
  const balanceAccountUrl = `/api/extensions/ext/stripe/balance-account?connection_id=${encodeURIComponent(connectionId)}`
  const t = useTranslations('settings_payments')
  const locale = useLocale() as ErrorLocale
  const { canWrite, lockedTitle } = useViewerLock()
  const [view, setView] = useState<StripeBalanceAccountView | null>(null)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)
  // Bumped after a change: the row reads the account again.
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let cancelled = false
    void stripeRequest<{ data?: StripeBalanceAccountView }>({ url: balanceAccountUrl, method: 'GET', locale }).then((result) => {
      if (cancelled) return
      if (result.ok && result.data?.data) {
        setView(result.data.data)
        setFailed(false)
      } else {
        setFailed(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [balanceAccountUrl, locale, reads, refreshKey])

  const account = view
    ? view.ledger_account
      ? [view.ledger_account, view.account_name].filter(Boolean).join(' ')
      : t('balance_account_no_free')
    : null
  const ledger = view?.ledger_account ?? null

  return (
    <div className="flex items-center justify-between gap-4 border-t-hairline pt-4">
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-sm font-medium">
          {t('balance_account_title')}
          <HelpPopover className="shrink-0">
            <p>{t('balance_account_help')}</p>
          </HelpPopover>
        </p>
        {(account || failed) && (
          <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums" data-ph-mask="">
            {account ?? t('balance_account_unreadable')}
          </p>
        )}
      </div>
      <Button
        variant="outline"
        className="shrink-0"
        onClick={() => setOpen(true)}
        disabled={!ledger || !canWrite}
        title={lockedTitle}
      >
        {t('balance_account_change')}
      </Button>
      <ChangeAccountLedgerDialog
        account={open && view && ledger ? { id: view.cash_account_id ?? `stripe-balance-${connectionId}`, label: t('balance_account_label'), ledger } : null}
        onClose={() => setOpen(false)}
        onChanged={() => {
          setReads((n) => n + 1)
          onChanged?.()
        }}
        range={{ allows: isProviderBalanceLedger, hint: t('balance_account_range') }}
        change={(toLedger, options) => changeLedgerThrough(balanceAccountUrl, toLedger, options)}
      />
    </div>
  )
}
