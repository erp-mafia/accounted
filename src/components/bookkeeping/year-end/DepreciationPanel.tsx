'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Badge } from '@/components/ui/badge'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatCurrency, formatRowAmount } from '@/lib/utils'
import { useToast } from '@/components/ui/use-toast'
import type { Asset } from '@/types'
import type {
  TaxDepreciationMethod as TaxMethod,
  TaxDepreciationRule as TaxRule,
} from '@/lib/bokslut/assets/tax-depreciation'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { parseAmountInput } from '@/lib/money'

interface ProposalItem {
  asset: Asset
  amount: number
  netBookValueAfter: number
  proRated: boolean
  existingScheduleId?: string
  existingJournalEntryId?: string | null
}

interface Proposal {
  fiscalPeriod: { id: string; name: string; period_start: string; period_end: string }
  items: ProposalItem[]
  totalAmount: number
}

interface TaxAlternative {
  rule: TaxRule | 'restvarde_25'
  rate: number | null
  deduction: number
  closingTaxValue: number
}

interface TaxResult {
  openingTaxValue: number
  additions: number
  disposals: number
  basis: number
  maximumDeduction: number
  deduction: number
  closingTaxValue: number
  excessDisposals: number
  alternatives: TaxAlternative[]
}

interface TaxView {
  status:
    | 'needs_previous_period'
    | 'needs_period_history'
    | 'needs_method'
    | 'needs_opening_value'
    | 'needs_rule'
    | 'ready'
  method: TaxMethod | null
  selectedRule: TaxRule | null
  methodLocked: boolean
  openingTaxValue: number | null
  openingSource: 'saved' | 'previous_period' | 'previous_period_required' | 'manual_required'
  periodMonths: number
  eligibleAssetCount: number
  excludedAssetCount: number
  excludedCategories: string[]
  cohortHistoryComplete: boolean
  incompleteCohortCount: number
  takenOverAdditions?: number
  result: TaxResult | null
  snapshot: { deduction: number } | null
  isStale: boolean
}

interface DepreciationPanelProps {
  periodId: string
  /** Called after a successful post: parent refetches dispositions because
   *  posted avskrivningar change the result which affects bolagsskatt etc. */
  onPosted: () => void
  onTaxDirtyChange?: (dirty: boolean) => void
}

