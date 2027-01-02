'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { StepBar } from '@/components/ui/step-bar'
import { Badge } from '@/components/ui/badge'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ArrowRightIcon, CheckCircleIcon, ExclamationTriangleIcon } from '@/components/icons'
import { formatCurrency, formatDate, intlDateLocale } from '@/lib/utils'
import { BOLAGSSKATT_RATE } from '@/lib/reports/ink2/corporate-tax'
import { useToast } from '@/components/ui/use-toast'
import { AttnLine } from '@/components/ui/attn-line'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DepreciationPanel } from './DepreciationPanel'
import { EfDeclarationSection } from './EfDeclarationSection'
import { DeferredTaxCard } from './DeferredTaxCard'
import { Ink2ConfirmedFigures } from '@/components/reports/Ink2ConfirmedFigures'
import { Ink2ShareSales } from '@/components/reports/Ink2ShareSales'
import { Ink2UpplysningQuestions } from '@/components/reports/Ink2UpplysningQuestions'
import { LossCarryforwardRegister, LossRegisterDeficitHint } from './LossCarryforwardRegister'
import type {
  BolagsskattBasis,
  CompletedDisposition,
  DispositionsProposal,
  ProposedDisposition,
  DispositionKind,
  TaxAdjustmentSnapshot,
} from '@/lib/bokslut/types'
import { TAX_BASE_CHOICE_KINDS } from '@/lib/bokslut/types'
import {
  createTaxAdjustmentDraft,
  shownTaxAdjustments,
  taxAdjustmentInput,
  taxAdjustmentsDiffer,
  withTaxAdjustmentEdit,
  type TaxAdjustmentDraft,
  type TaxAdjustmentEdit,
} from '@/lib/bokslut/tax-provision/tax-adjustment-draft'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { filesIncomeReturn, supportsCorporateTaxDispositions } from '@/lib/company/entity-type'
import { explainZeroedTax } from '@/lib/bokslut/zeroed-tax'

interface DispositionsStepProps {
  periodId: string
  onBack: () => void
  onContinue: () => void
  onNavigationBlockedChange?: (blocked: boolean) => void
}

interface UiState {
  /** kind → user-controlled selection state */
  selections: Record<string, { accept: boolean; overrideAmount?: number; lockedSkip: boolean }>
}

/**
 * Phase 2 bokslutsdispositioner step. Fetches proposals from the dispositions
 * API, lets the user adjust amounts (or skip) per proposal, then POSTs the
 * accepted ones. Mandatory p-fond reversals (cohort ≥ 6 years old) cannot be
 * skipped: checkbox stays disabled-on.
 *
 * A form without corporate tax dispositions gets an empty `proposals` array
 * from the server; this step then renders the form's own section (the
 * NE-bilaga inputs when it files an NE return, otherwise a short note) and
 * lets the user continue.
 */
