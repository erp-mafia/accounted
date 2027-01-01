'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, CardContent } from '@/components/ui/card'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { AttnLine } from '@/components/ui/attn-line'
import { EmptyState } from '@/components/ui/empty-state'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { FyPicker } from '@/components/common/FyPicker'
import { CloseImportedYearsOffer } from '@/components/import/CloseImportedYearsOffer'
import { ImportWizardRail } from '@/components/import/ImportWizardRail'
import { mapWithConcurrency } from '@/lib/concurrency'
import { postDocumentForm } from '@/lib/documents/direct-upload'
import { filesOfTypes } from '@/lib/documents/picked-file'
import { sourceRefText } from '@/lib/documents/filename-voucher-ref'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { ACTIVE_COMPANY_CHANGED, noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { cn, formatDate } from '@/lib/utils'
import { DocumentArrowUpIcon, FolderOpenIcon, SpinnerIcon } from '@/components/icons'
import type { FiscalPeriod } from '@/types'
import { FIELD_CLASS, FIELD_LINE_CLASS } from '@/components/ui/field-classes'
import { Checkbox } from '@/components/ui/checkbox'
import type {
  UnderlagPlan,
  UnderlagPlanCandidate,
  UnderlagPlanRow,
  UnderlagPlanStatus,
} from '@/lib/documents/underlag-import'

// UnderlagImportWizard
//
// Attaches a folder of receipt files to verifikat that a SIE import already
// created, by reading the source voucher reference out of each filename
// (`A31_<id>.pdf`). Deliberately NOT a step inside the SIE wizard: the receipts
// usually arrive later, from a different export, and a migration must not be
// blocked on having them ready.
//
// The plan is built from filenames alone and shown in full before anything is
// uploaded. Attaching a document to a posted verifikat makes it
// räkenskapsinformation, which cannot be re-pointed afterwards (BFL 7 kap), so
// nothing is ever attached without the user seeing exactly where it lands.
//
// The fiscal year is chosen first and every row resolves inside it. A filename
// carries no year and source systems restart voucher numbering annually, so
// `A31` names a verifikat only within a year. The year is the one piece of the
// mapping the files cannot supply, which is why the user supplies it.

type Step = 'select' | 'review' | 'result'

const ACCEPTED_TYPES = 'application/pdf,image/jpeg,image/png,image/webp'
const ACCEPTED_MIME = new Set(ACCEPTED_TYPES.split(','))

/**
 * Parallel attach requests during the final step. Same size as the
 * transactions page's batch actions: enough that a 300-file migration
 * finishes in a few minutes instead of a coffee break, small enough that a
 * laptop on hotel wifi does not choke on in-flight uploads.
 */
const ATTACH_CONCURRENCY = 4

/** Message keys per status, spelled out so next-intl keeps checking them. */
const STATUS_KEY: Record<UnderlagPlanStatus, string> = {
  matched: 'underlag_status_matched',
  needs_confirmation: 'underlag_status_needs_confirmation',
  ambiguous: 'underlag_status_ambiguous',
  period_locked: 'underlag_status_period_locked',
  no_match: 'underlag_status_no_match',
  unparsed: 'underlag_status_unparsed',
}

type Translate = (key: string, values?: Record<string, string | number>) => string

interface ReviewRow extends UnderlagPlanRow {
  /** Position in the batch: two folders can contribute the same filename. */
  id: string
  file: File
  selected: boolean
  targetId: string | null
  /** The user picked this target by hand, so the server skips the name check. */
  manual: boolean
  /** What the filename itself found: candidates and status are overwritten when a person places the row. */
  found: Pick<UnderlagPlanRow, 'candidates' | 'status'>
  /** The person is naming another verifikat than the one the row shows. */
  placing: boolean
  /** Free-text reference the user typed for a row they place by hand. */
  manualRef: string
  /** The lookup of that reference the row waits for. Null: none, or the person has moved on from it. */
  lookup: number | null
  /** Why the typed reference found nothing, said under its field (RowFailure). */
  refFailure: string | null
}

interface AttachOutcome {
  file_name: string
  ok: boolean
  /** Why it was refused, or what an attached file was still kept off. */
  message?: string
  /** Refused on purpose: the file is already underlag on another verifikat, and the message names it. */
  elsewhere?: boolean
  /** Not attached: the active company was switched in another tab, and the run stopped (attachInPlanOrder). */
  companyChanged?: boolean
}

/** The attach route's refusal of a file whose bytes are already underlag on another verifikat. */
export function isHeldElsewhereRefusal(body: unknown): boolean {
  return (body as { error?: { code?: unknown } } | null)?.error?.code === 'UNDERLAG_ALREADY_ELSEWHERE'
}

/**
 * The result counts. A file already underlag elsewhere is not a failure: it
 * stays where it is, by design, so it is counted apart and the run does not
 * read as broken. Nor is a file a company switch left out: nothing was wrong
 * with it, and a new run in the right company attaches it.
 */
export function attachSummary(outcomes: readonly Pick<AttachOutcome, 'ok' | 'elsewhere' | 'companyChanged'>[]): {
  linked: number
  elsewhere: number
  companyChanged: number
  failed: number
} {
  const linked = outcomes.filter((o) => o.ok).length
  const elsewhere = outcomes.filter((o) => !o.ok && o.elsewhere).length
  const companyChanged = outcomes.filter((o) => !o.ok && o.companyChanged).length
  return { linked, elsewhere, companyChanged, failed: outcomes.length - linked - elsewhere - companyChanged }
}

/**
 * The outcome of a file the attach route refused. A switch of the active
 * company in another tab is not about the file: the route's door, or the tab
 * guard before the request leaves the tab, answers ACTIVE_COMPANY_CHANGED, and
 * the tab guard is asked to check which company is active.
 */
export function refusedAttachOutcome(fileName: string, status: number, body: unknown): AttachOutcome {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  if (code === ACTIVE_COMPANY_CHANGED) {
    noteActiveCompanyChanged(code)
    return { file_name: fileName, ok: false, companyChanged: true }
  }
  return {
    file_name: fileName,
    ok: false,
    message: getErrorMessage(body, { statusCode: status }),
    elsewhere: isHeldElsewhereRefusal(body),
  }
}

/**
 * Attach the rows a few at a time, the outcomes in plan order. A company
 * switch in another tab refuses every file left the same way, so the first
 * such outcome stops the run: the files already sent finish, the rest are not
 * sent and read as left out by the switch. A new run in the right company
 * attaches them, and attaches nothing twice (the route converges on one
 * document per verifikat and content).
 */
export async function attachInPlanOrder<R extends { file_name: string }>(
  rows: readonly R[],
  attach: (row: R) => Promise<AttachOutcome>,
): Promise<AttachOutcome[]> {
  let companyChanged = false
  return mapWithConcurrency(rows, ATTACH_CONCURRENCY, async (row) => {
    if (companyChanged) return { file_name: row.file_name, ok: false, companyChanged: true }
    const outcome = await attach(row)
    if (outcome.companyChanged) companyChanged = true
    return outcome
  })
}

/** Statuses whose single resolved target is safe to pre-select. */
function isPreselected(status: UnderlagPlanStatus): boolean {
  return status === 'matched'
}

type SelectableRow = Pick<ReviewRow, 'selected' | 'targetId'>

/**
 * The header box over "Ta med": all, some or none of the rows that have a
 * verifikat are ticked. Rows without one (no match, locked year, ambiguous
 * before a pick) cannot be ticked, so they do not count.
 */
export function includeAllState(rows: readonly SelectableRow[]): 'all' | 'some' | 'none' {
  const selectable = rows.filter((row) => row.targetId)
  const ticked = selectable.filter((row) => row.selected).length
  if (selectable.length === 0 || ticked === 0) return 'none'
  return ticked === selectable.length ? 'all' : 'some'
}

/**
 * Tick or clear every row that has a verifikat in one click. A folder whose
 * filenames carry no series lands every row on "Bekräfta", and users ticked
 * them one at a time: up to ~450 clicks in one session. The verifikat stays
 * in view on each row, and the run still asks before attaching.
 */
export function setIncludeAll<T extends SelectableRow>(rows: readonly T[], selected: boolean): T[] {
  return rows.map((row) => (row.targetId && row.selected !== selected ? { ...row, selected } : row))
}

/** The verifikat to propose out of a row's candidates: the only one, when its year is open. */
function onlyOpenTarget(candidates: readonly UnderlagPlanCandidate[]): string | null {
  const only = candidates.length === 1 ? candidates[0] : null
  return only && !only.period_locked ? only.journal_entry_id : null
}

/**
 * Open the field for another verifikat on a row whose filename found the wrong
 * ones. The found target goes at once: the person has just said it is not that
 * one, so neither "Ta med" on every row nor the run may attach it while they type.
 */
export function startPlacing(): Pick<
  ReviewRow,
  'placing' | 'manualRef' | 'lookup' | 'refFailure' | 'targetId' | 'selected'
> {
  return { placing: true, manualRef: '', lookup: null, refFailure: null, targetId: null, selected: false }
}

/** Typing lets go of the lookup under way: its answer is about a reference that no longer stands in the field. */
export function typeManualRef(manualRef: string): Pick<ReviewRow, 'manualRef' | 'lookup' | 'refFailure'> {
  return { manualRef, lookup: null, refFailure: null }
}

/**
 * Take a lookup's answer only while the row still waits for that very lookup.
 * A late one would tick a verifikat the person has let go of, and a link to a
 * posted verifikat cannot be moved.
 */
export function settleLookup<T extends Pick<ReviewRow, 'lookup'>>(row: T, lookup: number, answer: Partial<T>): T {
  return row.lookup === lookup ? { ...row, ...answer, lookup: null } : row
}

/**
 * Cancel that field: the row is back to what its filename found, unticked.
 * Never to a verifikat placed by hand before: the person just let go of that one.
 * The typed reference goes too: a row that found nothing keeps its field, and
 * leaving it would look up what was cancelled.
 */
export function stopPlacing(
  row: Pick<ReviewRow, 'found'>,
): Pick<
  ReviewRow,
  'candidates' | 'status' | 'manual' | 'placing' | 'manualRef' | 'lookup' | 'refFailure' | 'targetId' | 'selected'
> {
  return {
    ...row.found,
    manual: false,
    placing: false,
    manualRef: '',
    lookup: null,
    refFailure: null,
    targetId: onlyOpenTarget(row.found.candidates),
    selected: false,
  }
}

/**
 * The source label, when it differs from our own. An SIE import written
 * before crm#1599 skipped empty or voided vouchers without holding their
 * numbers, so source A46 routinely landed on A45 here, and an append or a
 * replacement continues the series. Matching is on the source number (the
 * one the filename carries), so showing only our number reads as "mapped one
 * too low" (crm#122).
 */
function differingSourceLabel(candidate: UnderlagPlanCandidate): string | null {
  const source = candidate.source_voucher_label
  if (!source) return null
  return source.toUpperCase() === (candidate.voucher_label ?? '').toUpperCase() ? null : source
}

/** "A45 (ursprungligt A46)" when the numbers differ, else just "A45". */
function candidateLabel(candidate: UnderlagPlanCandidate, t: Translate): string {
  const own = candidate.voucher_label ?? ''
  const source = differingSourceLabel(candidate)
  return source ? t('underlag_target_with_source', { label: own, source }) : own
}

/** How many of a verifikat's other parts a row names. */
const NAMED_PARTS = 3

/**
 * "även TP9, TP10": the other verifikat the file goes on, when the import booked
 * its voucher as one per month, and how many more of them it does not reach.
 */
function otherPartsLabel(candidate: UnderlagPlanCandidate, t: Translate): string | null {
  const parts = candidate.other_parts ?? []
  return [
    ...(parts.length > 0 ? [t('underlag_other_parts', {
      vouchers: parts.slice(0, NAMED_PARTS).map((part) => part.voucher_label ?? '-').join(', '),
      more: Math.max(0, parts.length - NAMED_PARTS),
    })] : []),
    ...(candidate.parts_not_found ? [t('underlag_parts_not_found', { count: candidate.parts_not_found })] : []),
  ].join(', ') || null
}

const targetOf = (row: Pick<ReviewRow, 'candidates' | 'targetId'>) =>
  row.candidates.find((candidate) => candidate.journal_entry_id === row.targetId)

/** What the attach route is told of a row: the verifikat its person approved, and the year the plan was built against. */
export function attachForm(row: Pick<ReviewRow, 'candidates' | 'targetId' | 'manual'>, planYearId: string): FormData {
  const form = new FormData()
  form.append('journal_entry_id', row.targetId as string)
  // Echoed from the server: the route refuses any target outside it, overrides included.
  form.append('fiscal_period_id', planYearId)
  if (row.manual) form.append('override', 'true')
  for (const part of targetOf(row)?.other_parts ?? []) form.append('other_part_id', part.journal_entry_id)
  return form
}

/** An attached file, with a word for each part of its voucher that it did not reach. */
export function attachedOutcome(
  row: Pick<ReviewRow, 'file_name' | 'candidates' | 'targetId'>,
  struckOn: readonly string[],
  t: Translate,
): AttachOutcome {
  const notFound = targetOf(row)?.parts_not_found
  const message = [
    ...(struckOn.length > 0 ? [t('underlag_done_struck_parts', { vouchers: struckOn.join(', '), count: struckOn.length })] : []),
    ...(notFound ? [t('underlag_done_parts_not_found', { count: notFound })] : []),
  ].join(' ')
  return { file_name: row.file_name, ok: true, ...(message ? { message } : {}) }
}

function badgeVariant(status: UnderlagPlanStatus): 'secondary' | 'warning' | 'destructive' {
  if (status === 'ambiguous' || status === 'needs_confirmation') return 'warning'
  if (status === 'period_locked') return 'destructive'
  return 'secondary'
}

/**
 * Resolve filenames server-side. Only names travel: the bytes stay here.
 * The year is an explicit argument, so a caller cannot accidentally resolve
 * against a year the user has since changed. A refusal is the caller's to
 * show: the page's for a whole batch, the row's own for one typed reference,
 * where the answer may come after the person has moved on from it.
 */
export async function fetchPlan(
  fileNames: string[],
  periodId: string,
): Promise<{ plan: UnderlagPlan } | { failure: string }> {
  const res = await fetch('/api/import/documents/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_names: fileNames, fiscal_period_id: periodId }),
  })
  const data = await res.json()
  if (!res.ok) return { failure: getErrorMessage(data, { statusCode: res.status }) }
  return { plan: data.data as UnderlagPlan }
}