export function DepreciationPanel({ periodId, onPosted, onTaxDirtyChange }: DepreciationPanelProps) {
  const { toast } = useToast()
  const [proposal, setProposal] = useState<Proposal | null>(null)
  const [tax, setTax] = useState<TaxView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [posting, setPosting] = useState(false)
  // Why the last posting stopped: said in the card, which stays, since what
  // was posted before it stopped stands and the rest can be posted again.
  const [postError, setPostError] = useState<string | null>(null)
  const [taxDirty, setTaxDirty] = useState(false)
  const { canWrite, lockedTitle } = useViewerLock()
  const t = useTranslations('depreciation_panel')
  const tCommon = useTranslations('common')

  const handleTaxDirtyChange = useCallback((dirty: boolean) => {
    setTaxDirty(dirty)
    onTaxDirtyChange?.(dirty)
  }, [onTaxDirtyChange])

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/depreciation`)
      const body = await res.json()
      if (!res.ok) {
        setError(getUserErrorMessage(body?.error) ?? t('load_failed'))
        return
      }
      setProposal(body.data as Proposal)
      setTax(body.data.tax as TaxView)
    } catch (err) {
      setError(err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error'))
    } finally {
      setLoading(false)
    }
  }, [periodId, t, tCommon])

  useEffect(() => {
    void load()
  }, [load])

  const handlePost = useCallback(async () => {
    if (taxDirty) {
      setPostError(t('save_tax_first'))
      return
    }
    setPostError(null)
    setPosting(true)
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/depreciation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const body = await res.json()
      if (!res.ok) {
        setPostError(getUserErrorMessage(body?.error) ?? t('post_failed'))
        onPosted()
        await load()
        return
      }
      const posted = body.data?.posted?.length ?? 0
      toast({ title: t('posted_toast', { count: posted }) })
      onPosted()
      await load()
    } catch (err) {
      setPostError(err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error'))
    } finally {
      setPosting(false)
    }
  }, [periodId, onPosted, load, toast, taxDirty, t, tCommon])

  if (loading) {
    return (
      <LateReveal className="space-y-2">
        <Skeleton className="h-5 w-1/3" />
        <Skeleton className="h-20 w-full" />
      </LateReveal>
    )
  }

  // Nothing loaded yet: the load failed, say so in place with a retry.
  if (error && !proposal) {
    return <LoadError title={error} onRetry={() => void load()} />
  }

  if (error) {
    return (
      <Card>
        <CardContent className="text-destructive">{error}</CardContent>
      </Card>
    )
  }

  if (!proposal) return null

  const taxPanel = tax ? (
    <TaxDepreciationCard
      periodId={periodId}
      view={tax}
      onSaved={load}
      onDirtyChange={handleTaxDirtyChange}
    />
  ) : null

  const allPosted =
    proposal.items.length > 0 && proposal.items.every((i) => Boolean(i.existingJournalEntryId))
  const anyPending =
    proposal.items.length > 0 && proposal.items.some((i) => !i.existingJournalEntryId)

  if (proposal.items.length === 0) {
    return (
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('plan_title')}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {t.rich('plan_empty', {
              link: (chunks) => (
                <Link href="/assets" className="text-primary hover:underline">
                  {chunks}
                </Link>
              ),
            })}
          </CardContent>
        </Card>
        {taxPanel}
      </div>
    )
  }

  return (
    <div className="space-y-4">
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1">
            <CardTitle className="text-base">{t('plan_title')}</CardTitle>
            <p className="text-sm text-muted-foreground mt-1">
              {t('plan_assets_count', { count: proposal.items.length })}{' '}
              {allPosted ? t('plan_all_posted') : t('plan_posts_separately')}
            </p>
          </div>
          <p className="font-display text-2xl tabular-nums shrink-0">
            {formatCurrency(proposal.totalAmount)}
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('col_asset')}</TableHead>
              <TableHead className="text-right">{t('col_depreciation')}</TableHead>
              <TableHead className="text-right">{t('col_book_value_after')}</TableHead>
              <TableHead>{t('col_status')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {proposal.items.map((item) => (
              <TableRow key={item.asset.id}>
                <TableCell className="text-sm">{item.asset.name}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatRowAmount(item.amount)}
                  {item.proRated && (
                    <span className="block text-xs text-muted-foreground">{t('pro_rata')}</span>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatRowAmount(item.netBookValueAfter)}
                </TableCell>
                <TableCell>
                  {item.existingJournalEntryId ? (
                    <span className="text-xs text-muted-foreground">{t('status_posted')}</span>
                  ) : (
                    <Badge variant="outline">{t('status_proposed')}</Badge>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>

        <RowFailure>{postError}</RowFailure>
        {anyPending && (
          <div className="flex justify-end">
            <Button onClick={handlePost} disabled={!canWrite || taxDirty} loading={posting} title={lockedTitle}>
              {posting ? t('posting') : t('post_all')}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
    {taxPanel}
    </div>
  )
}

function TaxDepreciationCard({
  periodId,
  view,
  onSaved,
  onDirtyChange,
}: {
  periodId: string
  view: TaxView
  onSaved: () => Promise<void>
  onDirtyChange?: (dirty: boolean) => void
}) {
  const { toast } = useToast()
  const tTaxPlan = useTranslations('tax_depreciation_plan')
  const t = useTranslations('depreciation_panel')
  const tCommon = useTranslations('common')
  const [method, setMethod] = useState<TaxMethod>(view.method ?? 'rakenskapsenlig')
  const [rule, setRule] = useState<TaxRule>(view.selectedRule ?? 'huvudregel_30')
  const [openingValue, setOpeningValue] = useState(
    view.openingTaxValue === null ? '' : String(view.openingTaxValue),
  )
  const [electedDeduction, setElectedDeduction] = useState(
    view.snapshot ? String(view.snapshot.deduction) : '',
  )
  const [bookConformityConfirmed, setBookConformityConfirmed] = useState(false)
  const [preview, setPreview] = useState<TaxView | null>(null)
  const [dirty, setDirty] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [saving, setSaving] = useState(false)
  const { canWrite, lockedTitle } = useViewerLock()
  const [saveError, setSaveError] = useState<string | null>(null)
  const requestVersion = useRef(0)
  const saveSequence = useRef(0)

  useEffect(() => {
    requestVersion.current += 1
    setMethod(view.method ?? 'rakenskapsenlig')
    setRule(view.selectedRule ?? 'huvudregel_30')
    setOpeningValue(view.openingTaxValue === null ? '' : String(view.openingTaxValue))
    setElectedDeduction(view.snapshot ? String(view.snapshot.deduction) : '')
    setBookConformityConfirmed(false)
    setPreview(null)
    setDirty(false)
  }, [view])

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const resetCalculatedDraft = () => {
    setPreview(null)
    setElectedDeduction('')
    setBookConformityConfirmed(false)
    setSaveError(null)
    setDirty(true)
  }

  const restoreSavedValues = () => {
    requestVersion.current += 1
    setMethod(view.method ?? 'rakenskapsenlig')
    setRule(view.selectedRule ?? 'huvudregel_30')
    setOpeningValue(view.openingTaxValue === null ? '' : String(view.openingTaxValue))
    setElectedDeduction(view.snapshot ? String(view.snapshot.deduction) : '')
    setBookConformityConfirmed(false)
    setPreview(null)
    setPreviewing(false)
    setSaving(false)
    setSaveError(null)
    setDirty(false)
  }

  const parseOpening = (): number | null => {
    if (openingValue.trim() === '') {
      setSaveError(t('tax_opening_required'))
      return null
    }
    const opening = parseAmountInput(openingValue)
    if (opening === null || opening < 0) {
      setSaveError(t('tax_opening_negative'))
      return null
    }
    return opening
  }

  const loadPreview = async () => {
    setSaveError(null)
    const opening = parseOpening()
    if (opening === null) return
    setDirty(true)
    setPreviewing(true)
    const version = ++requestVersion.current
    try {
      const query = new URLSearchParams({
        tax_method: method,
        opening_tax_value: String(opening),
      })
      if (method === 'rakenskapsenlig') query.set('tax_rule', rule)
      const response = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/depreciation?${query.toString()}`,
      )
      const body = await response.json()
      if (version !== requestVersion.current) return
      if (!response.ok) {
        setSaveError(getUserErrorMessage(body?.error ?? body) ?? t('tax_preview_failed'))
        return
      }
      const nextPreview = body.data.tax as TaxView
      setPreview(nextPreview)
      setElectedDeduction(
        nextPreview.result ? String(nextPreview.result.maximumDeduction) : '',
      )
      setBookConformityConfirmed(false)
      setDirty(true)
    } catch (err) {
      if (version !== requestVersion.current) return
      setSaveError(err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error'))
    } finally {
      if (version === requestVersion.current) setPreviewing(false)
    }
  }

  const save = async () => {
    setSaveError(null)
    const opening = parseOpening()
    if (opening === null) return
    const calculation = preview ?? (dirty && view.result ? view : null)
    if (!calculation?.result) {
      setSaveError(t('tax_calculate_first'))
      return
    }
    if (electedDeduction.trim() === '') {
      setSaveError(t('tax_deduction_required'))
      return
    }
    const deduction = parseAmountInput(electedDeduction)
    if (deduction === null || deduction < 0) {
      setSaveError(t('tax_deduction_negative'))
      return
    }
    if (deduction > calculation.result.maximumDeduction) {
      setSaveError(t('tax_deduction_above_max'))
      return
    }
    if (method === 'rakenskapsenlig' && !bookConformityConfirmed) {
      setSaveError(t('tax_confirm_conformity'))
      return
    }
    setSaving(true)
    const version = ++requestVersion.current
    const saveId = ++saveSequence.current
    try {
      const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/depreciation`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method,
          ...(method === 'rakenskapsenlig' ? { selected_rule: rule } : {}),
          opening_tax_value: opening,
          elected_deduction: deduction,
          ...(method === 'rakenskapsenlig'
            ? { book_conformity_confirmed: bookConformityConfirmed }
            : {}),
        }),
      })
      const body = await response.json()
      if (version !== requestVersion.current) return
      if (!response.ok) {
        setSaveError(getUserErrorMessage(body?.error) ?? t('tax_save_failed'))
        return
      }
      toast({ title: t('tax_saved_toast') })
      setDirty(false)
      await onSaved()
    } catch (err) {
      if (version !== requestVersion.current) return
      setSaveError(err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error'))
    } finally {
      // A successful save triggers onSaved -> parent load -> new view prop,
      // which bumps requestVersion before this finally runs. Gate on the
      // save sequence instead so the card never stays stuck busy after its
      // own save completes.
      if (saveId === saveSequence.current) setSaving(false)
    }
  }

  const calculation = dirty ? preview : view
  const result = calculation?.result ?? null
  const controlsBusy = previewing || saving
  const formBlocked = view.openingSource === 'previous_period_required'

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="text-base">{t('tax_title')}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">{t('tax_description')}</p>
            <p className="mt-1 text-xs text-muted-foreground">{t('tax_description_save')}</p>
          </div>
          {dirty && <Badge variant="warning">{t('tax_badge_unsaved')}</Badge>}
          {!dirty && view.snapshot && !view.isStale && (
            <span className="text-xs text-muted-foreground">{t('tax_badge_saved')}</span>
          )}
          {!dirty && view.isStale && <Badge variant="warning">{t('tax_badge_stale')}</Badge>}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {view.openingSource === 'previous_period_required' && (
          <p className="text-sm text-destructive" role="alert">{t('tax_previous_year_required')}</p>
        )}
        {view.status === 'needs_period_history' && (
          <p className="text-sm text-destructive" role="alert">{t('tax_needs_period_history')}</p>
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="tax-depreciation-method">{t('tax_method')}</Label>
            <Select
              value={method}
              onValueChange={(value) => {
                setMethod(value as TaxMethod)
                resetCalculatedDraft()
              }}
              disabled={view.methodLocked || controlsBusy || formBlocked}
            >
              <SelectTrigger id="tax-depreciation-method"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="rakenskapsenlig">{t('tax_method_rakenskapsenlig')}</SelectItem>
                <SelectItem value="restvarde">{t('tax_method_restvarde')}</SelectItem>
              </SelectContent>
            </Select>
            {view.methodLocked && (
              <p className="text-xs text-muted-foreground">{t('tax_method_locked')}</p>
            )}
          </div>
          {method === 'rakenskapsenlig' && (
            <div className="space-y-2">
              <Label htmlFor="tax-depreciation-rule">{t('tax_rule')}</Label>
              <Select
                value={rule}
                onValueChange={(value) => {
                  setRule(value as TaxRule)
                  resetCalculatedDraft()
                }}
                disabled={controlsBusy || formBlocked}
              >
                <SelectTrigger id="tax-depreciation-rule"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="huvudregel_30">{t('tax_rule_huvudregel_30')}</SelectItem>
                  <SelectItem value="kompletteringsregel_20">{t('tax_rule_kompletteringsregel_20')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="tax-opening-value">{t('tax_opening_value')}</Label>
            <Input
              id="tax-opening-value"
              type="number"
              min="0"
              step="0.01"
              value={openingValue}
              onChange={(event) => {
                setOpeningValue(event.target.value)
                resetCalculatedDraft()
              }}
              disabled={
                view.openingSource === 'previous_period'
                || formBlocked
                || controlsBusy
              }
              className="tabular-nums"
            />
            {view.openingSource === 'previous_period' && (
              <p className="text-xs text-muted-foreground">{t('tax_opening_from_previous')}</p>
            )}
          </div>
        </div>

        {dirty && !preview && (
          <p className="rounded-lg p-3 text-sm text-muted-foreground bg-control shadow-raised">
            {t('tax_settings_changed')}
          </p>
        )}

        {result && (
          <>
            <div className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg p-4 text-sm sm:grid-cols-3 bg-control shadow-raised">
              <TaxValue label={t('tax_value_opening')} value={result.openingTaxValue} />
              <TaxValue label={t('tax_value_additions')} value={result.additions} />
              <TaxValue label={t('tax_value_disposals')} value={-result.disposals} />
              <TaxValue label={t('tax_value_basis')} value={result.basis} />
              <TaxValue label={t('tax_value_max_deduction')} value={-result.maximumDeduction} />
              {!dirty && view.snapshot ? (
                <TaxValue label={t('tax_value_saved_deduction')} value={-result.deduction} strong />
              ) : (
                <TaxValue label={t('tax_value_lowest')} value={result.closingTaxValue} strong />
              )}
            </div>
            {method === 'rakenskapsenlig' && (
              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">{t('tax_comparison')}</p>
                {result.alternatives.map((alternative) => (
                  <div key={alternative.rule} className="flex justify-between text-sm">
                    <span>{t(alternative.rule === 'huvudregel_30' ? 'tax_alternative_30' : 'tax_alternative_20')}</span>
                    <span className="tabular-nums">
                      {t('tax_alternative_left', { amount: formatCurrency(alternative.closingTaxValue) })}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {dirty && (
              <div className="space-y-2">
                <Label htmlFor="tax-elected-deduction">{t('tax_elected_deduction')}</Label>
                <Input
                  id="tax-elected-deduction"
                  type="number"
                  min="0"
                  max={result.maximumDeduction}
                  step="0.01"
                  value={electedDeduction}
                  onChange={(event) => setElectedDeduction(event.target.value)}
                  disabled={controlsBusy}
                  className="max-w-xs tabular-nums"
                />
                <p className="text-xs text-muted-foreground">{t('tax_elected_deduction_hint')}</p>
              </div>
            )}
            {dirty && method === 'rakenskapsenlig' && (
              <div className="flex items-start gap-2 rounded-lg p-3 bg-control shadow-raised">
                <Checkbox
                  id="tax-book-conformity"
                  checked={bookConformityConfirmed}
                  onCheckedChange={(checked) => setBookConformityConfirmed(checked === true)}
                  disabled={controlsBusy}
                />
                <Label htmlFor="tax-book-conformity" className="cursor-pointer text-sm leading-5">
                  {t('tax_conformity_confirm')}
                </Label>
              </div>
            )}
          </>
        )}

        {view.excludedAssetCount > 0 && (
          <p className="text-xs text-muted-foreground">
            {t('tax_excluded_assets', { count: view.excludedAssetCount })}
          </p>
        )}
        {((calculation ?? view).takenOverAdditions ?? 0) > 0 && (
          <p className="text-xs text-muted-foreground">
            {tTaxPlan('taken_over_additions', { amount: formatCurrency((calculation ?? view).takenOverAdditions ?? 0) })}
          </p>
        )}
        {result && result.excessDisposals > 0 && (
          <p className="text-xs text-destructive">
            {t('tax_excess_disposals', { amount: formatCurrency(result.excessDisposals) })}
          </p>
        )}
        <RowFailure>{saveError}</RowFailure>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-muted-foreground">
            {t('tax_pool_summary', { count: view.eligibleAssetCount, months: view.periodMonths })}
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            {dirty && (
              <Button
                type="button"
                variant="ghost"
                onClick={restoreSavedValues}
                disabled={controlsBusy}
                className="w-full sm:w-auto"
              >
                {t('tax_restore')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={loadPreview}
              disabled={
                saving
                || formBlocked
              }
              loading={previewing}
              className="w-full sm:w-auto"
            >
              {t('tax_calculate')}
            </Button>
            <Button
              type="button"
              onClick={save}
              title={lockedTitle}
              disabled={
                !canWrite
                || !dirty
                || !result
                || formBlocked
              }
              loading={saving}
              className="w-full sm:w-auto"
            >
              {t('tax_save')}
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  )
}

function TaxValue({ label, value, strong = false }: { label: string; value: number; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`tabular-nums ${strong ? 'font-medium' : ''}`}>{formatCurrency(value)}</p>
    </div>
  )
}
