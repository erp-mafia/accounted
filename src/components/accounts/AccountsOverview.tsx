'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { DefEmpty } from '@/components/ui/detail-section'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useCompany } from '@/contexts/CompanyContext'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ArrowPathIcon, EllipsisHorizontalIcon } from '@/components/icons'
import { RemoveCashAccountDialog } from '@/components/settings/RemoveCashAccountDialog'
import ChangeAccountLedgerDialog, { type LedgerChangeAccountRow } from '@/components/accounts/ChangeAccountLedgerDialog'
import RenameAccountDialog from './RenameAccountDialog'
import ConnectFetchAccountDialog from './ConnectFetchAccountDialog'
import { useFetchBanksEnabled } from '@/lib/hooks/use-fetch-banks-enabled'
import { BankFetchSyncDialog, FileSyncDialog } from '@/components/banking/BankFetchSync'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import { useBankSync } from '@/components/transactions/BankSyncNowButton'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountFetchBank, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { BookedBalanceMark, compareBooked, UnbookedBalanceLine } from '@/components/common/BookedBalanceMark'
import { AccountLogo } from '@/components/reconciliation/ReconciliationRail'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { reconciliationHref } from '@/lib/reconciliation/account-links'
import { parseAccountKey, type ReconciliationAccount } from '@/lib/reconciliation/schemas'

async function fetchAccounts(url: string): Promise<ReconciliationAccount[]> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as { data?: { accounts?: ReconciliationAccount[] } }
  return json.data?.accounts ?? []
}

const COLUMNS = 7

/**
 * Konton: the one list of every account with an outside truth (product
 * decision 2026-10-18 merged the Översikt and Avstämning lists, which read
 * the same accounts from the same route). Bank accounts and the skattekonto
 * first, the balance accounts without a feed folded under their own group so
 * the bank rows stay in view. Each row says when the account was last read,
 * through which date it is signed off, how many rows still need a look, what
 * is unexplained and the balance the outside last reported; the row opens the
 * account's reconciliation. The mark in front of the name says where the
 * money comes from, so there is no source column.
 *
 * The route is read without a window, so the counts and the unexplained
 * difference cover 1 January to today: the service default the v1 API and
 * the MCP resource share, so the list says what an agent sees.
 *
 * A bank row carries "Ta bort konto" (PH 222): the dialog asks removal's dry
 * run and, when the rows must stay, offers to archive the account instead.
 * One no bank connection holds also carries "Byt bokföringskonto"; a synced
 * one has it on its connection under Inställningar > Kopplingar.
 */