export default function UnderlagImportWizard({ onBack }: { onBack?: () => void }) {
  const t = useTranslations('import')
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const lastLookup = useRef(0)

  const [step, setStep] = useState<Step>('select')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fiscalPeriodId, setFiscalPeriodId] = useState<string | null>(null)
  const [fiscalPeriod, setFiscalPeriod] = useState<FiscalPeriod | null>(null)
  /**
   * The year the CURRENT plan was resolved against, snapshotted when the plan
   * was requested. Everything downstream (summary, confirm text, manual
   * re-resolution, the attach requests) reads this, never the live picker: the
   * picker can move while a preview of 2000 filenames is in flight, and a
   * confirm dialog that reads back a different year than the plan was built
   * from is worse than no confirm dialog at all.
   */
  const [planPeriod, setPlanPeriod] = useState<FiscalPeriod | null>(null)
  const [plan, setPlan] = useState<UnderlagPlan | null>(null)
  const [rows, setRows] = useState<ReviewRow[]>([])
  const [attached, setAttached] = useState(0)
  const [outcomes, setOutcomes] = useState<AttachOutcome[]>([])

  const steps: Step[] = ['select', 'review', 'result']
  const stepLabels: Record<Step, string> = {
    select: t('underlag_step_select'),
    review: t('underlag_step_review'),
    result: t('underlag_step_result'),
  }

  const anyRenumbered = useMemo(
    () => rows.some((row) => row.candidates.some((c) => differingSourceLabel(c) !== null)),
    [rows],
  )
  const anyPlacedByHand = useMemo(() => rows.some((row) => row.can_place_by_hand), [rows])

  const selectedRows = useMemo(
    () => rows.filter((row) => row.selected && row.targetId),
    [rows],
  )
  const summary = useMemo(() => attachSummary(outcomes), [outcomes])
  // Refused, or attached with something left to say of it.
  const toRead = useMemo(() => outcomes.filter((o) => !o.companyChanged && (!o.ok || o.message)), [outcomes])

  const handleFilesSelected = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList || fileList.length === 0) return
      if (!fiscalPeriodId) return
      const files = Array.from(fileList)
      // Snapshot the year for this batch up front. The picker stays on screen
      // while the request is in flight, so state read afterwards may not be
      // the year the plan was built from.
      const batchPeriodId = fiscalPeriodId
      const batchPeriod = fiscalPeriod

      setError(null)
      setIsLoading(true)
      try {
        const answer = await fetchPlan(
          files.map((f) => f.name),
          batchPeriodId,
        )
        if ('failure' in answer) {
          setError(answer.failure)
          return
        }
        const nextPlan = answer.plan

        setPlan(nextPlan)
        setPlanPeriod(batchPeriod)
        setRows(
          nextPlan.rows.map((row, index) => ({
            ...row,
            id: `${index}:${row.file_name}`,
            file: files[index],
            selected: isPreselected(row.status),
            // A resolved-but-locked target stays unselectable: the DB trigger
            // would refuse it, so offering the checkbox would only mislead.
            targetId: row.status === 'period_locked' ? null : row.journal_entry_id,
            manual: false,
            found: { candidates: row.candidates, status: row.status },
            placing: false,
            manualRef: '',
            lookup: null,
            refFailure: null,
          })),
        )
        setStep('review')
      } catch (err) {
        setError(getErrorMessage(err))
      } finally {
        setIsLoading(false)
      }
    },
    [fiscalPeriod, fiscalPeriodId],
  )

  // Folder pick (#2189): a migration's underlag arrives as one folder, and
  // Ctrl+A in the file picker is not obvious to everyone. A directory pick
  // ignores `accept` and includes every file in the tree (Thumbs.db,
  // .DS_Store, the export tool's own CSV), so keep only the document types
  // the attach route takes before planning; the plan keys on file.name, so
  // subfolders flatten harmlessly.
  const handleFolderSelected = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return
      const picked = Array.from(fileList).filter((f) => !f.name.startsWith('.'))
      // The year stands still while the files are read: the plan is made for the one shown.
      setIsLoading(true)
      const files = await filesOfTypes(picked, ACCEPTED_MIME)
      setIsLoading(false)
      if (files.length === 0) {
        setError(t('underlag_folder_no_documents'))
        return
      }
      void handleFilesSelected(files)
    },
    [handleFilesSelected, t],
  )

  const updateRow = useCallback((id: string, patch: Partial<ReviewRow>) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  }, [])

  const includeAll = useMemo(() => includeAllState(rows), [rows])
  const anySelectable = useMemo(() => rows.some((row) => row.targetId), [rows])

  /**
   * Resolve a reference the user typed for a row whose filename said nothing,
   * or found the wrong verifikat (can_place_by_hand). Goes through the same
   * resolver as the automatic path: the user supplies the verifikat reference,
   * never a free-choice target.
   */
  const resolveManualRef = useCallback(
    async (row: ReviewRow) => {
      const ref = row.manualRef.trim()
      // An empty field stays open and the row without a target: it loses focus
      // when the person looks the number up, or ticks every row. Only Cancel
      // brings the found verifikat back (stopPlacing).
      // Enter and then leaving the field ask for the same reference twice.
      if (!ref || !plan || row.lookup !== null) return

      const lookup = ++lastLookup.current
      const settle = (answer: Partial<ReviewRow>) =>
        setRows((prev) => prev.map((r) => (r.id === row.id ? settleLookup(r, lookup, answer) : r)))
      updateRow(row.id, { lookup, refFailure: null })
      try {
        // Resolve inside the year THIS PLAN was built against, straight from
        // the server's own echo. Reading live state here would let a row join
        // the batch from a different year than every other row in it.
        const answer = await fetchPlan([ref], plan.fiscal_period_id)
        if ('failure' in answer) {
          settle({ refFailure: answer.failure })
          return
        }
        const candidates = answer.plan.rows[0]?.candidates ?? []

        if (candidates.length === 0) {
          settle({
            refFailure: `${t('underlag_manual_not_found_title')}: ${t('underlag_manual_not_found_body', { ref })}`,
          })
          return
        }

        const single = candidates.length === 1 ? candidates[0] : null
        const targetId = onlyOpenTarget(candidates)
        settle({
          candidates,
          placing: false,
          // Hand-resolved: the filename does not point there, so the server
          // cannot re-derive this target and the row carries an override.
          manual: true,
          targetId,
          selected: targetId !== null,
          // Without this the row keeps rendering "Kan inte tolkas" while
          // sitting checked and queued for an irreversible write.
          status: single
            ? single.period_locked
              ? 'period_locked'
              : 'needs_confirmation'
            : 'ambiguous',
        })
      } catch (err) {
        settle({ refFailure: `${t('underlag_manual_not_found_title')}: ${getErrorMessage(err)}` })
      }
    },
    [plan, t, updateRow],
  )

  const runAttach = useCallback(async () => {
    if (!plan) return
    // The year is named in the confirm text on purpose: it is the one input
    // the files cannot corroborate, so it is the one worth reading back.
    const ok = await confirm({
      title: t('underlag_confirm_title'),
      description: t('underlag_confirm_body', {
        count: selectedRows.length,
        year: planPeriod?.name ?? '',
        inParts: String(selectedRows.some((row) => targetOf(row)?.other_parts)),
      }),
      confirmLabel: t('underlag_confirm_action'),
      variant: 'warning',
    })
    if (!ok) return

    setIsLoading(true)
    setAttached(0)
    let results: AttachOutcome[] = []

    try {
      // A small worker pool, not one-after-another: each attach is a handful
      // of serialized round trips (auth, company, plan, storage, insert), so
      // a few hundred files took ten-plus minutes in sequence (#2188). The
      // pool keeps the storage bucket and the browser bounded, the per-file
      // counter still ticks, and the outcomes keep plan order.
      results = await attachInPlanOrder(selectedRows, async (row) => {
        let outcome: AttachOutcome
        try {
          // Over the hosted body cap the file goes straight to Storage first
          // and the route reads it from there (postDocumentForm).
          const res = await postDocumentForm('/api/import/documents/attach', attachForm(row, plan.fiscal_period_id), row.file)
          const body = await res.json().catch(() => null) as { struck_on?: string[] } | null
          outcome = res.ok
            ? attachedOutcome(row, body?.struck_on ?? [], t)
            : refusedAttachOutcome(row.file_name, res.status, body)
        } catch (err) {
          outcome = { file_name: row.file_name, ok: false, message: getErrorMessage(err) }
        }

        setAttached((n) => n + 1)
        return outcome
      })
    } finally {
      // Whatever happens above, the wizard must not stay stuck "loading":
      // that state also freezes the year picker.
      setIsLoading(false)
    }

    setOutcomes(results)
    setStep('result')

    const { linked, elsewhere, companyChanged, failed } = attachSummary(results)
    toast({
      title: t('underlag_done_title'),
      description: [
        t('underlag_done_body', { linked, failed }),
        ...(elsewhere > 0 ? [t('underlag_done_elsewhere', { count: elsewhere })] : []),
        ...(companyChanged > 0 ? [t('underlag_done_company_changed', { count: companyChanged })] : []),
      ].join(' '),
      variant: failed > 0 || companyChanged > 0 ? 'destructive' : 'default',
    })
  }, [confirm, plan, planPeriod, selectedRows, t, toast])

  // The fiscal year survives a reset but never a session: within one sitting
  // a migration is several batches from the same year's export, so in-state
  // carry-over is the convenience. Cross-session persistence is the hazard
  // (last-used is the wrong default for a user moving year by year), which is
  // why the picker neither restores nor writes localStorage on this surface.
  const reset = () => {
    setStep('select')
    setPlan(null)
    setPlanPeriod(null)
    setRows([])
    setOutcomes([])
    setAttached(0)
    setError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  return (
    <div className="space-y-6">
      <ImportWizardRail steps={steps} current={step} label={(s) => stepLabels[s]} onBack={onBack} />

      {error && <AttnLine>{error}</AttnLine>}

      {step === 'select' && (
        <Card>
          <CardContent className="space-y-6">
            <div className="space-y-2 text-sm text-muted-foreground">
              <p>{t('underlag_intro')}</p>
              <p>{t('underlag_intro_formats')}</p>
            </div>

            <div className="space-y-2">
              <p className="text-sm">{t('underlag_year_label')}</p>
              <FyPicker
                value={fiscalPeriodId}
                onChange={(id, period) => {
                  // Ignored while a preview is in flight: that request already
                  // captured a year and the plan must not disagree with the
                  // control the user is looking at.
                  if (isLoading) return
                  setFiscalPeriodId(id)
                  setFiscalPeriod(period ?? null)
                }}
                includeAllOption={false}
                // The year is the user's assertion, so it must be the user who
                // makes it, EVERY session. Defaulting to the newest year lets
                // a 2023 batch resolve against 2026; restoring last-used is
                // aimed even worse, since a multi-year migration by definition
                // moves to a different year each round. Within one sitting,
                // reset() carries the choice across batches; nothing else does.
                requireExplicitChoice
                className={isLoading ? 'pointer-events-none opacity-60' : undefined}
              />
              <p className="text-xs leading-5 text-muted-foreground">
                {t('underlag_year_help')}
              </p>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={ACCEPTED_TYPES}
              className="hidden"
              onChange={(e) => handleFilesSelected(e.target.files)}
            />
            {/* webkitdirectory is not in React's input typings but is what
                every current browser honours for a folder pick; spread so
                the attribute reaches the DOM without a type escape hatch. */}
            <input
              ref={folderInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => void handleFolderSelected(e.target.files)}
              {...({ webkitdirectory: '' } as Record<string, string>)}
            />

            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => fileInputRef.current?.click()}
                disabled={!fiscalPeriodId}
                loading={isLoading}
              >
                {!isLoading && <DocumentArrowUpIcon className="h-4 w-4" />}
                {t('underlag_pick_files')}
              </Button>
              <Button
                variant="outline"
                onClick={() => folderInputRef.current?.click()}
                disabled={isLoading || !fiscalPeriodId}
              >
                <FolderOpenIcon className="h-4 w-4" />
                {t('underlag_pick_folder')}
              </Button>
            </div>

            {/* Both the picker and the button are disabled until a year is
                chosen, and if the company has no fiscal years at all the
                picker never becomes usable. Say why rather than leave two
                dead controls on screen. */}
            {!fiscalPeriodId && (
              <p className="text-xs leading-5 text-muted-foreground">
                {t('underlag_year_required')}
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {step === 'review' && plan && (
        <div className="space-y-4">
          {plan.no_source_refs && <AttnLine>{t('underlag_no_source_refs')}</AttnLine>}
          {!plan.no_source_refs && plan.summary.period_locked > 0 && (
            <AttnLine>
              {t('underlag_locked_warning', { count: plan.summary.period_locked })}
            </AttnLine>
          )}

          <p className="text-sm text-muted-foreground">
            {t('underlag_summary', {
              matched: plan.summary.matched,
              total: plan.summary.total,
              year: planPeriod?.name ?? '',
            })}
          </p>
          {anyRenumbered && (
            <p className="text-xs leading-5 text-muted-foreground">
              {t('underlag_renumbered_hint')}
            </p>
          )}
          <PartsHints rows={rows} />
          {anyPlacedByHand && (
            <p className="text-xs leading-5 text-muted-foreground">
              {t('underlag_manual_hint')}
            </p>
          )}

          <div className="-mx-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'w-10')}>
                    <Checkbox
                      checked={includeAll === 'all' ? true : includeAll === 'some' ? 'indeterminate' : false}
                      disabled={!anySelectable || isLoading}
                      aria-label={t('underlag_include_all')}
                      title={t('underlag_include_all')}
                      onCheckedChange={() => setRows((prev) => setIncludeAll(prev, includeAllState(prev) !== 'all'))}
                    />
                  </th>
                  <th className={TH_CLASS}>{t('underlag_col_file')}</th>
                  <th className={TH_CLASS}>{t('underlag_col_ref')}</th>
                  <th className={TH_CLASS}>{t('underlag_col_target')}</th>
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {rows.map((row) => (
                  <tr key={row.id} className="hover:bg-secondary/35">
                    <td className={TD_CLASS}>
                      <Checkbox
                        checked={row.selected}
                        disabled={!row.targetId || isLoading}
                        aria-label={t('underlag_col_include')}
                        onCheckedChange={(value) =>
                          updateRow(row.id, { selected: value === true })
                        }
                      />
                    </td>
                    <td className={cn(TD_CLASS, 'max-w-[22rem] truncate')} title={row.file_name}>
                      {row.file_name}
                    </td>
                    <td className={cn(TD_CLASS, 'tabular-nums')}>
                      {row.parsed_ref
                        ? sourceRefText(row.parsed_ref.series, row.parsed_ref.number)
                        : <span className="text-muted-foreground">{t('underlag_ref_none')}</span>}
                    </td>
                    <td className={TD_CLASS}>
                      <TargetCell
                        row={row}
                        running={isLoading}
                        onPick={(candidate) =>
                          updateRow(row.id, {
                            targetId: candidate.journal_entry_id,
                            selected: !candidate.period_locked,
                            // Deliberately NOT `manual`: the server proposed
                            // this candidate itself, so it can re-derive it.
                            // Flagging it would switch the filename check off
                            // on exactly the rows it exists to protect.
                          })
                        }
                        onPlace={() => updateRow(row.id, startPlacing())}
                        onPlaceCancel={() => updateRow(row.id, stopPlacing(row))}
                        onManualRefChange={(value) => updateRow(row.id, typeManualRef(value))}
                        onManualRefSubmit={() => resolveManualRef(row)}
                        t={t}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex items-center gap-3">
            {/* A lookup under way would leave its file out of the run without a word. */}
            <Button
              onClick={runAttach}
              disabled={selectedRows.length === 0 || rows.some((row) => row.lookup !== null)}
              loading={isLoading}
            >
              {isLoading
                ? t('underlag_running', { done: attached, total: selectedRows.length })
                : t('underlag_run', { count: selectedRows.length })}
            </Button>
            <Button variant="outline" onClick={reset} disabled={isLoading}>
              {t('underlag_back')}
            </Button>
          </div>
        </div>
      )}

      {step === 'result' && (
        <Card>
          <CardContent className="space-y-6">
            <p className="text-sm">
              {t('underlag_done_body', { linked: summary.linked, failed: summary.failed })}
            </p>
            {summary.elsewhere > 0 && (
              <p className="text-sm text-muted-foreground">
                {t('underlag_done_elsewhere', { count: summary.elsewhere })}
              </p>
            )}
            {summary.companyChanged > 0 && (
              <AttnLine>{t('underlag_done_company_changed', { count: summary.companyChanged })}</AttnLine>
            )}

            {toRead.length > 0 ? (
              <div className="-mx-2 overflow-x-auto">
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr>
                      <th className={TH_CLASS}>{t('underlag_col_file')}</th>
                      <th className={TH_CLASS}>{t('underlag_col_error')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {toRead.map((o, index) => (
                      <tr key={`${index}:${o.file_name}`}>
                        <td className={TD_CLASS}>{o.file_name}</td>
                        <td className={cn(TD_CLASS, 'text-muted-foreground')}>{o.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : summary.companyChanged === 0 ? (
              <EmptyState
                title={t('underlag_all_ok_title')}
                description={t('underlag_all_ok_body')}
              />
            ) : null}

            {/* The underlag are linked: this is where closing the imported
                years belongs. Closing earlier would have refused the links,
                so not while a company switch left files for a new run. */}
            {summary.companyChanged === 0 && <CloseImportedYearsOffer />}

            <Button onClick={reset}>{t('underlag_new_import')}</Button>
          </CardContent>
        </Card>
      )}

      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}

/** What "även TP9" and "1 del hittades inte" mean, each when a row says it. */
export function PartsHints({ rows }: { rows: readonly Pick<ReviewRow, 'candidates'>[] }) {
  const t = useTranslations('import')
  const anySays = (said: 'other_parts' | 'parts_not_found') => rows.some((row) => row.candidates.some((candidate) => candidate[said]))
  const hints = [
    ...(anySays('other_parts') ? [t('underlag_other_parts_hint')] : []),
    ...(anySays('parts_not_found') ? [t('underlag_parts_not_found_hint')] : []),
  ]
  return hints.map((hint) => (
    <p key={hint} className="text-xs leading-5 text-muted-foreground">
      {hint}
    </p>
  ))
}

export function TargetCell({
  row,
  running,
  onPick,
  onPlace,
  onPlaceCancel,
  onManualRefChange,
  onManualRefSubmit,
  t,
}: {
  row: ReviewRow
  /** The files are being attached: the run took its verifikat when it started. */
  running: boolean
  onPick: (candidate: UnderlagPlanCandidate) => void
  onPlace: () => void
  onPlaceCancel: () => void
  onManualRefChange: (value: string) => void
  onManualRefSubmit: () => void
  t: Translate
}) {
  const tCommon = useTranslations('common')
  // A name that is only a guess can have found nothing but wrong verifikat, so
  // the person can name another one.
  const placeAction = row.can_place_by_hand && (
    <Button variant="link" onClick={onPlace} disabled={running}>
      {t('underlag_place_by_hand')}
    </Button>
  )

  // A single candidate is shown even when it is not selectable (locked period):
  // the user needs to see WHICH verifikat the file wanted before deciding
  // whether to unlock the year.
  if (row.candidates.length === 1 && !row.placing) {
    const only = row.candidates[0]
    const otherParts = otherPartsLabel(only, t)
    return (
      <div className="flex items-center gap-2">
        <span className="tabular-nums">{candidateLabel(only, t)}</span>
        <span className="text-muted-foreground">{formatDate(only.entry_date)}</span>
        {otherParts && <span className="tabular-nums text-muted-foreground">{otherParts}</span>}
        {row.status !== 'matched' && (
          <Badge variant={badgeVariant(row.status)} className="font-normal">
            {t(STATUS_KEY[row.status])}
          </Badge>
        )}
        {placeAction}
      </div>
    )
  }

  if (row.candidates.length > 1 && !row.placing) {
    return (
      <div className="flex items-center gap-2">
        <select
          className={cn(FIELD_CLASS, FIELD_LINE_CLASS, 'w-auto')}
          value={row.targetId ?? ''}
          disabled={running}
          aria-label={t('underlag_col_target')}
          onChange={(e) => {
            const candidate = row.candidates.find((c) => c.journal_entry_id === e.target.value)
            if (candidate) onPick(candidate)
          }}
        >
          <option value="">{t('underlag_pick_candidate')}</option>
          {row.candidates.map((candidate) => (
            <option
              key={candidate.journal_entry_id}
              value={candidate.journal_entry_id}
              disabled={candidate.period_locked}
            >
              {[candidateLabel(candidate, t), formatDate(candidate.entry_date), otherPartsLabel(candidate, t)].filter(Boolean).join(' ')}
              {candidate.period_locked ? ` (${t('underlag_status_period_locked')})` : ''}
            </option>
          ))}
        </select>
        <Badge variant="warning" className="font-normal">
          {t('underlag_status_ambiguous')}
        </Badge>
        {placeAction}
      </div>
    )
  }

  return (
    <div className="space-y-1">
    {/* Leaving the field looks the reference up. Going to Cancel is not leaving
        it: the answer would tick the verifikat the person is about to drop.
        Nor is switching window, to read the number in the old system: the field
        keeps the page's focus then, and a half-typed number is another verifikat's. */}
    <div
      className="flex items-center gap-2"
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget) || document.activeElement === e.target) return
        onManualRefSubmit()
      }}
    >
      <Input
        autoFocus={row.placing}
        value={row.manualRef}
        disabled={running}
        placeholder={t('underlag_manual_placeholder')}
        aria-label={t('underlag_manual_label')}
        title={t('underlag_manual_label')}
        className="h-8 w-32 text-[13px]"
        onChange={(e) => onManualRefChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            onManualRefSubmit()
          }
        }}
      />
      {row.lookup !== null ? (
        <SpinnerIcon className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : !row.placing && (
        <Badge variant={badgeVariant(row.status)} className="font-normal">
          {t(STATUS_KEY[row.status])}
        </Badge>
      )}
      {row.placing && (
        // A press keeps the focus in the field: Safari gives a pressed button none,
        // so the press would read as leaving, and the spinner would move the button away.
        <Button variant="link" onMouseDown={(e) => e.preventDefault()} onClick={onPlaceCancel} disabled={running}>
          {tCommon('cancel')}
        </Button>
      )}
    </div>
    <RowFailure>{row.refFailure}</RowFailure>
    </div>
  )
}
