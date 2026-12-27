'use client'

import { Fragment, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { PageMoreItem, PageMoreMenu } from '@/components/ui/page-more-menu'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { useBulkSelection } from '@/lib/hooks/use-bulk-selection'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { Switch } from '@/components/ui/switch'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import {
  TH_CLASS,
  TD_CLASS,
  QUIET_LINK_CLASS,
  RowSelectCheckbox,
  HOVER_REVEAL_CLASS,
} from '@/components/ui/dry-table'
import { HelpPopover } from '@/components/ui/help-popover'
import { Checkbox } from '@/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useToast } from '@/components/ui/use-toast'
import { AccountNumber } from '@/components/ui/account-number'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { AddAccountDialog } from './AddAccountDialog'
import { EditAccountDialog } from './EditAccountDialog'
import { PruneAccountsDialog } from './PruneAccountsDialog'
import { ArrowDownTrayIcon, ChevronRightIcon, FunnelIcon, PencilIcon, PlusIcon, TrashIcon } from '@/components/icons'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { cn } from '@/lib/utils'
import type { BASAccount } from '@/types'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import {
  currentAccountingFramework,
  hideNotForK2AccountsByDefault,
} from '@/lib/bookkeeping/not-for-k2-accounts'
import type { BASReferenceAccount } from '@/lib/bookkeeping/bas-reference'
import { isStandardBASAccountNumber } from '@/lib/bookkeeping/bas-account-numbers'
import { ensureBasLoaded } from '@/lib/bookkeeping/bas-lazy'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useViewerLock } from '@/components/ui/viewer-lock'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ReferenceAccount extends BASReferenceAccount {
  is_activated: boolean
  is_active: boolean
  is_system_account: boolean
}

/**
 * Column-header filter on "Verifikat" (#2186). "unused" means the account is
 * absent from get_account_usage_counts, i.e. never posted to: the set a
 * migrated chart wants pruned, since a short kontoplan is what keeps manual
 * bookings off the wrong account.
 */
type UsageFilter = 'all' | 'unused' | 'used'

const USAGE_FILTER_KEY = {
  all: 'usage_filter_all',
  unused: 'usage_filter_unused',
  used: 'usage_filter_used',
} as const

/**
 * The verifikat count, as the way into the ledger behind it.
 *
 * The count answered "how many" and left the reader to open Huvudbok and pick
 * the account again to see which. The deep link it needs already existed:
 * /reports/huvudbok?account= is the drill-down the reports use (FocusedReport)
 * and the reconciliation overview links to. This column was the one place
 * naming a per-account count without using it.
 *
 * No count, no link. An account never posted to has an empty ledger, and a
 * link that lands on nothing costs more trust than the missing link saves.
 */
