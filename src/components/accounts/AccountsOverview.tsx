'use client'

import { Fragment, useMemo, useState } from 'react'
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
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ArrowPathIcon, EllipsisHorizontalIcon } from '@/components/icons'
import ConnectFetchAccountDialog from './ConnectFetchAccountDialog'
import { useFetchBanksEnabled } from '@/lib/hooks/use-fetch-banks-enabled'
import { BankFetchSyncDialog, FileSyncDialog } from '@/components/banking/BankFetchSync'
import { useBankSync } from '@/components/transactions/BankSyncNowButton'
import { cashAccountFetchBank, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { RemoveCashAccountDialog } from '@/components/settings/RemoveCashAccountDialog'
import ChangeAccountLedgerDialog, { type LedgerChangeAccountRow } from '@/components/accounts/ChangeAccountLedgerDialog'
import { RenameCashAccountDialog } from '@/components/accounts/RenameCashAccountDialog'
import { CardNumbersDialog } from '@/components/accounts/CardNumbersDialog'
import { Badge } from '@/components/ui/badge'
import { SwitchedOffBankAccounts } from '@/components/accounts/SwitchedOffBankAccounts'
import { cashAccountLabel, useBankAccountActions } from '@/components/accounts/use-bank-account-actions'
import { BookedBalanceMark, compareBooked, UnbookedBalanceLine } from '@/components/common/BookedBalanceMark'
import { AccountLogo } from '@/components/reconciliation/ReconciliationRail'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { isHeldByBank } from '@/lib/cash-accounts/held-by-bank'
import { primaryIneligibleReason } from '@/lib/cash-accounts/primary'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { useCompany } from '@/contexts/CompanyContext'
import type { CashAccount } from '@/types'
import { reconciliationHref } from '@/lib/reconciliation/account-links'
import { parseAccountKey, type ReconciliationAccount, type ReconciliationFailedRead } from '@/lib/reconciliation/schemas'
import type { ReconciliationDue } from '@/lib/worklist/categories'

interface AccountList {
  accounts: ReconciliationAccount[]
  /** What Hem's "Konton att stämma av" counts, by the same read (lib/worklist/categories.ts). */
  due: ReconciliationDue | null
  /** What could not be read, so what the list does not hold; `due` when it is not known which accounts are due. */
  failed_reads: Array<ReconciliationFailedRead | 'due'>
}

async function fetchAccounts(url: string): Promise<AccountList> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as { data?: Partial<AccountList> }
  return { accounts: json.data?.accounts ?? [], due: json.data?.due ?? null, failed_reads: json.data?.failed_reads ?? [] }
}

const COLUMNS = 7

// The list's own width (its @container) from which the dates, the open rows
// and Oförklarat have room beside the name and Saldo. The list's width, not
// the window's: with both side menus open a laptop's window is wide and the
// list is not, and the dates were printed over the account number.
const DETAIL_COLUMN_CLASS = 'hidden @min-[720px]:table-cell'

/**
 * Konton: the one list of every account with an outside truth (product
 * decision 2026-10-18 merged the Översikt and Avstämning lists, which read
 * the same accounts from the same route). Bank accounts and the skattekonto
 * first, the balance accounts without a feed folded under their own group so
 * the bank rows stay in view. Each row says when the account was last read,
 * through which date it is signed off, how many rows still need a look, what
 * is unexplained and the balance the outside last reported; the row opens the
 * account's reconciliation. The accounts Hem's "Konton att stämma av" counts
 * are named above the table with the date they should be signed off through,
 * and carry the amber chip in their row. The mark in front of the name says
 * where the money comes from, so there is no source column. What could not be
 * read is named above the table and says "okänt" in its row, never a dash or
 * "aldrig".
 *
 * The route is read without a window, so the counts and the unexplained
 * difference cover 1 January to today: the service default the v1 API and
 * the MCP resource share, so the list says what an agent sees.
 *
 * This is the one home of a bank account itself (where it is created by a
 * bank connection, a card or a currency account, and where it is named,
 * moved to another ledger account, made primary, switched off or removed);
 * the settings pages only pick among the accounts for their own purpose and
 * link here. A bank row carries "Ta bort konto" (PH 222): the dialog asks
 * removal's dry run and, when the rows must stay, offers to archive the
 * account instead. One no bank connection holds also carries "Byt
 * bokföringskonto"; a synced one has it on its connection under
 * Inställningar > Källor. For an owner or admin a bank row also carries
 * Byt namn, Kortnummer (a company card's row too), Gör primärt and Stäng av konto (never for the primary, nor for
 * an account a connection holds), and the switched-off accounts are listed
 * under the table with the way to turn them back on.
 */