export default function AccountsOverview({ autorun = false }: { autorun?: boolean }) {
  const t = useTranslations('accounts_v2')
  const { canWrite } = useViewerLock()
  // A bank account's name and enabled state are payee details: owner/admin only, as the server enforces.
  const { role } = useCompany()
  const canManage = canWrite && (role === 'owner' || role === 'admin')
  const tCommon = useTranslations('common')
  const tRec = useTranslations('reconciliation')
  const tParm = useTranslations('bokslutsbilagor')
  const tRemove = useTranslations('settings_voucher_series')
  const tLedger = useTranslations('bank_ledger_change')
  const router = useRouter()
  const { toast } = useToast()
  const errorLocale = useLocale() === 'en' ? 'en' : 'sv'
  const { data, isLoading, error, mutate } = useSWR<ReconciliationAccount[]>('/api/reconciliation/accounts?include_archived=true&include_unbooked=true', fetchAccounts)
  const [manualOpen, setManualOpen] = useState(false)
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null)
  const [changing, setChanging] = useState<LedgerChangeAccountRow | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [syncing, setSyncing] = useState<FetchAccountRef | null>(null)
  const [connecting, setConnecting] = useState<{ id: string; name: string } | null>(null)
  const [fileSyncing, setFileSyncing] = useState<{ id: string; name: string } | null>(null)
  // Synka: a bank connection syncs at once, an Avanza/Northmill account through BankID, any other
  // bank account from a statement file.
  const { syncAll, isBusy: psd2Busy } = useBankSync()
  const { cashAccounts } = useCashAccounts()
  const fetchEnabled = useFetchBanksEnabled(canManage)
  const fetchBankOf = (id: string) => {
    const account = cashAccounts.find((a) => a.id === id)
    return account ? cashAccountFetchBank(account) : null
  }
  const isBankAccount = (id: string) => cashAccounts.find((c) => c.id === id)?.kind !== 'card'
  // "Koppla": a plain bank account (no bank connection, no fetch) can be tied to Avanza/Northmill.
  const canConnect = (a: ReconciliationAccount, id: string) =>
    fetchEnabled && canManage && a.source.type !== 'psd2' && !fetchBankOf(id) && cashAccounts.some((c) => c.id === id && c.kind !== 'card')
  const sync = (a: ReconciliationAccount, id: string) => {
    const bank = fetchBankOf(id)
    if (bank) setSyncing({ id, name: a.name, bank })
    else if (a.source.type === 'psd2') void syncAll().then(() => mutate())
    else setFileSyncing({ id, name: a.name })
  }
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [reactivating, setReactivating] = useState<string | null>(null)
  const accounts = data ?? []
  // A reconnect duplicate stays listed, muted with its marker: it may still
  // hold rows nobody linked.
  const fed = accounts.filter((a) => a.kind !== 'manual' && !a.archived)
  const manual = accounts.filter((a) => a.kind === 'manual')
  // Archived bank accounts: folded at the end, each can be turned back on.
  const archived = accounts.filter((a) => a.archived)
  // Pickers read the cash accounts from the reference data: a change here reaches them too.
  const refresh = () => {
    refreshAccountLists()
    return mutate()
  }

  const reactivate = async (a: ReconciliationAccount) => {
    const key = parseAccountKey(a.account_key)
    if (key?.kind !== 'bank') return
    // A live bank connection still holds it: the connection's account selection turns it back on (the
    // server refuses a PATCH for it, CASH_ACCOUNT_ENABLED_BANK_MANAGED). One left on a revoked
    // connection is not bank_connected and is turned on here.
    if (a.bank_connected) {
      router.push('/settings/banking')
      return
    }
    setReactivating(a.account_key)
    // A failure is said, and the menu stays there to try again; the list refreshes only on success.
    try {
      const res = await fetch(`/api/cash-accounts/${key.cashAccountId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      })
      if (res.ok) await refresh()
      else {
        const body = await res.json().catch(() => null)
        toast({ title: t('reactivate_failed'), description: getErrorMessage(body, { statusCode: res.status, locale: errorLocale }), variant: 'destructive' })
      }
    } catch (err) {
      toast({ title: t('reactivate_failed'), description: getErrorMessage(err, { locale: errorLocale }), variant: 'destructive' })
    } finally {
      setReactivating(null)
    }
  }
  // The ledger account's balance in the books and the bank rows the account keeps (left out when
  // the count could not be read).
  const archivedSummary = (a: ReconciliationAccount) => [
    a.booked_balance != null ? t('archived_booked', { amount: formatRowAmount(a.booked_balance, a.currency) }) : null,
    a.transaction_count != null ? t('archived_rows', { count: a.transaction_count }) : null,
  ].filter(Boolean).join(' · ')
  // An archived account's rows are kept: the row opens them on Transaktioner.
  const archivedHref = (a: ReconciliationAccount) => {
    const key = parseAccountKey(a.account_key)
    return key?.kind === 'bank' ? `/transactions?source=${encodeURIComponent(`acct:${key.cashAccountId}`)}&view=history` : null
  }
  const archivedRow = (a: ReconciliationAccount) => {
    const key = parseAccountKey(a.account_key)
    const cashAccountId = key?.kind === 'bank' ? key.cashAccountId : null
    const href = archivedHref(a)
    const identity = <>
      <AccountLogo account={a} className="h-7 w-7 text-xs" />
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="truncate font-medium" data-ph-mask>{a.name}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          <span data-ph-mask>{a.account_number}</span> · {t('archived_label')}
        </span>
      </span>
    </>
    return (
      <tr
        key={a.account_key}
        className="cursor-pointer opacity-80 transition-colors hover:bg-secondary/35 hover:opacity-100"
        onClick={() => { if (href) router.push(href) }}
      >
        <td className={cn(TD_CLASS, 'max-w-0 !pl-0')}>
          {/* The name is the keyboard's way to the rows, as on an active row; the row click is the pointer's. */}
          {href
            ? <Link href={href} onClick={(e) => e.stopPropagation()} className="flex items-center gap-3">{identity}</Link>
            : <span className="flex items-center gap-3">{identity}</span>}
        </td>
        <td colSpan={4} className={cn(TD_CLASS, 'hidden sm:table-cell')} />
        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground')} data-ph-mask>
          {archivedSummary(a)}
        </td>
        <td className={cn(TD_CLASS, 'w-0 !pr-0')} onClick={(e) => e.stopPropagation()}>
          {cashAccountId && canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t('row_more', { account: a.name })} loading={reactivating === a.account_key}>
                  <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => void reactivate(a)}>
                  {a.bank_connected ? t('reactivate_via_connection') : t('reactivate_short')}
                </DropdownMenuItem>
                {/* Without bank rows the account can go entirely (the books keep its ledger account).
                    An unread count offers nothing. */}
                {a.transaction_count === 0 && (
                  <DropdownMenuItem onSelect={() => setRemoving({ id: cashAccountId, label: a.name })}>
                    {tRemove('remove_confirm_action')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </td>
      </tr>
    )
  }

  /** The balance against the books: ✓ when they agree, else the booked amount. */
  const bookedMark = (a: ReconciliationAccount) => {
    const comparison = compareBooked(a.balance, a.booked_balance, (n) => formatRowAmount(n, a.currency))
    return comparison ? <BookedBalanceMark comparison={comparison} /> : null
  }

  // "Senast läst": when the outside last reported the balance, else when the
  // feed last delivered; the status as_of is the moment the row was computed
  // and says nothing about the feed.
  const lastReadFor = (a: ReconciliationAccount) => (a.kind === 'manual' ? null : (a.balance_at ?? a.source.synced_at))
  const toReview = (a: ReconciliationAccount) => {
    const c = a.status?.open_counts
    return c ? c.proposed + c.unmatched_external + c.unmatched_ledger : 0
  }

  const renderRow = (a: ReconciliationAccount) => {
    const review = toReview(a)
    const lastRead = lastReadFor(a)
    const unexplained = a.status?.unexplained_difference ?? null
    // Green only when the account is reconciled: a zero with open rows is
    // not settled, just not yet explained.
    const tone =
      unexplained == null
        ? ''
        : a.status?.state === 'reconciled'
          ? 'text-success'
          : Math.abs(unexplained) >= 0.005
            ? 'text-warning'
            : ''
    const href = reconciliationHref(a, { autorun })
    const key = parseAccountKey(a.account_key)
    const cashAccountId = key?.kind === 'bank' ? key.cashAccountId : null
    return (
      <tr
        key={a.account_key}
        className={cn('group cursor-pointer transition-colors duration-150 hover:bg-secondary/35', a.superseded_by && 'opacity-60')}
        onClick={() => router.push(href)}
      >
        {/* max-w-0: the name takes the width the other columns leave and
            truncates past it, instead of pushing Saldo off a phone's edge. */}
        <td className={cn(TD_CLASS, 'max-w-0 !pl-0')}>
          <Link href={href} onClick={(e) => e.stopPropagation()} className="flex items-center gap-3">
            <AccountLogo account={a} className="h-7 w-7 text-xs" />
            {/* One line (convention 4): number, currency and the superseded
                marker ride muted beside the name; the source stays in the tooltip. */}
            <span className="flex min-w-0 items-baseline gap-2" title={t(`source_${a.source.type}`)}>
              <span className="truncate font-medium" data-ph-mask>
                {a.name}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                <span data-ph-mask>{a.account_number}</span>
                {a.currency !== 'SEK' ? ` · ${a.currency}` : ''}
                {a.superseded_by ? ` · ${tRec('rail_superseded')}` : ''}
              </span>
            </span>
          </Link>
        </td>
        {/* On a phone (below sm) the row is the account and its balance:
            the dates, the open rows and Oförklarat are in the account's
            reconciliation, which the row opens. */}
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap date-figures text-muted-foreground sm:table-cell')}>
          {lastRead ? formatDate(lastRead) : <DefEmpty />}
        </td>
        {/* Normal states are muted text (convention 5): a date, or never. */}
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap date-figures text-muted-foreground sm:table-cell')}>
          {a.signed_off_through ? formatDate(a.signed_off_through) : tRec('v2_never')}
        </td>
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground sm:table-cell')} data-ph-mask>
          {review > 0 ? tRec('v2_rows_open', { count: review }) : <DefEmpty />}
        </td>
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums sm:table-cell', tone)} data-ph-mask>
          {unexplained == null ? <DefEmpty /> : formatRowAmount(unexplained, a.currency)}
        </td>
        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')} data-ph-mask>
          <span className="inline-flex items-center justify-end gap-1.5">
            {a.balance != null ? formatRowAmount(a.balance, a.currency) : <DefEmpty />}
            {bookedMark(a)}
          </span>
          <UnbookedBalanceLine
            balance={a.balance}
            booked={a.booked_balance}
            withUnbooked={a.balance_with_unbooked}
            format={(n) => formatRowAmount(n, a.currency)}
          />
        </td>
        <td className={cn(TD_CLASS, 'w-0 !pr-0')} onClick={(e) => e.stopPropagation()}>
          <span className="flex items-center justify-end gap-0.5">
          {cashAccountId && canWrite && (fetchBankOf(cashAccountId) || a.source.type === 'psd2' || isBankAccount(cashAccountId)) && (
            <Button
              variant="ghost"
              size="icon"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t('sync_account', { account: a.name })}
              title={t('sync_account', { account: a.name })}
              disabled={a.source.type === 'psd2' && psd2Busy}
              onClick={() => sync(a, cashAccountId)}
            >
              <ArrowPathIcon className={cn('h-4 w-4', a.source.type === 'psd2' && psd2Busy && 'animate-spin')} />
            </Button>
          )}
          {cashAccountId && canWrite && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t('row_more', { account: a.name })}>
                  <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {/* The name is a payee detail: the endpoint takes it only on a bank account (1920-1999),
                    never on a clearing account such as Stripe's. */}
                {canManage && isBankCashAccount({ ledger_account: a.account_number }) && (
                  <DropdownMenuItem onSelect={() => setRenaming({ id: cashAccountId, name: a.name })}>
                    {t('rename_short')}
                  </DropdownMenuItem>
                )}
                {canConnect(a, cashAccountId) && (
                  <DropdownMenuItem onSelect={() => setConnecting({ id: cashAccountId, name: a.name })}>
                    {t('connect_short')}
                  </DropdownMenuItem>
                )}
                {a.source.type !== 'psd2' && isBankCashAccount({ ledger_account: a.account_number }) && (
                  <DropdownMenuItem onSelect={() => setChanging({ id: cashAccountId, label: a.name, ledger: a.account_number })}>
                    {tLedger('change_title')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => setRemoving({ id: cashAccountId, label: a.name })}>
                  {tRemove('remove_confirm_action')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          </span>
        </td>
      </tr>
    )
  }

  return (
    <div className="stagger-enter">
      {/* A failed refresh keeps the rows under one line (Stil v3 states). */}
      {error && data && (
        <AttnLine className="mb-3" action={{ label: tCommon('retry'), onClick: () => void mutate() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}
      {/* Bleeds exactly the panel padding (MainContainer px-4 md:px-6) less the
          8px list bleed: a wider bleed overshot a phone's 16px gutter and
          scrolled the page sideways. */}
      <div className="-mx-4 overflow-x-auto px-2 md:-mx-6 md:px-4">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, '!pl-0 w-full')}>{t('th_account')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_synced')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_signed_off')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_review')}</th>
              <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>{tRec('v2_th_unexplained')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('th_balance')}</th>
              {/* The row menu's width, before there is a row: without it every
                  column moved left by a button when the accounts landed. */}
              <th className={cn(TH_CLASS, '!pr-0')} aria-hidden>
                {canWrite && <span className="block w-7 pointer-coarse:w-10" />}
              </th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              // animate-late: LateReveal's hold-back on the row itself, so a
              // fast load never flashes the skeleton rows.
              [1, 2].map((i) => (
                <tr key={i} aria-busy className="animate-late">
                  <td colSpan={COLUMNS} className={cn(TD_CLASS, '!pl-0')}>
                    <span className="flex items-center gap-3">
                      <Skeleton className="h-7 w-7 shrink-0" />
                      <Skeleton className="h-4 w-48" />
                    </span>
                  </td>
                </tr>
              ))
            ) : error && !data ? (
              <tr>
                <td colSpan={COLUMNS} className="!pl-0">
                  <LoadError title={t('load_failed')} onRetry={() => void mutate()} />
                </td>
              </tr>
            ) : (
              <>
                {fed.length === 0 ? (
                  <tr>
                    <td colSpan={COLUMNS} className={cn(TD_CLASS, '!pl-0 py-8 text-muted-foreground')}>
                      {t('empty')}{' '}
                      <Link href="/settings/banking" className="underline underline-offset-2">
                        {t('connect_bank')}
                      </Link>
                    </td>
                  </tr>
                ) : (
                  fed.map(renderRow)
                )}
                {manual.length > 0 && (
                  <Fragment>
                    <tr className="bg-muted/30">
                      <td colSpan={COLUMNS} className="px-0 py-2 text-xs font-semibold text-muted-foreground">
                        <span className="flex items-center gap-3">
                          <span>
                            {tRec('rail_group_manual')}
                            <span className="ml-1.5 font-normal tabular-nums text-muted-foreground" data-ph-mask>
                              {manual.length}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setManualOpen((v) => !v)}
                            aria-expanded={manualOpen}
                            className="normal-case tracking-normal text-xs font-normal text-muted-foreground underline decoration-foreground/25 underline-offset-2 hover:text-foreground"
                          >
                            {manualOpen ? tRec('v2_hide_manual') : tRec('v2_show_manual', { count: manual.length })}
                          </button>
                        </span>
                      </td>
                    </tr>
                    {manualOpen && manual.map(renderRow)}
                  </Fragment>
                )}
                {archived.length > 0 && (
                  <Fragment>
                    <tr className="bg-muted/30">
                      <td colSpan={COLUMNS} className="px-0 py-2 text-xs font-semibold text-muted-foreground">
                        <span className="flex items-center gap-3">
                          <span>
                            {t('archived_group')}
                            <span className="ml-1.5 font-normal tabular-nums text-muted-foreground" data-ph-mask>
                              {archived.length}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setArchivedOpen((v) => !v)}
                            aria-expanded={archivedOpen}
                            className="normal-case tracking-normal text-xs font-normal text-muted-foreground underline decoration-foreground/25 underline-offset-2 hover:text-foreground"
                          >
                            {archivedOpen ? t('archived_hide') : t('archived_show', { count: archived.length })}
                          </button>
                        </span>
                      </td>
                    </tr>
                    {archivedOpen && archived.map(archivedRow)}
                  </Fragment>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
      <RemoveCashAccountDialog account={removing} onClose={() => setRemoving(null)} onRemoved={() => refresh()} />
      <ChangeAccountLedgerDialog account={changing} onClose={() => setChanging(null)} onChanged={() => mutate()} />
      <RenameAccountDialog account={renaming} onClose={() => setRenaming(null)} onRenamed={() => void mutate()} />
      <BankFetchSyncDialog account={syncing} onClose={() => setSyncing(null)} onSynced={() => void mutate()} />
      <FileSyncDialog account={fileSyncing} onClose={() => setFileSyncing(null)} onSynced={() => void mutate()} />
      <ConnectFetchAccountDialog account={connecting} onClose={() => setConnecting(null)} onConnected={() => void mutate()} />
      {/* The binder the reconciliations feed, the way there the Avstämning list carried. */}
      {!isLoading && !error && accounts.length > 0 && (
        <Link href="/reports/bokslutsbilagor" className={cn(QUIET_LINK_CLASS, 'mt-4 inline-block')}>
          {tParm('open_parm')}
        </Link>
      )}
    </div>
  )
}