export function DispositionsStep({
  periodId,
  onBack,
  onContinue,
  onNavigationBlockedChange,
}: DispositionsStepProps) {
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const t = useTranslations('dispositions_tax_basis')
  const tCommon = useTranslations('common')
  const [proposal, setProposal] = useState<DispositionsProposal | null>(null)
  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const [ui, setUi] = useState<UiState>({ selections: {} })
  const [posting, setPosting] = useState(false)
  const [postError, setPostError] = useState<string | null>(null)
  const [savingAdjustments, setSavingAdjustments] = useState(false)
  const [adjustmentError, setAdjustmentError] = useState<string | null>(null)
  const [adjustmentEdit, setAdjustmentEdit] = useState<TaxAdjustmentEdit | null>(null)
  const [shareSalesUnsaved, setShareSalesUnsaved] = useState(false)
  const [giftUnsaved, setGiftUnsaved] = useState(false)
  const [deferredTaxUnsaved, setDeferredTaxUnsaved] = useState(false)
  const [taxDepreciationDirty, setTaxDepreciationDirty] = useState(false)
  // The choices the shown tax was computed on ('' = every card as proposed;
  // null = on something that is no longer saved, so it is read again).
  const [previewedQuery, setPreviewedQuery] = useState<string | null>('')
  // A failed recompute, with the choices it was for: shown only while they still are.
  const [previewError, setPreviewError] = useState<{ query: string; message: string } | null>(null)
  const [previewAttempt, setPreviewAttempt] = useState(0)
  // How many times a card has asked for a recompute: an answer asked for before the latest one is out of date.
  const recomputes = useRef(0)
  const [registerOpening, setRegisterOpening] = useState(0)
  // The booked tax the user has asked to storno, while the confirm is open.
  const [reverseTarget, setReverseTarget] = useState<CompletedDisposition | null>(null)
  const wantedQuery = proposal ? previewQuery(proposal, ui) : ''
  const previewStale = wantedQuery !== previewedQuery
  const savedAdjustments = useMemo(() => createTaxAdjustmentDraft(proposal?.taxAdjustments), [proposal])
  const taxAdjustmentDraft = useMemo(
    () => withTaxAdjustmentEdit(savedAdjustments, adjustmentEdit),
    [savedAdjustments, adjustmentEdit],
  )
  // The step books on what is saved: it waits while a card shows something else.
  const unsavedCard = taxAdjustmentsDiffer(taxAdjustmentInput(savedAdjustments), taxAdjustmentInput(taxAdjustmentDraft))
    ? 'adjustments'
    : shareSalesUnsaved
      ? 'share_sales'
      : giftUnsaved
        ? 'gift'
        : deferredTaxUnsaved
          ? 'deferred_tax'
          : null

  useEffect(() => {
    onNavigationBlockedChange?.(taxDepreciationDirty)
  }, [onNavigationBlockedChange, taxDepreciationDirty])

  useEffect(() => () => onNavigationBlockedChange?.(false), [onNavigationBlockedChange])

  /** Shows a proposal computed on the choices in `query` (null: on something that has changed since, so it is read again). What the user has chosen, typed or ticked here stays. */
  const showProposal = useCallback((data: DispositionsProposal, query: string | null) => {
    setProposal(data)
    setUi((prev) => keepSelections(data, prev))
    setPreviewedQuery(query)
    // A recompute still on its way was read before this one: it is dropped, and asked again.
    setPreviewAttempt((n) => n + 1)
  }, [])

  /** Reads the proposals again after a card has saved, with the cards left in place: an amount typed on another and not saved stays. */
  const recompute = useCallback(() => {
    recomputes.current += 1
    setPreviewedQuery(null)
    setPreviewAttempt((n) => n + 1)
  }, [])

  /** The year's result has changed: the register reads the result it offers only when it is opened, so it is opened again. */
  const resultChanged = useCallback(() => {
    recompute()
    setRegisterOpening((n) => n + 1)
  }, [recompute])

  // ---- Fetch proposals ----
  const loadProposals = useCallback(async () => {
    setLoading(true)
    setFetchError(null)
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/bokslutsdispositioner`,
      )
      const body = await res.json()
      if (!res.ok) {
        setFetchError(getUserErrorMessage(body?.error) ?? t('step_load_failed'))
        return
      }
      showProposal(body.data as DispositionsProposal, '')
    } catch {
      setFetchError(t('step_load_failed'))
    } finally {
      setLoading(false)
    }
  }, [periodId, showProposal, t])

  const handleSaveAdjustments = useCallback(async () => {
    setSavingAdjustments(true)
    setAdjustmentError(null)
    const askedAt = recomputes.current
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/bokslutsdispositioner`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...taxAdjustmentInput(taxAdjustmentDraft),
            shownAdjustments: taxAdjustmentInput(savedAdjustments),
          }),
        },
      )
      const body = await res.json()
      if (!res.ok) {
        if (body?.error?.code === 'TAX_ADJUSTMENTS_CHANGED') setPreviewedQuery(null)
        setAdjustmentError(
          getUserErrorMessage(body?.error) ?? t('step_adjustments_save_failed'),
        )
        return
      }
      showProposal(body.data as DispositionsProposal, askedAt === recomputes.current ? '' : null)
      // What was changed while the save ran is not saved.
      setAdjustmentEdit((now) => ({ before: taxAdjustmentDraft, draft: withTaxAdjustmentEdit(savedAdjustments, now) }))
      toast({
        title: t('step_adjustments_saved_title'),
        description: t('step_adjustments_saved_description'),
      })
    } catch (err) {
      setAdjustmentError(
        err instanceof Error
          ? getUserErrorMessage(err)
          : t('step_adjustments_save_failed'),
      )
    } finally {
      setSavingAdjustments(false)
    }
  }, [periodId, taxAdjustmentDraft, savedAdjustments, showProposal, toast, t])

  useEffect(() => {
    void loadProposals()
  }, [loadProposals])

  // The tax, its basis and the verdict on a booked tax rest on the choices on
  // the cards before it: the server recomputes them when a choice changes, so
  // the tax shown is the tax "Bokför valda dispositioner" books.
  useEffect(() => {
    if (!previewStale) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/bookkeeping/fiscal-periods/${periodId}/bokslutsdispositioner${wantedQuery ? `?${wantedQuery}` : ''}`,
          { signal: controller.signal },
        )
        const body = await res.json()
        if (!res.ok) {
          setPreviewError({ query: wantedQuery, message: getUserErrorMessage(body?.error) ?? t('recompute_failed') })
          return
        }
        showProposal(body.data as DispositionsProposal, wantedQuery)
        setPreviewError(null)
      } catch {
        if (!controller.signal.aborted) setPreviewError({ query: wantedQuery, message: t('recompute_failed') })
      }
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [periodId, wantedQuery, previewStale, previewAttempt, showProposal, t])

  // ---- POST accepted dispositions ----
  const handleCommit = useCallback(async () => {
    if (!proposal || previewStale || unsavedCard) return
    if (taxDepreciationDirty) {
      setPostError(t('step_save_depreciation_first'))
      return
    }
    if (proposal.completedDispositions?.some((item) => item.status === 'needs_correction')) return
    setPosting(true)
    setPostError(null)
    try {
      const items = buildPostItems(proposal, ui)
      if (items.length === 0) {
        // Nothing selected: just move on
        onContinue()
        return
      }
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/bokslutsdispositioner`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items,
          ...(proposal.taxAdjustments ? { shownAdjustments: taxAdjustmentInput(savedAdjustments) } : {}),
        }),
      })
      const body = await res.json()
      if (!res.ok) {
        if (body?.error?.code === 'TAX_ADJUSTMENTS_CHANGED') setPreviewedQuery(null)
        setPostError(getUserErrorMessage(body?.error) ?? t('step_post_failed'))
        return
      }
      const created = body.data?.created ?? []
      toast({
        title: t('step_posted_count', { count: created.length }),
        description: t('step_posted_description'),
      })
      onContinue()
    } catch (err) {
      setPostError(err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error'))
    } finally {
      setPosting(false)
    }
  }, [proposal, savedAdjustments, ui, periodId, onContinue, toast, taxDepreciationDirty, previewStale, unsavedCard, t, tCommon])

  // ---- Storno of the step's own voucher (the tax, the avsättning); it is then proposed again ----
  const reverseBooked = useCallback(async (): Promise<string | null> => {
    const voucher = reverseTarget?.reversibleVoucher
    if (!voucher) return null
    const kind = reverseTarget.kind
    try {
      const res = await fetch(`/api/bookkeeping/journal-entries/${voucher.id}/reverse`, { method: 'POST' })
      const body = await res.json().catch(() => null)
      if (!res.ok) return getUserErrorMessage(body?.error) ?? t('reverse_booked_failed', { kind })
    } catch (err) {
      return getUserErrorMessage(err, { fallback: t('reverse_booked_failed', { kind }) })
    }
    toast({
      title: t('reverse_booked_done', { kind, voucher: voucher.voucher }),
      description: t('reverse_booked_done_next', { kind }),
    })
    setPostError(null)
    // Not awaited: the dialog closes now, the step shows its own loading.
    void loadProposals()
    return null
  }, [reverseTarget, loadProposals, t, toast])

  // ---- Render branches ----
  if (loading) {
    return (
      <LateReveal className="space-y-3">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-20 w-full" />
      </LateReveal>
    )
  }

  if (fetchError) {
    return <LoadError title={fetchError} onRetry={() => void loadProposals()} />
  }

  if (!proposal) return null

  const correctionRequired = proposal.completedDispositions?.find(
    (item) => item.status === 'needs_correction',
  )
  const hasCorrectionRequired = correctionRequired !== undefined
  // Why "Bokför valda dispositioner" is off while something booked has to be
  // corrected: shown under the button whenever it holds.
  const correctionHint = correctionRequired
    ? t(correctionRequired.reversibleVoucher ? 'reverse_booked_first' : 'correct_booked_first', { kind: correctionRequired.kind })
    : undefined
  const unsavedHint = unsavedCard ? t('unsaved_first', { card: unsavedCard }) : undefined

  // By capability, never by form name. Depreciation applies to every form
  // (skattemässig hanteras separat). A form that files an NE return replaces
  // the corporate dispositioner with the NE-bilaga declaration section; a
  // form that files INK3 (ideell förening) is pointed at the INK3 underlag,
  // where its tax adjustments and taxable/exempt split are prepared; a form
  // with neither gets a note that nothing further is prepared for it yet.
  if (!supportsCorporateTaxDispositions(proposal.entityType)) {
    const fiscalYear = parseInt(proposal.fiscalPeriod.period_end.slice(0, 4), 10)
    const incomeReturn = filesIncomeReturn(proposal.entityType)
    return (
      <div className="space-y-6">
        <DepreciationPanel
          periodId={periodId}
          onPosted={() => void loadProposals()}
          onTaxDirtyChange={setTaxDepreciationDirty}
        />
        {incomeReturn === 'NE' ? (
          <EfDeclarationSection
            fiscalPeriodId={periodId}
            bookedSurplus={proposal.netResultBefore}
            fiscalYear={fiscalYear}
          />
        ) : incomeReturn === 'INK3' ? (
          <Card>
            <CardContent className="text-sm text-muted-foreground">
              {t('step_ink3_note')}{' '}
              <Link
                href="/reports/ink3-declaration"
                className="text-foreground underline underline-offset-[3px]"
              >
                {t('step_open_ink3')}
              </Link>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="text-sm text-muted-foreground">
              {t('step_no_dispositions_form')}
            </CardContent>
          </Card>
        )}
        {taxDepreciationDirty && (
          <p className="text-sm text-attn" role="status">
            {t('step_save_depreciation_before_leaving')}
          </p>
        )}
        <StepBar>
          <Button
            variant="ghost"
            onClick={onBack}
            disabled={taxDepreciationDirty}
          >
            {tCommon('back')}
          </Button>
          <Button
            onClick={onContinue}
            disabled={taxDepreciationDirty}
            title={
              taxDepreciationDirty
                ? t('step_save_depreciation_to_continue')
                : undefined
            }
          >
            {t('step_next_preview')}
          </Button>
        </StepBar>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <DepreciationPanel
        periodId={periodId}
        onPosted={resultChanged}
        onTaxDirtyChange={setTaxDepreciationDirty}
      />
      {/* The figure the dispositions start from, as one meta line; the
          instructions live behind the wizard's "?". */}
      <p className="px-1 text-xs text-muted-foreground">
        {t('step_result_before')}{' '}
        <span className="tabular-nums text-foreground">
          {formatCurrency(proposal.netResultBefore)}
        </span>
      </p>

      {proposal.taxAdjustments && (
        <TaxAdjustmentsCard
          snapshot={proposal.taxAdjustments}
          draft={taxAdjustmentDraft}
          taxProposal={proposal.proposals.find((item) => item.kind === 'bolagsskatt')}
          taxBasis={proposal.taxBasis}
          saving={savingAdjustments}
          error={adjustmentError}
          onChange={(draft) => setAdjustmentEdit({ before: savedAdjustments, draft })}
          onSave={() => void handleSaveAdjustments()}
        />
      )}

      {/* INK2S 8040/8041 and 8044/8045, which the books cannot show; the INK2 page asks them too, also once the year is closed. */}
      {filesIncomeReturn(proposal.entityType) === 'INK2' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('uppdragstagare_title')}</CardTitle>
          </CardHeader>
          <CardContent>
            <Ink2UpplysningQuestions periodId={periodId} />
          </CardContent>
        </Card>
      )}

      {/* INK2S 4.7: what each share sale sold, asked here so the bolagsskatt
          booked in this step is the tax on what the declaration files. */}
      {proposal.shareSales && proposal.shareSales.sales.length > 0 && (
        <div className="rounded-lg border p-4 text-sm text-muted-foreground">
          <Ink2ShareSales
            periodId={periodId}
            shareSales={proposal.shareSales}
            onSaved={resultChanged}
            onUnsavedChange={setShareSalesUnsaved}
          />
        </div>
      )}

      {/* INK2 1.16: the underlag whose 20,6 % comes off the bolagsskatt this
          step books, saved where the INK2 page keeps it. */}
      {proposal.giftReduction && (
        <div className="rounded-lg border p-4">
          <Ink2ConfirmedFigures
            periodId={periodId}
            figures={[proposal.giftReduction.figure]}
            onSaved={recompute}
            onUnsavedChange={setGiftUnsaved}
            title={t('gift_title')}
            intro={t('gift_help', { year: String(proposal.giftReduction.year) })}
            notes={{
              entered: t('gift_entered', { year: String(proposal.giftReduction.year) }),
              confirmed: t('gift_confirmed', { amount: formatCurrency(proposal.giftReduction.reduction) }),
            }}
          />
        </div>
      )}

      {/* The underskottsregister (IL 40 kap.) next to the 4.14 a it
          prefills: present only while BOLAGET_COMPANY_IDS opens it. */}
      {proposal.taxAdjustments?.lossRegister && (
        <LossCarryforwardRegister key={registerOpening} periodId={periodId} onSaved={recompute} />
      )}

      {proposal.deferredTax && (
        <DeferredTaxCard
          periodId={periodId}
          snapshot={proposal.deferredTax}
          // Another card may have saved while this one did: read again rather than trust the answer.
          onSaved={(next) => showProposal(next, null)}
          onUnsavedChange={setDeferredTaxUnsaved}
        />
      )}

      {/* Attention is ochre sentences, not cards (conventions 6 and 12):
          every disposition warning in one block. */}
      {proposal.warnings && proposal.warnings.length > 0 && (
        <div role="status" className="space-y-1 px-1">
          {proposal.warnings.map((warning) => (
            <AttnLine key={warning}>{warning}</AttnLine>
          ))}
        </div>
      )}

      {(proposal.completedDispositions ?? []).map((completed) => (
        <Card key={`completed-${completed.kind}`}>
          <CardHeader>
            <div className="flex items-start justify-between gap-4">
              <div>
                <CardTitle className="text-base">{completed.label}</CardTitle>
                {completed.description && (
                  <p className="text-sm text-muted-foreground mt-1">{completed.description}</p>
                )}
                {completed.status === 'booked' ? (
                  <span className="mt-2 inline-flex items-center gap-1 text-xs text-muted-foreground">
                    <CheckCircleIcon className="h-3.5 w-3.5" />
                    {t('step_already_booked')}
                  </span>
                ) : (
                  <Badge variant="warning" className="mt-2 gap-1">
                    <ExclamationTriangleIcon className="h-3.5 w-3.5" />
                    {t('step_needs_correction')}
                  </Badge>
                )}
              </div>
              <p className="font-display text-2xl tabular-nums shrink-0">
                {formatCurrency(completed.amount)}
              </p>
            </div>
          </CardHeader>
          {completed.warnings.length > 0 && (
            <CardContent className="space-y-2">
              {completed.warnings.map((warning) => (
                <p key={warning} className="text-sm text-attn">{warning}</p>
              ))}
              {completed.reversibleVoucher && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setReverseTarget(completed)}
                  disabled={!canWrite}
                  title={lockedTitle}
                >
                  {t('reverse_booked', { kind: completed.kind })}
                </Button>
              )}
            </CardContent>
          )}
        </Card>
      ))}

      <ConfirmDialog
        open={reverseTarget !== null}
        onOpenChange={(open) => {
          if (!open) setReverseTarget(null)
        }}
        title={t('reverse_booked_confirm_title', { kind: reverseTarget?.kind ?? 'bolagsskatt' })}
        description={
          reverseTarget?.reversibleVoucher
            ? t('reverse_booked_confirm', {
                kind: reverseTarget.kind,
                voucher: reverseTarget.reversibleVoucher.voucher,
                amount: formatCurrency(reverseTarget.amount),
                date: formatDate(reverseTarget.reversibleVoucher.date),
              })
            : undefined
        }
        confirmLabel={t('reverse_booked', { kind: reverseTarget?.kind ?? 'bolagsskatt' })}
        onConfirm={reverseBooked}
      />

      {proposal.proposals.length === 0
        && (proposal.completedDispositions ?? []).length === 0 && (
          <Card>
            <CardContent className="text-sm text-muted-foreground">
              {t('step_none_needed')}
            </CardContent>
          </Card>
        )}

      {proposal.proposals.map((p, i) => {
        const key = proposalKey(p, i)
        const sel = ui.selections[key]
        if (!sel) return null
        return (
          <ProposalCard
            key={key}
            proposal={p}
            description={
              p.kind === 'bolagsskatt' ? zeroedTaxDescription(proposal.taxBasis, t) : undefined
            }
            accept={sel.accept}
            overrideAmount={sel.overrideAmount}
            lockedSkip={sel.lockedSkip}
            onChange={(next) => {
              setUi((prev) => ({
                selections: { ...prev.selections, [key]: { ...sel, ...next } },
              }))
            }}
          />
        )
      })}

      {previewStale && previewError?.query === wantedQuery && (
        <LoadError
          title={previewError.message}
          onRetry={() => {
            setPreviewError(null)
            setPreviewAttempt((n) => n + 1)
          }}
        />
      )}

      {postError && (
        <Card>
          <CardContent className="text-sm text-destructive">{postError}</CardContent>
        </Card>
      )}

      {taxDepreciationDirty && (
        <p className="text-sm text-attn" role="status">
          {t('step_save_depreciation_before_leaving')}
        </p>
      )}

      {hasCorrectionRequired && (
        <p className="text-sm text-attn" role="status">
          {correctionHint}
        </p>
      )}

      {unsavedHint && (
        <p className="text-sm text-attn" role="status">
          {unsavedHint}
        </p>
      )}

      <StepBar>
        <Button
          variant="ghost"
          onClick={onBack}
          disabled={posting || taxDepreciationDirty}
        >
          {tCommon('back')}
        </Button>
        <Button
          onClick={handleCommit}
          disabled={!canWrite || hasCorrectionRequired || taxDepreciationDirty || unsavedCard !== null || previewStale}
          loading={posting}
          title={
            lockedTitle ??
            (taxDepreciationDirty
              ? t('step_save_depreciation_to_continue')
              : correctionHint ?? unsavedHint)
          }
        >
          {posting ? (
            t('step_posting')
          ) : (
            <>
              {t('step_post_selected')} <ArrowRightIcon className="h-4 w-4" />
            </>
          )}
        </Button>
      </StepBar>
    </div>
  )
}