function UsageCount({ accountNumber, count }: { accountNumber: string; count: number | undefined }) {
  const t = useTranslations('chart_of_accounts')
  if (!count) return null
  return (
    <Link
      href={`/reports/huvudbok?account=${encodeURIComponent(accountNumber)}`}
      className={QUIET_LINK_CLASS}
      aria-label={t('usage_link_aria', { count, number: accountNumber })}
    >
      {count}
    </Link>
  )
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function ChartOfAccountsManager() {
  const { toast } = useToast()
  const t = useTranslations('chart_of_accounts')
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const { dialogProps: confirmDialogProps, confirm } = useDestructiveConfirm()

  const classLabel = (cls: number): string => {
    if (cls < 1 || cls > 8) return ''
    return t(`class_${cls}` as const)
  }

  const typeLabel = (type: string): string => {
    const key = `type_${type}` as const
    try {
      return t(key)
    } catch {
      // no label for this type: the raw type is shown
      return type
    }
  }

  // View state. Mina konton renders flat (concept scene 30), so its band
  // rows track the classes the user has explicitly FOLDED AWAY; the BAS
  // catalog (~1300 rows) keeps the inverse default and tracks the classes
  // the user has opened.
  const [view, setView] = useState<'my-accounts' | 'bas-catalog'>('my-accounts')
  const [searchQuery, setSearchQuery] = useState('')
  const [collapsedMyClasses, setCollapsedMyClasses] = useState<Set<number>>(new Set())
  const [expandedCatalogClasses, setExpandedCatalogClasses] = useState<Set<number>>(new Set())
  const [hideK2Excluded, setHideK2Excluded] = useState<boolean | null>(null)
  const accountingFramework = currentAccountingFramework(useCompanyOptional()?.company)
  // Off by default: the list endpoint's `?active=false` means "no filter", so
  // leaving it off keeps first paint on the smaller active-only payload.
  // A deactivated account is otherwise invisible everywhere and unrecoverable.
  const [showInactive, setShowInactive] = useState(false)
  const { canWrite, lockedTitle } = useViewerLock()
  const { pending: exportPending, download: downloadExport } = useExportDownload()
  const [usageFilter, setUsageFilter] = useState<UsageFilter>('all')
  // Row selection for the bulk inactivate (#2186) is useBulkSelection below,
  // keyed by account number (the PUT/deactivate routes key on it too).
  const [bulkDeactivating, setBulkDeactivating] = useState(false)
  // The usage map loads after first paint; until it has, "utan verifikat"
  // would match every account, so the filter stays disabled.
  const [usageLoaded, setUsageLoaded] = useState(false)

  // Data state
  const [accounts, setAccounts] = useState<BASAccount[]>([])
  const [referenceAccounts, setReferenceAccounts] = useState<ReferenceAccount[]>([])
  const [usageCounts, setUsageCounts] = useState<Map<string, number>>(new Map())
  const [loading, setLoading] = useState(true)
  // The user's chart could not load: said in the page with "Försök igen" (Stil v3 states).
  const [loadFailed, setLoadFailed] = useState(false)
  // The BAS catalog + K2 default are fetched lazily the first time the user
  // opens that tab, so they never block the default "Mina konton" view.
  const [referenceLoaded, setReferenceLoaded] = useState(false)
  const [referenceLoading, setReferenceLoading] = useState(false)
  // The last BAS-katalog read failed: with no catalog on screen the tab says
  // so with a retry, never "Inga konton matchar sökningen".
  const [referenceFailed, setReferenceFailed] = useState(false)
  // The usage read failed: the Verifikat column filter stays off and says why.
  const [usageFailed, setUsageFailed] = useState(false)

  // Dialog state
  const [addDialogOpen, setAddDialogOpen] = useState(false)
  const [editAccount, setEditAccount] = useState<BASAccount | null>(null)
  const [pruneDialogOpen, setPruneDialogOpen] = useState(false)

  // Action states
  const [togglingAccount, setTogglingAccount] = useState<string | null>(null)
  // An account action that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [deletingAccount, setDeletingAccount] = useState<string | null>(null)
  const [activatingAccounts, setActivatingAccounts] = useState<Set<string>>(new Set())

  // -------------------------------------------
  // Data fetching
  // -------------------------------------------

  // Read through a ref, not the state value: making fetchAccounts depend on
  // showInactive would put it in the mount effect's dep list and re-run the
  // whole blocking load on every toggle (the same double-fetch the comment
  // below warns about for hideK2Excluded).
  const showInactiveRef = useRef(showInactive)
  showInactiveRef.current = showInactive

  const fetchAccounts = useCallback(async () => {
    // `?active=false` disables the filter entirely (active + inactive), it does
    // not select inactive rows only - see list_company_accounts.
    try {
      const res = await fetch(
        showInactiveRef.current ? '/api/bookkeeping/accounts?active=false' : '/api/bookkeeping/accounts',
      )
      if (!res.ok) {
        setLoadFailed(true)
        return
      }
      const { data } = await res.json()
      setAccounts(data || [])
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  // The server sends only the company's per-account activation status; the BAS
  // catalog is static and already bundled here, so we merge client-side rather
  // than re-download ~1,300 catalog rows on every load.
  const fetchReference = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/bookkeeping/accounts/reference')
      if (!res.ok) {
        setReferenceFailed(true)
        return false
      }
      const { data } = await res.json()
      const userMap = new Map<string, { account_number: string; is_active: boolean; is_system_account: boolean }>(
        (data || []).map(
          (a: { account_number: string; is_active: boolean; is_system_account: boolean }) => [a.account_number, a],
        ),
      )
      // The full chart is a lazily loaded chunk: only the BAS-katalog tab pays
      // for it, not every route that renders this component's parent.
      const BAS_REFERENCE = await ensureBasLoaded()
      const merged: ReferenceAccount[] = BAS_REFERENCE.map((ref) => {
        const userAccount = userMap.get(ref.account_number)
        return {
          ...ref,
          is_activated: !!userAccount,
          is_active: userAccount?.is_active ?? false,
          is_system_account: userAccount?.is_system_account ?? false,
        }
      })
      setReferenceAccounts(merged)
      setReferenceFailed(false)
      return true
    } catch {
      setReferenceFailed(true)
      return false
    }
  }, [])

  // Per-account posting counts - drives the "Verifikat" column. Non-fatal:
  // the page works without it, cells just show a dash.
  const fetchUsage = useCallback(async () => {
    try {
      const res = await fetch('/api/bookkeeping/accounts/usage')
      if (!res.ok) {
        setUsageFailed(true)
        return
      }
      const { data } = await res.json()
      setUsageCounts(
        new Map(
          (data || []).map((u: { account_number: string; usage_count: number }) => [
            u.account_number,
            Number(u.usage_count),
          ]),
        ),
      )
      setUsageLoaded(true)
      setUsageFailed(false)
    } catch {
      // Leave the map empty - usage display is informational only. The
      // column filter says why it is off.
      setUsageFailed(true)
    }
  }, [])

  // First paint blocks only on the user's own chart (the default view). Usage
  // counts drive the informational "Verifikat" column and load in the
  // background; the BAS catalog + K2 setting are deferred to tab open. This
  // must NOT depend on hideK2Excluded: doing so re-ran the whole load a second
  // time once the K2 default was set, doubling every fetch on each visit.
  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      await fetchAccounts()
      if (!cancelled) setLoading(false)
    }
    load()
    void fetchUsage()
    return () => {
      cancelled = true
    }
  }, [fetchAccounts, fetchUsage])

  // Refetch when the inactive filter flips. Skips the first run (the mount
  // effect above already fetched) and deliberately does not raise `loading`:
  // swapping a filter should not blank the table back to the skeleton.
  const showInactiveInitial = useRef(true)
  useEffect(() => {
    if (showInactiveInitial.current) {
      showInactiveInitial.current = false
      return
    }
    void fetchAccounts()
  }, [showInactive, fetchAccounts])

  // Loads the BAS catalog and the "hide not-for-K2 accounts" default on
  // demand, once, the first time the user opens the "BAS-katalog" tab.
  const ensureReferenceLoaded = useCallback(async () => {
    if (referenceLoaded || referenceLoading) return
    setReferenceLoading(true)
    try {
      const [referenceOk] = await Promise.all([
        fetchReference(),
        (async () => {
          if (hideK2Excluded !== null) return
          // Hidden by default unless the company reports under K3 (BAS 2026
          // marks them #). This read plan_type before, a chart_of_accounts
          // column the settings never carry, so the default never applied.
          setHideK2Excluded(hideNotForK2AccountsByDefault(accountingFramework))
        })(),
      ])
      // A failed read leaves the tab unloaded, so its retry reads again.
      if (referenceOk) setReferenceLoaded(true)
    } finally {
      setReferenceLoading(false)
    }
  }, [referenceLoaded, referenceLoading, fetchReference, hideK2Excluded, accountingFramework])

  // After every change to the chart made on this page.
  const refreshAll = useCallback(async () => {
    // The account pickers read the chart from the shared cache: without this
    // they offered the old list for up to a minute.
    void invalidateReferenceData('ref:accounts')
    await Promise.all([
      fetchAccounts(),
      fetchUsage(),
      // Only refresh the catalog if the user has actually opened that tab.
      ...(referenceLoaded ? [fetchReference()] : []),
    ])
  }, [fetchAccounts, fetchUsage, fetchReference, referenceLoaded])

  // -------------------------------------------
  // Actions
  // -------------------------------------------

  async function toggleActive(account: BASAccount) {
    // Deactivating an account that carries postings hides it from the
    // kontoplan and from new verifikat while its balances stay in the books.
    // That is legal and reversible, but it should never happen silently: it is
    // what made a used account unreachable in the first place. The count is
    // already in memory from fetchUsage, so no extra request.
    const usage = usageCounts.get(account.account_number) ?? 0
    if (account.is_active && usage > 0) {
      const confirmed = await confirm({
        title: t('deactivate_confirm_title', { number: account.account_number }),
        description: t('deactivate_confirm', { count: usage }),
        confirmLabel: t('deactivate_confirm_action'),
        variant: 'warning',
      })
      if (!confirmed) return
    }

    clearRowFailure()
    setTogglingAccount(account.account_number)
    try {
      const res = await fetch(`/api/bookkeeping/accounts/${account.account_number}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !account.is_active }),
      })
      if (!res.ok) throw new Error(t('toast_update_failed'))
      await refreshAll()
    } catch {
      failRow(account.account_number, t('toast_update_failed'))
    } finally {
      setTogglingAccount(null)
    }
  }

  // Bulk inactivate of the selection (#2186). Only never-used, non-system,
  // active accounts go: a used account hides its balances from the kontoplan,
  // so it keeps the per-row toggle with its own confirm. The route enforces
  // the same partition server-side; the client partitions first so the
  // confirm can say exactly what will and will not happen (convention 10).
  async function bulkDeactivate() {
    const byNumber = new Map(accounts.map((a) => [a.account_number, a]))
    const unused: string[] = []
    let used = 0
    let system = 0
    for (const number of selectedNumbers) {
      const account = byNumber.get(number)
      if (!account || !account.is_active) continue
      if (account.is_system_account) {
        system += 1
        continue
      }
      if (usageCounts.has(number)) {
        used += 1
        continue
      }
      unused.push(number)
    }
    if (unused.length === 0) {
      toast({ title: t('bulk_deactivate_none_unused') })
      return
    }
    const skippedNote = [
      used > 0 ? t('bulk_deactivate_skipped_used', { count: used }) : null,
      system > 0 ? t('bulk_deactivate_skipped_system', { count: system }) : null,
    ]
      .filter(Boolean)
      .join(' ')
    // The action runs inside the confirm: a refusal stays there, said in its footer.
    await confirm(
      {
        title: t('bulk_deactivate_confirm_title', { count: unused.length }),
        description: [t('bulk_deactivate_confirm', { count: unused.length }), skippedNote]
          .filter(Boolean)
          .join(' '),
        confirmLabel: t('deactivate_confirm_action'),
        variant: 'warning',
      },
      async () => {
        setBulkDeactivating(true)
        try {
          const res = await fetch('/api/bookkeeping/accounts/deactivate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ account_numbers: unused }),
          })
          if (!res.ok) throw new Error(t('toast_update_failed'))
          const body = (await res.json().catch(() => ({}))) as { deactivated?: number; skipped_used?: string[] }
          // The list knows which accounts have verifikat, not which a VAT registration abroad books on.
          const kept = body.skipped_used?.length ?? 0
          toast({
            title: t('bulk_deactivate_done', { count: Number(body.deactivated ?? 0) }),
            ...(kept > 0 ? { description: t('bulk_deactivate_kept_used', { count: kept }) } : {}),
          })
          selection.clear()
          await refreshAll()
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return t('toast_update_failed')
        } finally {
          setBulkDeactivating(false)
        }
      },
    )
  }

  async function deleteAccount(account: BASAccount) {
    const confirmed = await confirm({
      title: t('delete_confirm_title'),
      description: t('delete_confirm', { number: account.account_number, name: account.account_name }),
      confirmLabel: t('delete_confirm_action'),
      cancelLabel: tCommon('cancel'),
    })
    if (!confirmed) return
    clearRowFailure()
    setDeletingAccount(account.account_number)
    try {
      const res = await fetch(`/api/bookkeeping/accounts/${account.account_number}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        // The route answers thrown errors with the canonical envelope
        // `{ error: { code, message } }`. `new Error(data.error)` would
        // stringify that object to "[object Object]" and the reason would be
        // lost; hand getErrorMessage the parsed body plus the status instead.
        const body = await res.json().catch(() => null)
        failRow(account.account_number, getUserErrorMessage(body, { statusCode: res.status }))
        return
      }
      toast({ title: t('toast_account_deleted'), description: `${account.account_number} ${account.account_name}` })
      await refreshAll()
    } catch (err) {
      failRow(account.account_number, err instanceof Error ? getUserErrorMessage(err) : t('toast_delete_failed'))
    } finally {
      setDeletingAccount(null)
    }
  }

  async function activateBASAccount(accountNumber: string) {
    clearRowFailure()
    setActivatingAccounts((prev) => new Set(prev).add(accountNumber))
    try {
      const res = await fetch('/api/bookkeeping/accounts/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ account_numbers: [accountNumber] }),
      })
      if (!res.ok) throw new Error(t('toast_activate_failed'))
      // `reactivated` covers an account the company already had but had turned
      // off. Without it the catalog tab flipped the row back on in silence.
      const { activated, reactivated } = await res.json()
      if (activated > 0) {
        toast({ title: t('toast_activated_title'), description: t('toast_activated_description', { number: accountNumber }) })
      } else if (reactivated > 0) {
        toast({ title: t('toast_reactivated_title'), description: t('toast_reactivated_description', { number: accountNumber }) })
      }
      await refreshAll()
    } catch {
      failRow(accountNumber, t('toast_activate_failed'))
    } finally {
      setActivatingAccounts((prev) => {
        const next = new Set(prev)
        next.delete(accountNumber)
        return next
      })
    }
  }

  // -------------------------------------------
  // Toggle class expansion (band rows)
  // -------------------------------------------

  function toggleMyClass(cls: number) {
    setCollapsedMyClasses((prev) => {
      const next = new Set(prev)
      if (next.has(cls)) next.delete(cls)
      else next.add(cls)
      return next
    })
  }

  function toggleCatalogClass(cls: number) {
    setExpandedCatalogClasses((prev) => {
      const next = new Set(prev)
      if (next.has(cls)) next.delete(cls)
      else next.add(cls)
      return next
    })
  }

  // -------------------------------------------
  // Filtered & grouped data
  // -------------------------------------------

  const filteredAccounts = useMemo(() => {
    const q = searchQuery.toLowerCase()
    return accounts.filter((a) => {
      if (q && !(a.account_number.includes(q) || a.account_name.toLowerCase().includes(q))) {
        return false
      }
      // Absence from the usage map means never posted to (see /usage).
      if (usageFilter === 'unused' && usageCounts.has(a.account_number)) return false
      if (usageFilter === 'used' && !usageCounts.has(a.account_number)) return false
      return true
    })
  }, [accounts, searchQuery, usageFilter, usageCounts])

  const visibleNumbers = useMemo(
    () => filteredAccounts.map((a) => a.account_number),
    [filteredAccounts],
  )
  // A search or usage filter that hides a ticked account drops it, so the
  // bulk inactivate never reaches an account the user can no longer see.
  const selection = useBulkSelection(visibleNumbers)
  const selectedNumbers = selection.selectedIds
  const toggleSelectAllVisible = () => (selection.allSelected ? selection.clear() : selection.selectAll())

  const groupedAccounts = useMemo(() => {
    const grouped: Record<number, BASAccount[]> = {}
    for (const a of filteredAccounts) {
      const cls = a.account_class
      if (!grouped[cls]) grouped[cls] = []
      grouped[cls].push(a)
    }
    return grouped
  }, [filteredAccounts])

  const filteredReference = useMemo(() => {
    let filtered = referenceAccounts
    if (hideK2Excluded) {
      filtered = filtered.filter((a) => !a.k2_excluded)
    }
    if (searchQuery) {
      const q = searchQuery.toLowerCase()
      filtered = filtered.filter(
        (a) => a.account_number.includes(q) || a.account_name.toLowerCase().includes(q)
      )
    }
    return filtered
  }, [referenceAccounts, searchQuery, hideK2Excluded])

  const groupedReference = useMemo(() => {
    const grouped: Record<number, ReferenceAccount[]> = {}
    for (const a of filteredReference) {
      const cls = a.account_class
      if (!grouped[cls]) grouped[cls] = []
      grouped[cls].push(a)
    }
    return grouped
  }, [filteredReference])

  // -------------------------------------------
  // Render
  // -------------------------------------------

  const shownCount = view === 'my-accounts' ? filteredAccounts.length : filteredReference.length
  const totalCount = view === 'my-accounts' ? accounts.length : referenceAccounts.length

  // Page header + toolbar render even while loading so the chrome is stable.
  const header = (
    <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-center gap-2">
        <h1 className="page-header-title">{tNav('chart_of_accounts')}</h1>
        {/* Convention 7: the SRU / NE-bilaga explanation that used to sit in
            the footer lives behind the "?". */}
        <HelpPopover>
          <p>{t('help_text')}</p>
        </HelpPopover>
      </div>
      <PageHeaderActions className="flex items-center gap-2">
        {/* Which BAS edition the chart follows: a fact, not a choice, so
            muted text rather than a chip that reads as a picker (conv 8). */}
        <span className="mr-2 text-xs text-muted-foreground">{t('bas_version_chip')}</span>
        <PageMoreMenu loading={exportPending}>
          {/* Every account with its momskod, momsruta and SRU code as CSV, so a
              migrated chart is checked in one sheet. Read-only: viewers too. */}
          <PageMoreItem
            canWrite
            icon={<ArrowDownTrayIcon className="h-4 w-4" />}
            onSelect={() => void downloadExport('/api/bookkeeping/accounts/export', 'kontoplan.csv')}
          >
            {t('export_button')}
          </PageMoreItem>
          <PageMoreItem
            canWrite={canWrite}
            icon={<TrashIcon className="h-4 w-4" />}
            onSelect={() => setPruneDialogOpen(true)}
          >
            {t('prune_button')}
          </PageMoreItem>
        </PageMoreMenu>
        <Button size="toolbar" onClick={() => setAddDialogOpen(true)} disabled={!canWrite} title={lockedTitle}>
          <PlusIcon className="h-4 w-4" />
          {t('add_own')}
        </Button>
      </PageHeaderActions>
    </div>
  )

  const switchView = (next: 'my-accounts' | 'bas-catalog') => {
    setView(next)
    selection.clear()
    setCollapsedMyClasses(new Set())
    setExpandedCatalogClasses(new Set())
    if (next === 'bas-catalog') void ensureReferenceLoaded()
  }

  // Concept band row (Klass N: label), clickable to fold the class away.
  // It carries no per-class counter: the old "{active}/{total} aktiva" was
  // derived from the filtered list and read as full coverage under the
  // Verifikat filter (#2263). Shown/total lives once, in the page footer.
  const bandRow = (
    cls: number,
    open: boolean,
    onToggle: () => void,
    colSpan: number,
  ) => (
    <tr key={`band-${cls}`}>
      <td colSpan={colSpan} className="border-b-hairline p-0">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="flex w-full items-center gap-1.5 bg-muted/40 px-3 py-[7px] text-left text-xs font-medium text-muted-foreground transition-colors duration-150 hover:bg-secondary/35"
        >
          <ChevronRightIcon className={cn('h-3 w-3 shrink-0 transition-transform duration-150', open && 'rotate-90')} />
          {t('class_heading', { cls, label: classLabel(cls) })}
        </button>
      </td>
    </tr>
  )

  return (
    <div className="space-y-8">
      {header}

      {/* Toolbar in the V7 order: the view, its one filter switch, then the
          search at the right end. */}
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          value={view}
          onChange={switchView}
          options={[
            // Not known until the accounts are read: a 0 then would be a claim.
            {
              value: 'my-accounts',
              label: t('tab_my_accounts'),
              count: loading || (loadFailed && accounts.length === 0) ? undefined : accounts.length,
            },
            { value: 'bas-catalog', label: t('tab_bas_catalog') },
          ]}
        />
        {view === 'my-accounts' && (
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={showInactive}
              onCheckedChange={setShowInactive}
              className="scale-75"
            />
            <span className="text-muted-foreground">{t('show_inactive')}</span>
          </label>
        )}
        {view === 'bas-catalog' && (
          <label className="flex items-center gap-2 text-sm">
            <Switch
              checked={hideK2Excluded ?? false}
              onCheckedChange={setHideK2Excluded}
              className="scale-75"
            />
            <span className="text-muted-foreground">{t('hide_k2_excluded')}</span>
          </label>
        )}
        <ToolbarSearch
          placeholder={t('search_placeholder')}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          containerClassName={TOOLBAR_SEARCH_END_CLASS}
        />
      </div>

      {/* A failed refresh keeps the rows under one line (Stil v3 states). */}
      {!loading && view === 'my-accounts' && loadFailed && accounts.length > 0 && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void fetchAccounts() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {loading ? (
        <TableSkeleton
          band
          rows={10}
          columns={[
            { bar: 'w-12' },
            { bar: 'w-56', cell: 'w-full' },
            { bar: 'w-12', cell: 'hidden sm:table-cell', right: true },
            { bar: 'w-16', right: true },
          ]}
        />
      ) : view === 'my-accounts' ? (
        loadFailed && accounts.length === 0 ? (
          <LoadError title={t('load_failed')} onRetry={() => void fetchAccounts()} />
        ) : filteredAccounts.length === 0 ? (
          searchQuery || usageFilter !== 'all' ? (
            // No hits: one muted line with the quiet way back.
            <p className="px-1 py-3 text-[13px] text-muted-foreground">
              {t('no_matches')}{' '}
              <button
                type="button"
                className={QUIET_LINK_CLASS}
                onClick={() => {
                  setSearchQuery('')
                  setUsageFilter('all')
                }}
              >
                {tCommon('clear_search')}
              </button>
            </p>
          ) : (
            <EmptyState title={t('no_accounts')} />
          )
        ) : (
          <div>
            {/* Bulk bar: appears with the first selection, carries the count
                and the one action the selection exists for. */}
            <BulkSelectionBar
              selection={selection}
              selectableCount={visibleNumbers.length}
              countLabel={t('bulkbar_selected', { count: selectedNumbers.size })}
              selectAllLabel={t('bulk_select_all', { count: visibleNumbers.length })}
              clearLabel={t('bulk_clear_selection')}
              busy={bulkDeactivating}
            >
              <Button onClick={bulkDeactivate} loading={bulkDeactivating} disabled={!canWrite} title={lockedTitle}>
                {t('deactivate_confirm_action')}
              </Button>
            </BulkSelectionBar>
          <div className="-mx-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'w-[36px] pr-0')}>
                    <Checkbox
                      checked={selection.headerState}
                      onCheckedChange={toggleSelectAllVisible}
                      aria-label={t('select_all_aria')}
                      className="border-foreground"
                    />
                  </th>
                  <th className={cn(TH_CLASS, 'w-[96px]')}>{t('col_account')}</th>
                  <th className={cn(TH_CLASS, 'w-full')}>{t('col_name')}</th>
                  <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>{t('col_sru')}</th>
                  <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_type')}</th>
                  <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>
                    {/* The header is the filter (#2186): pick all / never
                        posted to / posted to, the way the verifikat list
                        filters from its headers. */}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          disabled={!usageLoaded}
                          title={usageFailed ? t('usage_load_failed') : undefined}
                          aria-label={t('usage_filter_label')}
                          className={cn(
                            'inline-flex items-center gap-1 transition-colors duration-150 hover:text-foreground disabled:opacity-50',
                            usageFilter !== 'all' && 'text-foreground',
                          )}
                        >
                          {usageFilter === 'all' ? t('col_usage') : t(USAGE_FILTER_KEY[usageFilter])}
                          <FunnelIcon className="h-3 w-3" aria-hidden />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuRadioGroup
                          value={usageFilter}
                          onValueChange={(v) => setUsageFilter(v as UsageFilter)}
                        >
                          {(['all', 'unused', 'used'] as const).map((value) => (
                            <DropdownMenuRadioItem key={value} value={value}>
                              {t(USAGE_FILTER_KEY[value])}
                            </DropdownMenuRadioItem>
                          ))}
                        </DropdownMenuRadioGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </th>
                  <th className={TH_CLASS} aria-hidden="true"></th>
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {Object.entries(groupedAccounts)
                  .sort(([a], [b]) => Number(a) - Number(b))
                  .map(([cls, classAccounts]) => {
                    const classNum = Number(cls)
                    const open = !collapsedMyClasses.has(classNum) || !!searchQuery
                    return (
                      <Fragment key={cls}>
                        {bandRow(classNum, open, () => toggleMyClass(classNum), 7)}
                        {open &&
                          classAccounts.map((account) => (
                            <Fragment key={account.id}>
                            <tr
                              className={cn(
                                'group transition-colors duration-150 hover:bg-secondary/35',
                                // Dim the text rather than the whole row: a
                                // row-level opacity would drag the "Inaktiv"
                                // chip below readable contrast with it.
                                !account.is_active && 'text-muted-foreground',
                              )}
                            >
                              <td className={cn(TD_CLASS, 'w-[36px] pr-0 py-[9px]')}>
                                <RowSelectCheckbox
                                  checked={selectedNumbers.has(account.account_number)}
                                  onCheckedChange={() => selection.toggle(account.account_number)}
                                  aria-label={t('select_row_aria', { number: account.account_number })}
                                />
                              </td>
                              <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums')}>
                                <AccountNumber number={account.account_number} name={account.account_name} />
                              </td>
                              {/* overflow-hidden: see #2003, the shrink-0
                                  markers cannot truncate. */}
                              <td className={cn(TD_CLASS, 'max-w-0 w-full overflow-hidden')}>
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span className="truncate">{account.account_name}</span>
                                  {account.is_system_account && (
                                    <span className="shrink-0 text-xs text-muted-foreground">
                                      {t('system_badge')}
                                    </span>
                                  )}
                                  {!isStandardBASAccountNumber(account.account_number) && (
                                    <span className="shrink-0 text-xs text-muted-foreground">
                                      {t('own_badge')}
                                    </span>
                                  )}
                                  {/* Exception chip: only visible while the
                                      "Visa inaktiva" filter is on, so it never
                                      lands on every row. */}
                                  {!account.is_active && (
                                    <Badge variant="secondary" className="shrink-0">
                                      {t('prune_inactive_badge')}
                                    </Badge>
                                  )}
                                </span>
                              </td>
                              <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell')}>
                                {account.sru_code || ''}
                              </td>
                              <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground md:table-cell')}>
                                {typeLabel(account.account_type)}
                              </td>
                              <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell')}>
                                <UsageCount
                                  accountNumber={account.account_number}
                                  count={usageCounts.get(account.account_number)}
                                />
                              </td>
                              <td className={cn(TD_CLASS, 'whitespace-nowrap text-right py-[5px]')}>
                                {/* Row actions, hover-revealed. Active is the
                                    normal state, so the per-row switch column
                                    is gone: an inactive row carries the
                                    "Inaktiv" chip, and the toggle lives here
                                    beside edit/delete (same confirm flow). */}
                                <span className={cn('inline-flex items-center justify-end gap-1', HOVER_REVEAL_CLASS)}>
                                  <button
                                    type="button"
                                    className={cn(QUIET_LINK_CLASS, 'mr-2 disabled:opacity-50')}
                                    onClick={() => toggleActive(account)}
                                    disabled={!canWrite || togglingAccount === account.account_number}
                                    title={lockedTitle}
                                    aria-label={`${account.is_active ? t('deactivate_confirm_action') : t('reactivate')} ${account.account_number}`}
                                  >
                                    {account.is_active ? t('deactivate_confirm_action') : t('reactivate')}
                                  </button>
                                  <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label={tCommon('edit')}
                                    onClick={() => setEditAccount(account)}
                                    disabled={!canWrite}
                                    title={lockedTitle}
                                  >
                                    <PencilIcon className="h-4 w-4" />
                                  </Button>
                                  {!account.is_system_account && (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="text-destructive hover:text-destructive"
                                      aria-label={t('delete_confirm_action')}
                                      onClick={() => deleteAccount(account)}
                                      disabled={!canWrite}
                                      title={lockedTitle}
                                      loading={deletingAccount === account.account_number}
                                    >
                                      {deletingAccount !== account.account_number && (
                                        <TrashIcon className="h-3.5 w-3.5" />
                                      )}
                                    </Button>
                                  )}
                                </span>
                              </td>
                            </tr>
                            {failureFor(account.account_number) && (
                              <tr>
                                <td colSpan={7} className="px-2 pb-2">
                                  <RowFailure>{failureFor(account.account_number)}</RowFailure>
                                </td>
                              </tr>
                            )}
                            </Fragment>
                          ))}
                      </Fragment>
                    )
                  })}
              </tbody>
            </table>
          </div>
          </div>
        )
      ) : (
        <div>
          {referenceLoading && referenceAccounts.length === 0 ? (
            <TableSkeleton
              band
              rows={10}
              columns={[
                { bar: 'w-12' },
                { bar: 'w-56', cell: 'w-full' },
                { bar: 'w-12', cell: 'hidden sm:table-cell', right: true },
                { bar: 'w-16', right: true },
              ]}
            />
          ) : referenceFailed && referenceAccounts.length === 0 ? (
            <LoadError title={t('reference_load_failed')} onRetry={() => void ensureReferenceLoaded()} />
          ) : filteredReference.length === 0 ? (
            // No hits: one muted line with the quiet way back.
            <p className="px-1 py-3 text-[13px] text-muted-foreground">
              {t('no_matches')}
              {searchQuery && (
                <>
                  {' '}
                  <button type="button" className={QUIET_LINK_CLASS} onClick={() => setSearchQuery('')}>
                    {tCommon('clear_search')}
                  </button>
                </>
              )}
            </p>
          ) : (
            <div className="-mx-2 overflow-x-auto">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className={cn(TH_CLASS, 'w-[96px]')}>{t('col_account')}</th>
                    <th className={cn(TH_CLASS, 'w-full')}>{t('col_name')}</th>
                    <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>{t('col_sru')}</th>
                    <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('col_type')}</th>
                    <th className={cn(TH_CLASS, 'text-right')}>{t('col_status')}</th>
                  </tr>
                </thead>
                <tbody className="stagger-enter">
                  {Object.entries(groupedReference)
                    .sort(([a], [b]) => Number(a) - Number(b))
                    .map(([cls, classAccounts]) => {
                      const classNum = Number(cls)
                      const open = expandedCatalogClasses.has(classNum) || !!searchQuery
                      return (
                        <Fragment key={cls}>
                          {bandRow(classNum, open, () => toggleCatalogClass(classNum), 5)}
                          {open &&
                            classAccounts.map((account) => (
                              <Fragment key={account.account_number}>
                              <tr
                                className="group transition-colors duration-150 hover:bg-secondary/35"
                              >
                                <td className={cn(TD_CLASS, 'whitespace-nowrap tabular-nums')}>
                                  <AccountNumber number={account.account_number} name={account.account_name} />
                                </td>
                                <td
                                  className={cn(TD_CLASS, 'max-w-0 w-full')}
                                  title={account.description || undefined}
                                >
                                  <span className="block truncate">{account.account_name}</span>
                                </td>
                                <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground sm:table-cell')}>
                                  {account.sru_code || ''}
                                </td>
                                <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground md:table-cell')}>
                                  {typeLabel(account.account_type)}
                                </td>
                                <td className={cn(TD_CLASS, 'whitespace-nowrap text-right py-[9px]')}>
                                  {/* An account the company holds but has
                                      deactivated is NOT activated: it falls
                                      through to the button, relabelled so the
                                      user sees it is coming back, not new. */}
                                  {/* Muted text for the held state, and the
                                      add button only on hover (touch keeps
                                      it visible): a button on each of ~1300
                                      catalog rows read as noise. */}
                                  {account.is_activated && account.is_active ? (
                                    <span className="text-xs text-muted-foreground">
                                      {t('activated')}
                                    </span>
                                  ) : (
                                    <Button
                                      variant="outline"
                                      className={cn(
                                        !activatingAccounts.has(account.account_number) && HOVER_REVEAL_CLASS,
                                      )}
                                      onClick={() => activateBASAccount(account.account_number)}
                                      disabled={!canWrite}
                                      title={lockedTitle}
                                      loading={activatingAccounts.has(account.account_number)}
                                    >
                                      {!activatingAccounts.has(account.account_number) && (
                                        <PlusIcon className="h-3 w-3" />
                                      )}
                                      {account.is_activated ? t('reactivate') : t('add')}
                                    </Button>
                                  )}
                                </td>
                              </tr>
                              {failureFor(account.account_number) && (
                                <tr>
                                  <td colSpan={5} className="px-2 pb-2">
                                    <RowFailure>{failureFor(account.account_number)}</RowFailure>
                                  </td>
                                </tr>
                              )}
                              </Fragment>
                            ))}
                        </Fragment>
                      )
                    })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Footer note (concept pgnote) */}
      {!loading && totalCount > 0 && (
        <p className="px-1 text-xs tabular-nums text-muted-foreground">
          {t('footer_count', { shown: shownCount, total: totalCount })}
        </p>
      )}

      {/* Dialogs */}
      <DestructiveConfirmDialog {...confirmDialogProps} />

      <AddAccountDialog
        drawer
        open={addDialogOpen}
        onOpenChange={setAddDialogOpen}
        onCreated={refreshAll}
      />

      <PruneAccountsDialog
        open={pruneDialogOpen}
        onOpenChange={setPruneDialogOpen}
        onPruned={refreshAll}
      />

      {editAccount && (
        <EditAccountDialog
          open={!!editAccount}
          onOpenChange={(open) => { if (!open) setEditAccount(null) }}
          account={editAccount}
          onSaved={refreshAll}
        />
      )}
    </div>
  )
}
