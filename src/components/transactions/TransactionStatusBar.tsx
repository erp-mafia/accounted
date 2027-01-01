'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowPathIcon, PlusIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { SplitButton, type SplitButtonOption } from '@/components/ui/split-button'
import { HelpPopover } from '@/components/ui/help-popover'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useBankSync } from '@/components/transactions/BankSyncNowButton'
import { useAgeFormatter } from '@/components/transactions/BankSyncStatusChip'
import type { FetchAccountRef } from '@/lib/cash-accounts/labels'

interface TransactionStatusBarProps {
  children?: ReactNode
  onOpenCreateDialog: () => void
  /** Avanza/Northmill accounts in view: each syncs through BankID. */
  fetchAccounts?: FetchAccountRef[]
  onSyncAccount?: (account: FetchAccountRef) => void
  /** Bank accounts in view without a connection: each syncs from a statement file. */
  fileAccounts?: Array<{ id: string; name: string }>
  onSyncFile?: (account: { id: string; name: string }) => void
  /** The bank connection (PSD2) has accounts in view: all sources, or a connected account chosen. */
  connectedInView?: boolean
}

type SyncTarget = { kind: 'psd2' } | { kind: 'fetch'; account: FetchAccountRef } | { kind: 'file'; account: { id: string; name: string } }

/**
 * Page header (V7 Pengar, Bankrader): the title and one split button, as on Fakturor: its face is
 * "Ny transaktion" and its caret lists a sync for each thing in view (the bank connection, each
 * BankID account, each account synced from a statement file). Bank files are imported under
 * Import, not here.
 */
export default function TransactionStatusBar({
  onOpenCreateDialog,
  children,
  fetchAccounts = [],
  onSyncAccount,
  fileAccounts = [],
  onSyncFile,
  connectedInView = true,
}: TransactionStatusBarProps) {
  const { canWrite } = useCanWrite()
  const t = useTranslations('transactions')
  const tSync = useTranslations('bank_sync_fetch')
  const { connections, hasBankSync, syncAll, lastSyncedAt, isBusy } = useBankSync()
  const formatAge = useAgeFormatter()

  // The bank connection syncs only once a bank is actually connected and the plan includes PSD2
  // sync; for a connected company without the plan the footer status chip carries the upgrade link.
  const psd2 = hasBankSync && (connections?.length ?? 0) > 0 && connectedInView
  const targets: SyncTarget[] = [
    ...(psd2 ? [{ kind: 'psd2' } as const] : []),
    ...fetchAccounts.map((account) => ({ kind: 'fetch', account }) as const),
    ...fileAccounts.map((account) => ({ kind: 'file', account }) as const),
  ]

  const run = (target: SyncTarget) => {
    if (target.kind === 'psd2') void syncAll()
    else if (target.kind === 'file') onSyncFile?.(target.account)
    else onSyncAccount?.(target.account)
  }

  const options: SplitButtonOption[] = [
    {
      key: 'new',
      label: t('action_new_transaction'),
      icon: PlusIcon,
      disabled: !canWrite,
      disabledTitle: t('viewer_disabled_tooltip'),
      onSelect: onOpenCreateDialog,
    },
    ...targets.map((target): SplitButtonOption => ({
      key: target.kind === 'psd2' ? 'sync:psd2' : `sync:${target.account.id}`,
      label: target.kind === 'psd2'
        ? t('sync_connected_banks')
        : target.kind === 'file'
          ? tSync('sync_file', { account: target.account.name })
          : tSync('sync_account', { account: target.account.name }),
      icon: ArrowPathIcon,
      description: target.kind === 'psd2'
        ? (lastSyncedAt ? t('create_synka_desc_last', { age: formatAge(lastSyncedAt) }) : t('create_synka_desc'))
        : target.kind === 'file' ? tSync('sync_file_desc') : tSync('sync_account_desc'),
      disabled: !canWrite,
      disabledTitle: t('viewer_disabled_tooltip'),
      busy: target.kind === 'psd2' && isBusy,
      onSelect: () => run(target),
    })),
  ]

  return (
    <>
      <PageHeader
        title={t('page_title')}
        // What the three balances in the source picker mean (its rows only name them).
        help={
          <HelpPopover>
            <p>{t('help_balances_intro')}</p>
            <p className="mt-2">{t('help_balances_booked')}</p>
            <p className="mt-2">{t('help_balances_own')}</p>
            <p className="mt-2">{t('help_balances_synced')}</p>
          </HelpPopover>
        }
        action={<>
        {children}
        {/* The face stays "Ny transaktion": a sync is picked from the caret each time. */}
        {targets.length > 0 ? (
          <SplitButton options={options} keepPrimary />
        ) : (
          <Button
            size="toolbar"
            disabled={!canWrite}
            title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            onClick={onOpenCreateDialog}
          >
            <PlusIcon className="h-4 w-4" />
            {t('action_new_transaction')}
          </Button>
        )}
      </>} />
    </>
  )
}