export default function AccountsOverview({ autorun = false }: { autorun?: boolean }) {
  const t = useTranslations('accounts_v2')
  const { canWrite } = useViewerLock()
  const tCommon = useTranslations('common')
  const tRec = useTranslations('reconciliation')
  const tParm = useTranslations('bokslutsbilagor')
  const tRemove = useTranslations('settings_voucher_series')
  const tLedger = useTranslations('bank_ledger_change')
  const locale = useLocale()
  const router = useRouter()
  const { data, isLoading, error, mutate } = useSWR<AccountList>('/api/reconciliation/accounts?with_due=true&include_unbooked=true', fetchAccounts)
  const [manualOpen, setManualOpen] = useState(false)
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null)
  const [changing, setChanging] = useState<LedgerChangeAccountRow | null>(null)
  const [renaming, setRenaming] = useState<CashAccount | null>(null)
  const [cardNumbersOf, setCardNumbersOf] = useState<CashAccount | null>(null)
  const [primaryTarget, setPrimaryTarget] = useState<CashAccount | null>(null)
  // The account rows themselves (primary, on/off, held by a connection), for
  // the row menu: the reconciliation list above does not carry them.
  const { role } = useCompany()
  const canManageAccounts = role === 'owner' || role === 'admin'
  const { cashAccounts, refresh: refreshCashAccounts } = useCashAccounts()
  const cashById = useMemo(() => new Map(cashAccounts.map((account) => [account.id, account] as const)), [cashAccounts])
  const refreshAll = async () => {
    await Promise.all([mutate(), refreshCashAccounts()])
  }
  const { savingId, setEnabled, makePrimary } = useBankAccountActions(refreshAll)
  const [syncing, setSyncing] = useState<FetchAccountRef | null>(null)
  const [connecting, setConnecting] = useState<{ id: string; name: string } | null>(null)
  const [fileSyncing, setFileSyncing] = useState<{ id: string; name: string } | null>(null)
  // Synka: a bank connection syncs at once, an Avanza/Northmill account through BankID, any other
  // bank account from a statement file.
  const { syncAll, isBusy: psd2Busy } = useBankSync()
  const fetchEnabled = useFetchBanksEnabled(canManageAccounts)
  const fetchBankOf = (id: string) => {
    const account = cashById.get(id)
    return account ? cashAccountFetchBank(account) : null
  }
  const isBankAccount = (id: string) => cashById.get(id)?.kind !== 'card'
  // "Koppla": a plain bank account (no bank connection, no fetch) can be tied to Avanza/Northmill.
  const canConnect = (a: ReconciliationAccount, id: string) =>
    fetchEnabled && canManageAccounts && a.source.type !== 'psd2' && !fetchBankOf(id) && cashById.get(id)?.kind !== undefined && cashById.get(id)?.kind !== 'card'
  const sync = (a: ReconciliationAccount, id: string) => {
    const bank = fetchBankOf(id)
    if (bank) setSyncing({ id, name: a.name, bank })
    else if (a.source.type === 'psd2') void syncAll().then(() => mutate())
    else setFileSyncing({ id, name: a.name })
  }
  const accounts = data?.accounts ?? []
  const failedReads = data?.failed_reads ?? []
  const dueKeys = new Set(data?.due?.account_keys)
  const due = accounts.filter((a) => dueKeys.has(a.account_key))
  const dueThrough = data?.due ? formatDate(data.due.through) : ''
  // A reconnect duplicate stays listed, muted with its marker: it may still
  // hold rows nobody linked.
  const fed = accounts.filter((a) => a.kind !== 'manual')
  const manual = accounts.filter((a) => a.kind === 'manual')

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
    // The status is asked for, so an account without one could not be read;
    // the sign-off date is left out when the sign-offs could not be.
    const statusUnread = a.status === null
    const signedOff = a.signed_off_through
      ? formatDate(a.signed_off_through)
      : tRec(a.signed_off_through === null ? 'v2_never' : 'tile_unknown')
    const lastRead = lastReadFor(a)
    const unexplained = a.status?.unexplained_difference ?? null
    // Green only when the account is reconciled: a zero with open rows is
    // not settled, just not yet explained.
    const tone =
      unexplained == null
        ? 'text-muted-foreground'
        : a.status?.state === 'reconciled'
          ? 'text-success'
          : Math.abs(unexplained) >= 0.005
            ? 'text-warning'
            : ''
    const href = reconciliationHref(a, { autorun })
    const key = parseAccountKey(a.account_key)
    const cashAccountId = key?.kind === 'bank' ? key.cashAccountId : null
    const cashAccount = cashAccountId ? cashById.get(cashAccountId) : undefined
    // Same rules as the server: a name on bank-type rows only, the primary
    // only where it could be one today, and never switching off the primary
    // or an account a bank connection holds.
    const canRename = canManageAccounts && !!cashAccount && isBankCashAccount(cashAccount)
    const canSetCardNumbers =
      canManageAccounts && !!cashAccount && (isBankCashAccount(cashAccount) || isCardLedgerAccount(cashAccount.ledger_account))
    const canMakePrimary =
      canManageAccounts && !!cashAccount && !cashAccount.is_primary && primaryIneligibleReason(cashAccount) === null
    const canSwitchOff = canManageAccounts && !!cashAccount && !cashAccount.is_primary && !isHeldByBank(cashAccount)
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
            {/* Narrow: the number goes under the name, so both stay readable beside the balance. */}
            <span className="flex min-w-0 flex-col @min-[720px]:flex-row @min-[720px]:items-baseline @min-[720px]:gap-2" title={t(`source_${a.source.type}`)}>
              <span className="truncate font-medium" data-ph-mask>
                {a.name}
              </span>
              <span className="truncate text-xs tabular-nums text-muted-foreground @min-[720px]:shrink-0">
                <span data-ph-mask>{a.account_number}</span>
                {a.currency !== 'SEK' ? ` · ${a.currency}` : ''}
                {cashAccount?.is_primary ? ` · ${tRemove('per_account_primary_label')}` : ''}
                {a.superseded_by ? ` · ${tRec('rail_superseded')}` : ''}
              </span>
            </span>
          </Link>
        </td>
        {/* In a narrow list the row is the account and its balance: the
            dates, the open rows and Oförklarat are in the account's
            reconciliation, which the row opens. */}
        <td className={cn(TD_CLASS, DETAIL_COLUMN_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>
          {lastRead ? formatDate(lastRead) : a.source.synced_at_unread ? tRec('tile_unknown') : <DefEmpty />}
        </td>
        {/* Normal states are muted text (convention 5): a date, or never. An
            account Hem counts as due is the exception and carries the chip. */}
        <td className={cn(TD_CLASS, DETAIL_COLUMN_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>
          {dueKeys.has(a.account_key) ? (
            <Badge variant="warning" title={t('due_title', { date: dueThrough })}>
              {signedOff}
            </Badge>
          ) : (
            signedOff
          )}
        </td>
        <td className={cn(TD_CLASS, DETAIL_COLUMN_CLASS, 'whitespace-nowrap text-muted-foreground')} data-ph-mask>
          {review > 0 ? tRec('v2_rows_open', { count: review }) : statusUnread ? tRec('tile_unknown') : <DefEmpty />}
        </td>
        <td className={cn(TD_CLASS, DETAIL_COLUMN_CLASS, 'whitespace-nowrap text-right tabular-nums', tone)} data-ph-mask>
          {unexplained != null ? formatRowAmount(unexplained, a.currency) : statusUnread ? tRec('tile_unknown') : <DefEmpty />}
        </td>
        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')} data-ph-mask>
          {/* Narrow: "Bokfört …" goes under the balance; side by side they leave the name no width. */}
          <span
            className={cn(
              'inline-flex justify-end',
              a.balance != null && a.booked_balance != null && Math.abs(a.balance - a.booked_balance) >= 0.005
                ? 'flex-col items-end @min-[720px]:flex-row @min-[720px]:items-center @min-[720px]:gap-1.5'
                : 'items-center gap-1.5',
            )}
          >
            {a.balance != null ? formatRowAmount(a.balance, a.currency) : <DefEmpty />}
            {bookedMark(a)}
          </span>
          <UnbookedBalanceLine
            balance={a.balance}
            booked={a.booked_balance}
            withUnbooked={a.balance_with_unbooked}
            format={(n) => formatRowAmount(n, a.currency)}
            className="whitespace-normal @min-[720px]:whitespace-nowrap"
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
                {canConnect(a, cashAccountId) && (
                  <DropdownMenuItem onSelect={() => setConnecting({ id: cashAccountId, name: a.name })}>
                    {t('connect_short')}
                  </DropdownMenuItem>
                )}
                {canRename && cashAccount && (
                  <DropdownMenuItem onSelect={() => setRenaming(cashAccount)}>{t('row_rename')}</DropdownMenuItem>
                )}
                {canSetCardNumbers && cashAccount && (
                  <DropdownMenuItem onSelect={() => setCardNumbersOf(cashAccount)}>{t('row_card_numbers')}</DropdownMenuItem>
                )}
                {canMakePrimary && cashAccount && (
                  <DropdownMenuItem disabled={savingId === cashAccount.id} onSelect={() => setPrimaryTarget(cashAccount)}>
                    {tRemove('per_account_make_primary')}
                  </DropdownMenuItem>
                )}
                {a.source.type !== 'psd2' && isBankCashAccount({ ledger_account: a.account_number }) && (
                  <DropdownMenuItem onSelect={() => setChanging({ id: cashAccountId, label: a.name, ledger: a.account_number })}>
                    {tLedger('change_title')}
                  </DropdownMenuItem>
                )}
                {canSwitchOff && cashAccount && (
                  <DropdownMenuItem disabled={savingId === cashAccount.id} onSelect={() => void setEnabled(cashAccount, false)}>
                    {t('row_switch_off')}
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

  // What the Hem row asked for, in its own words: which accounts, and through
  // which date. Said above the table at every width; a narrow list has no
  // sign-off column to mark.
  const dueLine =
    due.length > 0 ? (
      <>
        {t('due_line', { date: dueThrough })}{' '}
        <span data-ph-mask>{due.map((a) => `${a.name} (${a.account_number})`).join(', ')}</span>
      </>
    ) : null

  return (
    <div className="stagger-enter">
      {/* A failed refresh keeps the rows under one line (Stil v3 states). */}
      {error && data ? (
        <AttnLine className="mb-3" action={{ label: tCommon('retry'), onClick: () => void mutate() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      ) : failedReads.length > 0 ? (
        // One notice (convention 6): the accounts that are due follow in it.
        <AttnLine
          className="mb-3"
          action={{ label: tCommon('retry'), onClick: () => void mutate() }}
          trailing={dueLine && <> {dueLine}</>}
        >
          {t('unread_line', {
            parts: new Intl.ListFormat(locale, { type: 'conjunction' }).format(failedReads.map((read) => t(`unread_${read}`))),
          })}
        </AttnLine>
      ) : dueLine ? (
        <AttnLine className="mb-3">{dueLine}</AttnLine>
      ) : null}
      {/* Bleeds exactly the panel padding (MainContainer px-4 md:px-6) less the
          8px list bleed: a wider bleed overshot a phone's 16px gutter and
          scrolled the page sideways. */}
      <div className="@container -mx-4 overflow-x-auto px-2 md:-mx-6 md:px-4">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, '!pl-0 w-full')}>{t('th_account')}</th>
              <th className={cn(TH_CLASS, DETAIL_COLUMN_CLASS)}>{t('th_synced')}</th>
              <th className={cn(TH_CLASS, DETAIL_COLUMN_CLASS)}>{t('th_signed_off')}</th>
              <th className={cn(TH_CLASS, DETAIL_COLUMN_CLASS)}>{t('th_review')}</th>
              <th className={cn(TH_CLASS, DETAIL_COLUMN_CLASS, 'text-right')}>{tRec('v2_th_unexplained')}</th>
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
                {fed.length === 0 && !failedReads.includes('skattekonto') ? (
                  <tr>
                    <td colSpan={COLUMNS} className={cn(TD_CLASS, '!pl-0 py-8 text-muted-foreground')}>
                      {t('empty')}{' '}
                      <Link href="/settings/banking" className="underline underline-offset-[3px]">
                        {t('connect_bank')}
                      </Link>
                    </td>
                  </tr>
                ) : (
                  fed.map(renderRow)
                )}
                {manual.length > 0 && (
                  <Fragment>
                    <tr>
                      <td colSpan={COLUMNS} className="border-b-hairline px-0 pt-4 pb-1 text-xs font-medium text-muted-foreground">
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
                            className="normal-case tracking-normal text-xs font-normal text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
                          >
                            {manualOpen ? tRec('v2_hide_manual') : tRec('v2_show_manual', { count: manual.length })}
                          </button>
                        </span>
                      </td>
                    </tr>
                    {manualOpen && manual.map(renderRow)}
                  </Fragment>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
      {/* After the table: the switched-off accounts, turned back on or removed here. */}
      {!isLoading && <SwitchedOffBankAccounts onChanged={() => mutate()} />}
      {/* An archived account is switched off: both lists read again. */}
      <RemoveCashAccountDialog account={removing} onClose={() => setRemoving(null)} onRemoved={refreshAll} />
      <BankFetchSyncDialog account={syncing} onClose={() => setSyncing(null)} onSynced={() => void mutate()} />
      <FileSyncDialog account={fileSyncing} onClose={() => setFileSyncing(null)} onSynced={() => void mutate()} />
      <ConnectFetchAccountDialog account={connecting} onClose={() => setConnecting(null)} onConnected={() => void refreshAll()} />
      <ChangeAccountLedgerDialog account={changing} onClose={() => setChanging(null)} onChanged={refreshAll} />
      <RenameCashAccountDialog account={renaming} onClose={() => setRenaming(null)} onRenamed={refreshAll} />
      <CardNumbersDialog account={cardNumbersOf} onClose={() => setCardNumbersOf(null)} onSaved={refreshAll} />
      <ConfirmDialog
        open={primaryTarget !== null}
        onOpenChange={(open) => {
          if (!open) setPrimaryTarget(null)
        }}
        title={primaryTarget ? tRemove('per_account_make_primary_confirm_title', { account: cashAccountLabel(primaryTarget) }) : ''}
        description={
          primaryTarget ? tRemove('per_account_make_primary_confirm_body', { account: cashAccountLabel(primaryTarget) }) : undefined
        }
        confirmLabel={tRemove('per_account_make_primary')}
        onConfirm={async () => {
          if (primaryTarget) await makePrimary(primaryTarget)
        }}
      />
      {/* The binder the reconciliations feed, the way there the Avstämning list carried. */}
      {!isLoading && !error && accounts.length > 0 && (
        <Link href="/reports/bokslutsbilagor" className={cn(QUIET_LINK_CLASS, 'mt-4 inline-block')}>
          {tParm('open_parm')}
        </Link>
      )}
    </div>
  )
}
