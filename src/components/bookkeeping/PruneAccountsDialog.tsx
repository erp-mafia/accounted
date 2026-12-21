'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { CheckCircleIcon, MagnifyingGlassIcon, TrashIcon } from '@/components/icons'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'

interface PruneCandidate {
  account_number: string
  account_name: string
  account_class: number
  plan_type: string | null
  is_active: boolean
  in_bas_reference: boolean
}

interface PruneAccountsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called after a successful prune so the parent can refetch the chart. */
  onPruned: () => void
}

/**
 * Bulk deletion of unused accounts. Fetches the server-computed deletable set
 * (dry run) and presents it in two groups - imported/custom accounts and
 * untouched accounts from the seeded base plan. Nothing is preselected:
 * deletion is opt-in per account or per group. Used accounts never appear
 * here; the server re-verifies every guard at execute time anyway.
 */
export function PruneAccountsDialog({ open, onOpenChange, onPruned }: PruneAccountsDialogProps) {
  const t = useTranslations('chart_of_accounts')
  const tCommon = useTranslations('common')
  const { toast } = useToast()
  const { dialogProps: confirmDialogProps, confirm } = useDestructiveConfirm()

  const [loading, setLoading] = useState(false)
  // The dry run failed: said in the dialog with "Försök igen" (Stil v3 states).
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [candidates, setCandidates] = useState<PruneCandidate[]>([])
  const [usedCount, setUsedCount] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [searchQuery, setSearchQuery] = useState('')
  const [isDeleting, setIsDeleting] = useState(false)
  const [failure, setFailure] = useDialogFailure(open)

  // Grouping only: imported/manually added accounts (the typical cleanup
  // target) are listed separately from unused accounts in the seeded base
  // plan, so users see what came from an import at a glance.
  const isImportedOrCustom = useCallback(
    (c: PruneCandidate) => !c.in_bas_reference || c.plan_type === 'full_bas',
    [],
  )

  useEffect(() => {
    if (!open) return
    let cancelled = false
    async function load() {
      setLoading(true)
      setLoadFailed(false)
      setCandidates([])
      setSelected(new Set())
      setSearchQuery('')
      try {
        const res = await fetch('/api/bookkeeping/accounts/prune', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dry_run: true }),
        })
        if (!res.ok) throw new Error()
        const { data } = await res.json()
        if (cancelled) return
        const deletable: PruneCandidate[] = data?.deletable ?? []
        setCandidates(deletable)
        setUsedCount((data?.used ?? []).length)
        // Nothing starts selected - deletion is opt-in per account (or per
        // group via the header checkbox), never a preloaded default.
      } catch {
        if (!cancelled) setLoadFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [open, loadAttempt])

  // Charts bloated by an import easily reach hundreds of candidates - filter
  // by number or name, same semantics as the kontoplan page search. Selection
  // is keyed by account number, so it survives filter changes; the confirm
  // button always shows the true selected count.
  const filteredCandidates = useMemo(() => {
    if (!searchQuery) return candidates
    const q = searchQuery.toLowerCase()
    return candidates.filter(
      (c) => c.account_number.includes(q) || c.account_name.toLowerCase().includes(q),
    )
  }, [candidates, searchQuery])

  const customGroup = useMemo(
    () => filteredCandidates.filter(isImportedOrCustom),
    [filteredCandidates, isImportedOrCustom],
  )
  const seedGroup = useMemo(
    () => filteredCandidates.filter((c) => !isImportedOrCustom(c)),
    [filteredCandidates, isImportedOrCustom],
  )

  // Master toggle spans both groups, scoped to the current filter so it only
  // ever selects what the user can actually see.
  const allFilteredChecked =
    filteredCandidates.length > 0 &&
    filteredCandidates.every((c) => selected.has(c.account_number))

  function toggleAccount(accountNumber: string) {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(accountNumber)) {
        next.delete(accountNumber)
      } else {
        next.add(accountNumber)
      }
      return next
    })
  }

  function toggleGroup(group: PruneCandidate[], checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const c of group) {
        if (checked) {
          next.add(c.account_number)
        } else {
          next.delete(c.account_number)
        }
      }
      return next
    })
  }

  async function handlePrune() {
    setFailure(null)
    if (selected.size === 0) return
    const confirmed = await confirm({
      title: t('prune_confirm_title', { count: selected.size }),
      description: t('prune_confirm_body'),
      confirmLabel: t('prune_confirm', { count: selected.size }),
      cancelLabel: tCommon('cancel'),
    })
    if (!confirmed) return
    setIsDeleting(true)
    try {
      const res = await fetch('/api/bookkeeping/accounts/prune', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dry_run: false, account_numbers: [...selected] }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        // `new Error(body.error)` collapses the canonical envelope
        // `{ error: { code, message } }` to "[object Object]" and loses the
        // route's own reason (an account still referenced by a posted entry
        // is refused with a specific message). Map the body plus the status.
        setFailure(getUserErrorMessage(body, { statusCode: res.status }))
        return
      }
      const deleted: string[] = body?.data?.deleted ?? []
      const skipped: string[] = [
        ...(body?.data?.skipped ?? []),
        ...(body?.data?.not_found ?? []),
      ]
      toast({
        title: t('toast_pruned_title'),
        description:
          skipped.length > 0
            ? t('toast_pruned_with_skipped', { deleted: deleted.length, skipped: skipped.length })
            : t('toast_pruned_description', { deleted: deleted.length }),
      })
      onPruned()
      onOpenChange(false)
    } catch (err) {
      setFailure(err instanceof Error && getUserErrorMessage(err) ? getUserErrorMessage(err) : t('toast_prune_failed'))
    } finally {
      setIsDeleting(false)
    }
  }

  function renderGroup(group: PruneCandidate[], titleKey: 'prune_group_custom' | 'prune_group_seed', hintKey: 'prune_group_custom_hint' | 'prune_group_seed_hint') {
    if (group.length === 0) return null
    const allChecked = group.every((c) => selected.has(c.account_number))
    return (
      <div className="space-y-2">
        <div className="flex items-start gap-3">
          <Checkbox
            checked={allChecked}
            onCheckedChange={(checked) => toggleGroup(group, checked === true)}
            className="mt-1"
            aria-label={t(titleKey)}
          />
          <div>
            <p className="text-sm font-medium">
              {t(titleKey)}{' '}
              <span className="text-muted-foreground tabular-nums">({group.length})</span>
            </p>
            <p className="text-xs text-muted-foreground">{t(hintKey)}</p>
          </div>
        </div>
        <div className="w-full divide-y-hairline">
          {group.map((c) => (
            <label
              key={c.account_number}
              className="flex min-w-0 items-center gap-3 px-3 py-2 text-sm cursor-pointer hover:bg-secondary/60 transition-colors duration-150"
            >
              <Checkbox
                checked={selected.has(c.account_number)}
                onCheckedChange={() => toggleAccount(c.account_number)}
              />
              <span className="font-mono tabular-nums text-muted-foreground w-14 shrink-0">
                {c.account_number}
              </span>
              <span className="min-w-0 flex-1 truncate">{c.account_name}</span>
              {!c.is_active && (
                <span className="ml-auto text-xs text-muted-foreground shrink-0">
                  {t('prune_inactive_badge')}
                </span>
              )}
            </label>
          ))}
        </div>
      </div>
    )
  }

  return (
    <>
    <Dialog open={open} onOpenChange={(v) => !isDeleting && onOpenChange(v)}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{t('prune_title')}</DialogTitle>
          <DialogDescription>{t('prune_description')}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <LateReveal className="space-y-3 py-4" aria-label={t('prune_loading')}>
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-4 w-4/6" />
            <Skeleton className="h-4 w-5/6" />
          </LateReveal>
        ) : loadFailed ? (
          <LoadError title={t('prune_load_failed')} onRetry={() => setLoadAttempt((n) => n + 1)} />
        ) : candidates.length === 0 ? (
          <EmptyState tone="done" icon={CheckCircleIcon} title={t('prune_empty')} />
        ) : (
          // min-w-0: DialogContent is a grid, and grid items default to
          // min-width auto - without this, the nowrap (truncate) account
          // names propagate their full width up and blow the dialog open
          // horizontally instead of truncating.
          <div className="min-w-0 space-y-3">
            <div className="relative">
              <MagnifyingGlassIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder={t('search_placeholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9"
              />
            </div>
            {filteredCandidates.length > 0 && (
              <label className="flex items-center gap-3 text-sm cursor-pointer">
                <Checkbox
                  checked={allFilteredChecked}
                  onCheckedChange={(checked) => toggleGroup(filteredCandidates, checked === true)}
                  aria-label={t('prune_select_all')}
                />
                <span className="font-medium">
                  {t('prune_select_all')}{' '}
                  <span className="text-muted-foreground tabular-nums">
                    ({filteredCandidates.length})
                  </span>
                </span>
              </label>
            )}
            <div className="space-y-4 max-h-[60vh] overflow-y-auto overflow-x-hidden pr-1">
              {filteredCandidates.length === 0 ? (
                // No hits: one muted line with the quiet way back.
                <p className="py-3 text-[13px] text-muted-foreground">
                  {t('no_matches')}{' '}
                  <button type="button" className={QUIET_LINK_CLASS} onClick={() => setSearchQuery('')}>
                    {tCommon('clear_search')}
                  </button>
                </p>
              ) : (
                <>
                  {renderGroup(customGroup, 'prune_group_custom', 'prune_group_custom_hint')}
                  {renderGroup(seedGroup, 'prune_group_seed', 'prune_group_seed_hint')}
                </>
              )}
              {usedCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('prune_used_note', { count: usedCount })}
                </p>
              )}
            </div>
          </div>
        )}

        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={isDeleting}>
            {tCommon('cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={handlePrune}
            disabled={loading || selected.size === 0}
            loading={isDeleting}
          >
            {!isDeleting && <TrashIcon className="h-3.5 w-3.5" />}
            {t('prune_confirm', { count: selected.size })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <DestructiveConfirmDialog {...confirmDialogProps} />
    </>
  )
}