function TaxAdjustmentsCard({
  snapshot,
  draft,
  taxProposal,
  taxBasis,
  saving,
  error,
  onChange,
  onSave,
}: {
  snapshot: TaxAdjustmentSnapshot
  draft: TaxAdjustmentDraft
  taxProposal?: ProposedDisposition
  taxBasis?: BolagsskattBasis
  saving: boolean
  error: string | null
  onChange: (draft: TaxAdjustmentDraft) => void
  onSave: () => void
}) {
  const { canWrite, lockedTitle } = useViewerLock()
  const detected = shownTaxAdjustments(snapshot)
  const t = useTranslations('dispositions_tax_basis')
  // The rate from its one home (lib/reports/ink2/corporate-tax), written the reader's way.
  const taxRateLabel = new Intl.NumberFormat(intlDateLocale(useLocale()), { style: 'percent', maximumFractionDigits: 1 }).format(BOLAGSSKATT_RATE)
  const computation = taxProposal?.computation
  // The proposals the preview counts on but has not booked: they lead from
  // the result in the books to the result after dispositions (accounted#180).
  const pending = taxBasis?.pending ?? []

  return (
    <Card>
      <CardHeader>
        {/* What återläggningar do (and do not) touch lives behind the
            wizard's "?" on this step. */}
        <CardTitle className="text-base">{t('adj_title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        {detected.length > 0 && (
          <div className="space-y-3">
            <Label>{t('adj_detected')}</Label>
            {detected.map((item) => {
              const account = item.accountNumber
              return (
                <div key={item.sourceKey} className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <Checkbox
                      id={`tax-adjustment-${account}`}
                      checked={draft.detectedAccounts[account] ?? item.included}
                      onCheckedChange={(checked) =>
                        onChange({
                          ...draft,
                          detectedAccounts: {
                            ...draft.detectedAccounts,
                            [account]: Boolean(checked),
                          },
                        })
                      }
                    />
                    <Label htmlFor={`tax-adjustment-${account}`} className="cursor-pointer">
                      {t('adj_detected_account', { account, description: item.description })}
                    </Label>
                  </div>
                  <span className="tabular-nums font-medium">{formatCurrency(item.amount)}</span>
                </div>
              )
            })}
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="manual-non-deductible">{t('adj_non_deductible')}</Label>
            <Input
              id="manual-non-deductible"
              type="number"
              min="0"
              step="0.01"
              value={draft.nonDeductibleExpenses}
              onChange={(event) =>
                onChange({ ...draft, nonDeductibleExpenses: event.target.value })
              }
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="manual-non-taxable">{t('adj_non_taxable')}</Label>
            <Input
              id="manual-non-taxable"
              type="number"
              min="0"
              step="0.01"
              value={draft.nonTaxableIncome}
              onChange={(event) => onChange({ ...draft, nonTaxableIncome: event.target.value })}
            />
          </div>
          {/* INK2S 4.14 a. The only way in for a company whose earlier years
              live in another system: the deficit is not in these books. */}
          <div className="space-y-2">
            <Label htmlFor="manual-deficit-carryforward">
              {t('adj_deficit')}
            </Label>
            <Input
              id="manual-deficit-carryforward"
              type="number"
              min="0"
              step="0.01"
              value={draft.deficitCarryforward}
              onChange={(event) =>
                onChange({ ...draft, deficitCarryforward: event.target.value })
              }
            />
            <p className="text-xs text-muted-foreground">
              {t('adj_deficit_hint')}
            </p>
            <LossRegisterDeficitHint register={snapshot.lossRegister} />
          </div>
        </div>

        {computation && (
          <div className="border-t-hairline pt-3 text-sm space-y-1">
            {taxBasis && pending.length > 0 && (
              <>
                <CalculationRow label={t('booked_result')} amount={taxBasis.bookedResultBeforeTax} />
                {pending.map((item) => (
                  <CalculationRow
                    key={`${item.kind}:${item.label}`}
                    label={item.label}
                    amount={Math.abs(item.resultEffect)}
                    prefix={item.resultEffect > 0 ? '+' : '-'}
                  />
                ))}
              </>
            )}
            <CalculationRow label={t('calc_result_after')} amount={numberValue(computation.resultBeforeTax)} />
            <CalculationRow label={t('calc_non_deductible')} amount={numberValue(computation.nonDeductibleExpenses)} prefix="+" />
            <CalculationRow label={t('calc_non_taxable')} amount={numberValue(computation.nonTaxableIncome)} prefix="-" />
            {numberValue(computation.deficitCarryforward) > 0 && (
              <CalculationRow label={t('calc_deficit')} amount={numberValue(computation.deficitCarryforward)} prefix="-" />
            )}
            <CalculationRow label={t('calc_taxable_result')} amount={numberValue(computation.taxableResultClamped)} strong />
            <CalculationRow label={t('calc_corporate_tax', { rate: taxRateLabel })} amount={numberValue(computation.taxBeforeGiftReduction)} strong={numberValue(computation.giftReduction) === 0} />
            {numberValue(computation.giftReduction) > 0 && (
              <>
                <CalculationRow label={t('calc_gift_reduction')} amount={numberValue(computation.giftReduction)} prefix="-" />
                <CalculationRow label={t('calc_tax_to_book')} amount={numberValue(computation.taxAmount)} strong />
              </>
            )}
          </div>
        )}

        <RowFailure>{error}</RowFailure>
        <Button type="button" variant="outline" onClick={onSave} loading={saving} disabled={!canWrite} title={lockedTitle}>
          {t('adj_save')}
        </Button>
      </CardContent>
    </Card>
  )
}

function CalculationRow({
  label,
  amount,
  prefix = '',
  strong = false,
}: {
  label: string
  amount: number
  prefix?: string
  strong?: boolean
}) {
  return (
    <div className={`flex justify-between gap-4 ${strong ? 'font-medium' : ''}`}>
      <span>{label}</span>
      <span className="tabular-nums">{prefix}{formatCurrency(amount)}</span>
    </div>
  )
}

function ProposalCard({
  proposal,
  description,
  accept,
  overrideAmount,
  lockedSkip,
  onChange,
}: {
  proposal: ProposedDisposition
  /** Replaces the server's description (the 0 kr bolagsskatt, in the user's language). */
  description?: string
  accept: boolean
  overrideAmount: number | undefined
  lockedSkip: boolean
  onChange: (next: { accept?: boolean; overrideAmount?: number }) => void
}) {
  const t = useTranslations('dispositions_tax_basis')
  const amount = chosenAmount(proposal, overrideAmount)

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1">
            <CardTitle className="text-base">{proposal.label}</CardTitle>
            <p className="text-sm text-muted-foreground mt-1">{description ?? proposal.description}</p>
            {proposal.required && (
              <Badge variant="warning" className="mt-2 gap-1">
                <ExclamationTriangleIcon className="h-3.5 w-3.5" /> {t('proposal_required')}
              </Badge>
            )}
          </div>
          <p className="font-display text-2xl tabular-nums shrink-0">
            {formatCurrency(amount)}
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {proposal.warnings.map((w, i) => (
          <p key={i} className="text-sm text-attn">
            {w}
          </p>
        ))}
        {isOverridable(proposal) && (
          <div className="flex items-center gap-3">
            <Label htmlFor={`amount-${proposal.kind}`} className="text-sm shrink-0">
              {t('proposal_amount_label')}
            </Label>
            <Input
              id={`amount-${proposal.kind}`}
              type="number"
              step="1"
              className="max-w-[180px] tabular-nums"
              min={0}
              max={proposal.amount}
              value={amount}
              onChange={(e) => {
                const value = parseInt(e.target.value, 10)
                onChange({ overrideAmount: Number.isFinite(value) ? Math.max(0, value) : 0 })
              }}
            />
          </div>
        )}
        <div className="flex items-center gap-2 pt-1">
          <Checkbox
            id={`accept-${proposal.kind}`}
            checked={accept}
            disabled={lockedSkip}
            onCheckedChange={(checked) => onChange({ accept: Boolean(checked) })}
          />
          <Label
            htmlFor={`accept-${proposal.kind}`}
            className="text-sm cursor-pointer select-none"
          >
            {accept ? t('proposal_accept') : t('proposal_skip')}
            {lockedSkip && (
              <span className="text-muted-foreground ml-2 text-xs">{t('proposal_cannot_skip')}</span>
            )}
          </Label>
        </div>
      </CardContent>
    </Card>
  )
}

/**
 * The 0 kr bolagsskatt card in the user's language: the proposals that take
 * the tax to 0 kr, with what each takes off the result, the tax without them
 * and the way to pay tax this year. Undefined when no proposal zeroes it.
 */
function zeroedTaxDescription(
  basis: BolagsskattBasis | undefined,
  t: ReturnType<typeof useTranslations<'dispositions_tax_basis'>>,
): string | undefined {
  const zeroed = explainZeroedTax(basis)
  if (!zeroed) return undefined
  const list = zeroed.zeroedBy
    .map((item) => `${item.label} (${item.resultEffect > 0 ? '+' : '-'}${formatCurrency(Math.abs(item.resultEffect))})`)
    .join(', ')
  const sentences = [t('zeroed_by', { list })]
  if (zeroed.taxWithout !== null) {
    sentences.push(t('zeroed_without', { amount: formatCurrency(zeroed.taxWithout) }))
  }
  if (zeroed.canSkip) sentences.push(t('zeroed_skip'))
  return sentences.join(' ')
}

function isOverridable(proposal: ProposedDisposition): boolean {
  // Bolagsskatt and SLP are derived from posted entries: overriding the amount
  // would silently break the journal posting (the calculator would still
  // recompute server-side). p-fond avsättning and överavskrivningar take a
  // desired amount as input, so editing is meaningful. p-fond återföring is
  // composed of mandatory cohorts and isn't safely editable from a single
  // amount field.
  return (
    proposal.kind === 'periodiseringsfond_avsattning'
    || (
      proposal.kind === 'overavskrivningar'
      && (proposal.signedAmount ?? proposal.amount) > 0
    )
  )
}

/**
 * The amount a card shows and books: the one typed, never above the proposal.
 * The proposal is the most the year allows, and it follows what is saved.
 */
function chosenAmount(proposal: ProposedDisposition, typed: number | undefined): number {
  return typed !== undefined && isOverridable(proposal) ? Math.min(typed, proposal.amount) : proposal.amount
}

function proposalKey(p: ProposedDisposition, index = 0): string {
  // For återföring there can be multiple cards (one per cohort): disambiguate
  // by including the line account in the key. For other kinds, the kind is
  // unique, and keying by it alone keeps each card's choice when a re-computed
  // proposal adds or drops a card before it (the bolagsskatt card does).
  if (p.kind === 'periodiseringsfond_ateforing') {
    return `${p.kind}:${p.lines[0]?.account_number ?? index}`
  }
  return p.kind
}

interface PostItem {
  kind: DispositionKind
  [key: string]: unknown
}

function buildPostItems(proposal: DispositionsProposal, ui: UiState): PostItem[] {
  const items: PostItem[] = []
  // Group återföring entries: server expects a single item with a `returns`
  // map keyed by cohort account.
  const ateforingReturns: Record<string, number> = {}
  for (const p of proposal.proposals) {
    const key = proposalKey(p, proposal.proposals.indexOf(p))
    const sel = ui.selections[key]
    if (!sel || !sel.accept) continue

    switch (p.kind) {
      case 'bolagsskatt':
        items.push({ kind: 'bolagsskatt' })
        break
      case 'sarskild_loneskatt':
        items.push({ kind: 'sarskild_loneskatt' })
        break
      case 'uppskjuten_skatt_kap29':
        items.push({ kind: 'uppskjuten_skatt_kap29' })
        break
      case 'fond_for_utvecklingsutgifter':
        items.push({ kind: 'fond_for_utvecklingsutgifter' })
        break
      case 'periodiseringsfond_avsattning': {
        // 0 kr is no avsättning: the POST takes a positive amount only.
        const desiredAmount = chosenAmount(p, sel.overrideAmount)
        if (desiredAmount <= 0) break
        items.push({ kind: 'periodiseringsfond_avsattning', desiredAmount })
        break
      }
      case 'periodiseringsfond_ateforing': {
        const account = p.lines[0]?.account_number
        if (account) ateforingReturns[account] = p.amount
        break
      }
      case 'overavskrivningar': {
        const signedDefault = p.signedAmount ?? p.amount
        const amount = chosenAmount(p, sel.overrideAmount)
        // An increase of 0 kr is none: the POST refuses it.
        if (signedDefault > 0 && amount <= 0) break
        items.push({ kind: 'overavskrivningar', additionalAmount: signedDefault < 0 ? -Math.abs(amount) : amount })
        break
      }
    }
  }
  if (Object.keys(ateforingReturns).length > 0) {
    items.push({ kind: 'periodiseringsfond_ateforing', returns: ateforingReturns })
  }
  return items
}

/**
 * The choices buildPostItems sends, as the preview's query: the kinds left
 * out and the amounts typed where they differ from the proposal. '' when
 * every card is as proposed, the snapshot the first load already shows.
 */
function previewQuery(proposal: DispositionsProposal, ui: UiState): string {
  const items = buildPostItems(proposal, ui)
  const params = new URLSearchParams()
  const skipped = TAX_BASE_CHOICE_KINDS.filter(
    (kind) =>
      proposal.proposals.some((p) => p.kind === kind)
      && !items.some((item) => item.kind === kind),
  )
  if (skipped.length > 0) params.set('skip', skipped.join(','))
  const avsattning = items.find((item) => item.kind === 'periodiseringsfond_avsattning')
  const proposedAvsattning = proposal.proposals.find((p) => p.kind === 'periodiseringsfond_avsattning')
  if (avsattning && avsattning.desiredAmount !== proposedAvsattning?.amount) {
    params.set('avsattning', String(avsattning.desiredAmount))
  }
  const overavskrivning = items.find((item) => item.kind === 'overavskrivningar')
  const proposedOveravskrivning = proposal.proposals.find((p) => p.kind === 'overavskrivningar')
  if (
    overavskrivning
    && proposedOveravskrivning
    && overavskrivning.additionalAmount
      !== (proposedOveravskrivning.signedAmount ?? proposedOveravskrivning.amount)
  ) {
    params.set('overavskrivningar', String(overavskrivning.additionalAmount))
  }
  return params.toString()
}

/**
 * Every card is accepted, at its proposed amount, until the user chooses
 * otherwise. A re-computed proposal keeps those choices, also for a card it
 * drops: a card that comes back (the bolagsskatt card does) keeps the user's
 * untick. An amount nobody typed is no choice: it follows the proposal. A card
 * that has become mandatory is no choice either.
 */
function keepSelections(proposal: DispositionsProposal, prev: UiState): UiState {
  const selections = { ...prev.selections }
  proposal.proposals.forEach((item, index) => {
    const key = proposalKey(item, index)
    const lockedSkip = Boolean(item.required)
    const kept = prev.selections[key]
    selections[key] = { ...kept, accept: lockedSkip || (kept?.accept ?? true), lockedSkip }
  })
  return { selections }
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
