'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { RemoveCashAccountDialog } from '@/components/settings/RemoveCashAccountDialog'
import { cashAccountLabel, useBankAccountActions } from '@/components/accounts/use-bank-account-actions'
import { useCompany } from '@/contexts/CompanyContext'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { isHeldByBank } from '@/lib/cash-accounts/held-by-bank'
import type { CashAccount } from '@/types'

/**
 * Avstängda bankkonton, under the list of Konton och saldo: the way back the
 * archive dialog promises ("Kontot kan slås på igen under Pengar → Konton
 * och saldo"). Every switched-off account no bank connection holds, also one
 * left on a revoked connection, with Aktivera and Ta bort. A
 * connection-held one is turned on from its connection's account choice.
 * Owner or admin only, the same gate as the server.
 */
export function SwitchedOffBankAccounts({ onChanged }: { onChanged?: () => unknown }) {
  const t = useTranslations('settings_voucher_series')
  const { role } = useCompany()
  const canManageAccounts = role === 'owner' || role === 'admin'
  const { cashAccounts, refresh } = useCashAccounts()
  const switchedOff = useMemo(() => cashAccounts.filter((a) => !a.enabled && !isHeldByBank(a)), [cashAccounts])
  const changed = async () => {
    await Promise.all([refresh(), onChanged?.()])
  }
  const { savingId, setEnabled } = useBankAccountActions(changed)
  const [removeTarget, setRemoveTarget] = useState<CashAccount | null>(null)

  if (!canManageAccounts || switchedOff.length === 0) return null

  return (
    <DetailSection
      className="mt-8"
      kicker={t('per_account_disabled_heading')}
      help={<HelpPopover>{t('per_account_disabled_help')}</HelpPopover>}
    >
      <ul>
        {switchedOff.map((account) => (
          <li key={account.id} className="group flex min-h-11 items-center gap-3 border-b-hairline text-[13px]">
            <span className="min-w-0 flex-1 truncate" data-ph-mask="">
              {cashAccountLabel(account)}
            </span>
            <Button
              type="button"
              variant="row"
              onClick={() => void setEnabled(account, true)}
              disabled={savingId === account.id}
              aria-label={t('per_account_enable_aria', { account: cashAccountLabel(account) })}
            >
              {t('per_account_enable_label')}
            </Button>
            <Button
              type="button"
              variant="row"
              onClick={() => setRemoveTarget(account)}
              disabled={savingId === account.id}
              aria-label={t('per_account_remove_aria', { account: cashAccountLabel(account) })}
            >
              {t('per_account_remove')}
            </Button>
          </li>
        ))}
      </ul>
      <RemoveCashAccountDialog
        account={removeTarget ? { id: removeTarget.id, label: cashAccountLabel(removeTarget) } : null}
        onClose={() => setRemoveTarget(null)}
        onRemoved={changed}
      />
    </DetailSection>
  )
}
