'use client'

import { useCallback, useMemo, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useDimensions } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { Button } from '@/components/ui/button'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { CreateDrawer } from '@/components/ui/create-drawer'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { Switch } from '@/components/ui/switch'
import { DestructiveConfirmDialog } from '@/components/ui/destructive-confirm-dialog'
import { RowFailure } from '@/components/ui/row-failure'
import { TD_CLASS, QUIET_LINK_CLASS, SortableTh } from '@/components/ui/dry-table'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatDate } from '@/lib/utils'
import {
  ChevronRightIcon,
  HashtagIcon,
  LockClosedIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/icons'
import DimensionValueForm, {
  type DimensionValueFormInput,
} from '@/components/dimensions/DimensionValueForm'
import {
  type DimensionDto,
  type DimensionValueDto,
} from '@/components/dimensions/types'
import { placementOf, planDimensionReorder } from '@/components/dimensions/dimension-order'

type SortColumn = 'code' | 'name' | 'status' | 'start_date' | 'end_date'
type SortDir = 'asc' | 'desc'

type DialogState =
  | { mode: 'create' }
  | { mode: 'edit'; value: DimensionValueDto }
  | null

function compareStrings(a: string, b: string): number {
  return a.localeCompare(b, 'sv', { sensitivity: 'base' })
}

/**
 * Register for the dimensions (kostnadsställe, projekt and custom ones) and
 * their values: the customers-page register recipe hosted behind one
 * segmented tab per registry dimension. Values and dimensions follow the same
 * recipe: archive rides the edit form's aktiv switch (PATCH is_active), and
 * delete lives only in the edit dialog and surfaces the DB guard's Swedish
 * message when posted lines still reference the value or dimension.
 */
export default function DimensionsManager() {
  const t = useTranslations('dimensions')
  const tNav = useTranslations('nav')
  const tCommon = useTranslations('common')
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { canWrite } = useCanWrite()

  // The register renders the same session-cached registry the pickers use
  // (lib/reference-data); every write below invalidates it.
  const { dimensions: registry, isLoading, error: loadError, refresh: refreshDimensions } = useDimensions()
  const dimensions = useMemo(
    () => [...registry].sort((a, b) => a.sort_order - b.sort_order || a.sie_dim_no - b.sie_dim_no),
    [registry],
  )
  const loadFailed = !!loadError
  // The requested tab, validated against the current registry: a dimension
  // that disappears falls back to the first one.
  const [requestedDimId, setActiveDimId] = useState<string | null>(null)
  const activeDimId =
    requestedDimId && dimensions.some((d) => d.id === requestedDimId)
      ? requestedDimId
      : (dimensions[0]?.id ?? null)
  const [searchTerm, setSearchTerm] = useState('')
  const [sortColumn, setSortColumn] = useState<SortColumn>('code')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [dialog, setDialog] = useState<DialogState>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [newDimDialogOpen, setNewDimDialogOpen] = useState(false)
  const [editDimDialogOpen, setEditDimDialogOpen] = useState(false)
  // A failed save says so under the open form's buttons; a failed delete in its confirm.
  const [valueFailure, setValueFailure] = useDialogFailure(dialog !== null)
  const [newDimFailure, setNewDimFailure] = useDialogFailure(newDimDialogOpen)
  const [editDimFailure, setEditDimFailure] = useDialogFailure(editDimDialogOpen)
  const [isUpdatingDim, setIsUpdatingDim] = useState(false)
  const [isCreatingDimension, setIsCreatingDimension] = useState(false)

  /** After a write: refresh the shared registry (this list and every picker). */
  const loadDimensions = useCallback(() => invalidateReferenceData('ref:dimensions'), [])

  const activeDim = useMemo(
    () => dimensions.find((d) => d.id === activeDimId) ?? null,
    [dimensions, activeDimId],
  )
  // Values carry start/end dates on accumulating dimensions only, the same
  // rule DimensionValueForm and the API apply.
  const showDates = activeDim ? !activeDim.resets_annually : false

  // Parent (#UNDERDIM) of the active tab's dimension, when it has one.
  const parentDimName = useMemo(() => {
    if (!activeDim || activeDim.parent_sie_dim_no == null) return null
    const parent = dimensions.find(
      (d) => d.sie_dim_no === activeDim.parent_sie_dim_no,
    )
    return parent?.name ?? `#${activeDim.parent_sie_dim_no}`
  }, [dimensions, activeDim])

  const filteredValues = useMemo(() => {
    if (!activeDim) return []
    const term = searchTerm.trim().toLowerCase()
    if (!term) return activeDim.values
    return activeDim.values.filter(
      (v) =>
        v.code.toLowerCase().includes(term) || v.name.toLowerCase().includes(term),
    )
  }, [activeDim, searchTerm])

  const sortedValues = useMemo(() => {
    const arr = [...filteredValues]
    arr.sort((a, b) => {
      let cmp = 0
      switch (sortColumn) {
        case 'code':
          cmp = compareStrings(a.code, b.code)
          break
        case 'name':
          cmp = compareStrings(a.name, b.name)
          break
        case 'status':
          cmp = Number(b.is_active) - Number(a.is_active) || compareStrings(a.code, b.code)
          break
        case 'start_date':
          cmp = compareStrings(a.start_date ?? '', b.start_date ?? '')
          break
        case 'end_date':
          cmp = compareStrings(a.end_date ?? '', b.end_date ?? '')
          break
      }
      return sortDir === 'asc' ? cmp : -cmp
    })
    return arr
  }, [filteredValues, sortColumn, sortDir])

  const updateSort = useCallback(
    (column: SortColumn) => {
      if (column === sortColumn) {
        setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'))
      } else {
        setSortColumn(column)
        setSortDir('asc')
      }
    },
    [sortColumn],
  )

  async function handleSubmitValue(input: DimensionValueFormInput) {
    if (!activeDim || !dialog) return
    setValueFailure(null)
    setIsSaving(true)
    try {
      if (dialog.mode === 'edit') {
        const res = await fetch(
          `/api/dimensions/${activeDim.id}/values/${dialog.value.id}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: input.name,
              is_active: input.is_active,
              start_date: input.start_date,
              end_date: input.end_date,
            }),
          },
        )
        const json = await res.json().catch(() => null)
        if (!res.ok) throw json ?? new Error()
        toast({ title: t('updated_title') })
      } else {
        // "Create as archived" rides the create contract's is_active field:
        // one atomic POST, no follow-up PATCH.
        const body: Record<string, unknown> = {
          code: input.code,
          name: input.name,
          is_active: input.is_active,
        }
        if (input.start_date) body.start_date = input.start_date
        if (input.end_date) body.end_date = input.end_date
        const res = await fetch(`/api/dimensions/${activeDim.id}/values`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok) throw json ?? new Error()
        toast({
          title: t('created_title'),
          description: t('created_description', { code: input.code }),
        })
      }
      setDialog(null)
      await loadDimensions()
    } catch (err) {
      setValueFailure(`${t('save_failed_title')}: ${getErrorMessage(err, { locale: errorLocale })}`)
    } finally {
      setIsSaving(false)
    }
  }

  async function handleCreateDimension(input: NewDimensionFormInput) {
    setNewDimFailure(null)
    setIsCreatingDimension(true)
    try {
      // Contract: sie_dim_no omitted → the server picks the next free ≥20;
      // parent_sie_dim_no omitted → no #UNDERDIM hierarchy.
      const body: Record<string, unknown> = {
        name: input.name,
        resets_annually: input.resets_annually,
      }
      if (input.sie_dim_no !== null) body.sie_dim_no = input.sie_dim_no
      if (input.parent_sie_dim_no !== null) {
        body.parent_sie_dim_no = input.parent_sie_dim_no
      }
      const res = await fetch('/api/dimensions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw json ?? new Error()
      const createdId = (json?.data?.dimension as { id?: string } | undefined)?.id
      toast({ title: t('dim_created_title') })
      setNewDimDialogOpen(false)
      await loadDimensions()
      if (createdId) {
        setActiveDimId(createdId)
        setSearchTerm('')
      }
    } catch (err) {
      setNewDimFailure(`${t('save_failed_title')}: ${getErrorMessage(err, { locale: errorLocale })}`)
    } finally {
      setIsCreatingDimension(false)
    }
  }

  // Rename, archive and reorder through PATCH /api/dimensions/[id]. The
  // edited dimension goes first, its own fields and new sort_order in one
  // PATCH, so a refused rename writes nothing; the neighbours a move
  // renumbers follow (dimension-order.ts). The registry refreshes after a
  // partial failure too, so the tabs show what was actually saved.
  async function handleUpdateDimension(input: EditDimensionFormInput) {
    if (!activeDim) return
    // Pin the tab: a move must not hand the default first tab to another
    // dimension while the user is looking at this one.
    setActiveDimId(activeDim.id)
    const reorder = planDimensionReorder(dimensions, activeDim.id, input.after)
    const own: Record<string, unknown> = {}
    // The route refuses renaming the system pair (1, 6); the form never
    // offers it, and this keeps an unchanged name out of the body entirely.
    if (!activeDim.is_system && input.name !== activeDim.name) own.name = input.name
    if (input.is_active !== activeDim.is_active) own.is_active = input.is_active
    const ownOrder = reorder.find((write) => write.id === activeDim.id)
    if (ownOrder) own.sort_order = ownOrder.sort_order
    const patches = [
      ...(Object.keys(own).length > 0 ? [{ id: activeDim.id, body: own }] : []),
      ...reorder
        .filter((write) => write.id !== activeDim.id)
        .map((write) => ({ id: write.id, body: { sort_order: write.sort_order } })),
    ]
    if (patches.length === 0) {
      setEditDimDialogOpen(false)
      return
    }
    setEditDimFailure(null)
    setIsUpdatingDim(true)
    // The PATCHes are sequential, not atomic: when a later one fails the
    // earlier ones stay saved, so the user is told the order may be mixed.
    let saved = 0
    try {
      for (const patch of patches) {
        const res = await fetch(`/api/dimensions/${patch.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch.body),
        })
        const json = await res.json().catch(() => null)
        if (!res.ok) throw json ?? new Error()
        saved++
      }
      toast({ title: t('dim_updated_title') })
      setEditDimDialogOpen(false)
    } catch (err) {
      const reason = getErrorMessage(err, { locale: errorLocale })
      setEditDimFailure(`${t('save_failed_title')}: ${saved > 0 ? `${reason} ${t('dim_update_partial')}` : reason}`)
    } finally {
      setIsUpdatingDim(false)
    }
    await loadDimensions()
  }

  // Remove a custom dimension nobody has booked on (issue #2219). The DB
  // registry guard refuses the delete with a Swedish P0001 when any posted
  // line carries the number; the route passes that message through, so the
  // confirm says exactly which dimension and why. Runs inside the edit
  // dialog's confirm, which shows its own pending state.
  async function handleDeleteDimension(): Promise<string | null> {
    if (!activeDim || activeDim.is_system) return null
    const res = await fetch(`/api/dimensions/${activeDim.id}`, { method: 'DELETE' })
    if (!res.ok) {
      const json = await res.json().catch(() => null)
      return `${t('delete_failed_title')}: ${getErrorMessage(json, { locale: errorLocale })}`
    }
    toast({ title: t('dimension_deleted_title') })
    setEditDimDialogOpen(false)
    setActiveDimId(null)
    setSearchTerm('')
    await loadDimensions()
    return null
  }

  async function handleDeleteValue(): Promise<string | null> {
    if (!activeDim || dialog?.mode !== 'edit') return null
    setIsSaving(true)
    try {
      const res = await fetch(
        `/api/dimensions/${activeDim.id}/values/${dialog.value.id}`,
        { method: 'DELETE' },
      )
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        // Values referenced by posted lines cannot be deleted: the DB
        // retention trigger's Swedish message ("…arkivera det istället")
        // rides the error envelope; the confirm says it verbatim.
        return `${t('delete_failed_title')}: ${getErrorMessage(json, { locale: errorLocale })}`
      }
      toast({ title: t('deleted_title') })
      setDialog(null)
      await loadDimensions()
      return null
    } finally {
      setIsSaving(false)
    }
  }

  function renderStatus(value: DimensionValueDto) {
    return value.is_active ? (
      <span className="text-muted-foreground">{t('status_active')}</span>
    ) : (
      <Badge variant="outline" className="font-normal">{t('status_archived')}</Badge>
    )
  }

  // The top bar: the title, the quiet way to the retro-tagging workbench and
  // the page's one primary (V7: the primary sits in the top bar, never in the
  // toolbar). Rendered in every state so the chrome stays put.
  const header = (
    <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <h1 className="page-header-title">{tNav('dimensions')}</h1>
      <PageHeaderActions className="flex items-center gap-4">
        {/* Short enough to stand beside the button on a phone: never folded. */}
        <Link href="/dimensions/tagging" className={QUIET_LINK_CLASS} data-topbar-keep="">
          {t('tag_history')}
        </Link>
        {/* There while the register loads too, so what stands beside it stays put. */}
        {(activeDim || isLoading) && (
          <Button
            size="toolbar"
            disabled={!canWrite || !activeDim}
            title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            onClick={() => setDialog({ mode: 'create' })}
          >
            {canWrite ? <PlusIcon className="h-4 w-4" /> : <LockClosedIcon className="h-4 w-4" />}
            {t('new_value')}
          </Button>
        )}
      </PageHeaderActions>
    </div>
  )

  if (isLoading) {
    return (
      <div className="space-y-8">
      {header}
      <LateReveal className="space-y-8">
        <Skeleton className="h-9 w-64" />
        <TableSkeleton
          rows={5}
          columns={[
            { bar: 'w-20' },
            { bar: 'w-64', cell: 'w-full' },
            { bar: 'w-16', right: true },
          ]}
        />
      </LateReveal>
      </div>
    )
  }

  if (loadFailed && dimensions.length === 0) {
    return (
      <div className="space-y-8">
        {header}
        <LoadError
          title={t('load_failed_title')}
          description={t('load_failed_description')}
          onRetry={() => void refreshDimensions()}
        />
      </div>
    )
  }

  return (
    <div className="space-y-8">
      {header}
      {/* A failed refresh keeps the register on screen (Stil v3 states). */}
      {loadFailed && (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void refreshDimensions() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}

      {/* Toolbar (concept scene 31): seg per registry dimension with a
          muted value count, search, and the actions far right. */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            value={activeDimId ?? ''}
            onChange={(id) => {
              setActiveDimId(id)
              setSearchTerm('')
            }}
            options={dimensions.map((dim) => ({
              value: dim.id,
              label: (
                // data-ph-mask: dimension names are user data; the wrapper
                // keeps the segment button's inline gap between name and count.
                // An archived dimension keeps its tab (its values stay on
                // posted lines) and carries the same chip as an archived value.
                <span data-ph-mask="" className="inline-flex items-center gap-1.5">
                  {dim.name}
                  {dim.values.length > 0 && (
                    <span className="text-muted-foreground tabular-nums">{dim.values.length}</span>
                  )}
                  {!dim.is_active && (
                    <Badge variant="outline" className="font-normal">{t('status_archived')}</Badge>
                  )}
                </span>
              ),
            }))}
          />
          {/* The dimension's own actions follow the view as outline buttons;
              the search ends the row (V7 list toolbars). */}
          <Button
            variant="outline"
            size="toolbar"
            disabled={!canWrite}
            title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
            onClick={() => setNewDimDialogOpen(true)}
          >
            <PlusIcon className="h-4 w-4" />
            {t('new_dimension')}
          </Button>
          {activeDim && (
            <Button
              variant="outline"
              size="toolbar"
              disabled={!canWrite}
              title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
              onClick={() => setEditDimDialogOpen(true)}
            >
              {t('edit_dimension')}
            </Button>
          )}
          <ToolbarSearch
            placeholder={t('search_placeholder')}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            containerClassName={TOOLBAR_SEARCH_END_CLASS}
          />
        </div>
        {parentDimName && (
          <p className="text-xs text-muted-foreground">
            {t('subdimension_of', { parent: parentDimName })}
          </p>
        )}
      </div>

      {/* Value list (concept dry-table: Kod, Namn, Start, Slut, Status) */}
      {sortedValues.length === 0 ? (
        searchTerm ? (
          // No hits: one muted line in the list with the quiet way back.
          <p className="px-1 py-3 text-[13px] text-muted-foreground">
            {/* data-ph-mask: the search term is user data */}
            <span data-ph-mask="">{t('no_search_results_description', { term: searchTerm })}</span>{' '}
            <button type="button" className={QUIET_LINK_CLASS} onClick={() => setSearchTerm('')}>
              {tCommon('clear_search')}
            </button>
          </p>
        ) : (
          <EmptyState
            icon={HashtagIcon}
            title={t('empty_title')}
            /* data-ph-mask: the dimension name is user data */
            description={<span data-ph-mask="">{t('empty_description', { dimension: activeDim?.name ?? '' })}</span>}
            actionLabel={canWrite ? t('new_value') : undefined}
            onAction={canWrite ? () => setDialog({ mode: 'create' }) : undefined}
          />
        )
      ) : (
        <div className="-mx-2 overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr>
                <SortableTh direction={sortColumn === 'code' ? sortDir : null} onSort={() => updateSort('code')} label={t('col_code')} />
                <SortableTh direction={sortColumn === 'name' ? sortDir : null} onSort={() => updateSort('name')} label={t('col_name')} className="w-full" />
                {showDates && (
                  <>
                    <SortableTh
                      direction={sortColumn === 'start_date' ? sortDir : null}
                      onSort={() => updateSort('start_date')}
                      label={t('col_start')}
                      className="hidden text-right sm:table-cell"
                    />
                    <SortableTh
                      direction={sortColumn === 'end_date' ? sortDir : null}
                      onSort={() => updateSort('end_date')}
                      label={t('col_end')}
                      className="hidden text-right sm:table-cell"
                    />
                  </>
                )}
                <SortableTh direction={sortColumn === 'status' ? sortDir : null} onSort={() => updateSort('status')} label={t('col_status')} />
              </tr>
            </thead>
            <tbody className="stagger-enter">
              {sortedValues.map((value) => (
                <tr
                  key={value.id}
                  className="group cursor-pointer transition-colors duration-150 hover:bg-secondary/35"
                  // The edit dialog is a write surface: inert for a read-only member.
                  onClick={canWrite ? () => setDialog({ mode: 'edit', value }) : undefined}
                >
                  <td className={cn(TD_CLASS, 'whitespace-nowrap font-mono tabular-nums')}>
                    {value.code}
                  </td>
                  <td className={cn(TD_CLASS, 'max-w-0 w-full')}>
                    <span className="block truncate">{value.name}</span>
                  </td>
                  {showDates && (
                    <>
                      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right date-figures text-muted-foreground sm:table-cell')}>
                        {value.start_date ? formatDate(value.start_date) : ''}
                      </td>
                      <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right date-figures text-muted-foreground sm:table-cell')}>
                        {value.end_date ? formatDate(value.end_date) : ''}
                      </td>
                    </>
                  )}
                  <td className={cn(TD_CLASS, 'whitespace-nowrap')}>{renderStatus(value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Create/edit dialog */}
      {/* A value is a small record: created and edited in a drawer over its
          list (V7 creation forms). The form, its validation and its submit are
          the same component as before. */}
      <CreateDrawer
        open={dialog !== null}
        onOpenChange={(open) => !open && setDialog(null)}
        // data-ph-mask: the dimension name is user data
        title={
          <span data-ph-mask="">
            {dialog?.mode === 'edit'
              ? t('edit_value_title')
              : t('new_value_title', { dimension: activeDim?.name ?? '' })}
          </span>
        }
      >
        {activeDim && dialog && (
          <DimensionValueForm
            key={dialog.mode === 'edit' ? dialog.value.id : 'create'}
            dimension={activeDim}
            value={dialog.mode === 'edit' ? dialog.value : null}
            isSaving={isSaving}
            onSubmit={handleSubmitValue}
            failure={valueFailure}
            onDelete={dialog.mode === 'edit' ? handleDeleteValue : undefined}
          />
        )}
      </CreateDrawer>

      {/* Edit dimension dialog (name, placement, aktiv, delete) for the
          active tab. The content unmounts on close, so each open starts
          from the dimension's saved state. */}
      <Dialog
        open={editDimDialogOpen}
        onOpenChange={(open) => !open && setEditDimDialogOpen(false)}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('edit_dimension_title')}</DialogTitle>
          </DialogHeader>
          {activeDim && (
            <EditDimensionForm
              key={activeDim.id}
              dimension={activeDim}
              dimensions={dimensions}
              isSaving={isUpdatingDim}
              onSubmit={handleUpdateDimension}
              failure={editDimFailure}
              onDelete={activeDim.is_system ? undefined : handleDeleteDimension}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* New dimension dialog: the content (and thus the form state)
          unmounts on close, so each open starts from a blank form. */}
      <Dialog
        open={newDimDialogOpen}
        onOpenChange={(open) => !open && setNewDimDialogOpen(false)}
      >
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('new_dimension_title')}</DialogTitle>
          </DialogHeader>
          <NewDimensionForm
            dimensions={dimensions}
            isSaving={isCreatingDimension}
            onSubmit={handleCreateDimension}
            failure={newDimFailure}
          />
        </DialogContent>
      </Dialog>
    </div>
  )
}

interface NewDimensionFormInput {
  name: string
  /** null → omit from the POST; the server picks the next free number ≥20. */
  sie_dim_no: number | null
  resets_annually: boolean
  /** null → omit from the POST; no #UNDERDIM hierarchy. */
  parent_sie_dim_no: number | null
}

/**
 * Create form for a custom registry dimension (#DIM 20+). The parent
 * (#UNDERDIM) select is an advanced, rarely-used SIE concept - kept behind a
 * quiet disclosure so the common path stays name + number.
 */
function NewDimensionForm({
  dimensions,
  isSaving,
  onSubmit,
  failure,
}: {
  /** Existing dims - active ones populate the parent select. */
  dimensions: DimensionDto[]
  isSaving: boolean
  onSubmit: (input: NewDimensionFormInput) => void | Promise<void>
  /** Why the last create failed, said under the button (RowFailure). */
  failure: string | null
}) {
  const t = useTranslations('dimensions')
  const [name, setName] = useState('')
  const [numberStr, setNumberStr] = useState('')
  const [resetsAnnually, setResetsAnnually] = useState(true)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [parent, setParent] = useState('none')
  const [nameError, setNameError] = useState<string | null>(null)
  const [numberError, setNumberError] = useState<string | null>(null)

  const parentOptions = dimensions.filter((d) => d.is_active)

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const trimmedName = name.trim()
    const trimmedNumber = numberStr.trim()
    let valid = true
    if (!trimmedName || trimmedName.length > 60) {
      setNameError(t('dim_form_name_invalid'))
      valid = false
    } else {
      setNameError(null)
    }
    let sieDimNo: number | null = null
    if (trimmedNumber) {
      const parsed = Number(trimmedNumber)
      if (!Number.isInteger(parsed) || parsed < 20) {
        setNumberError(t('dim_form_number_invalid'))
        valid = false
      } else {
        setNumberError(null)
        sieDimNo = parsed
      }
    } else {
      setNumberError(null)
    }
    if (!valid) return
    void onSubmit({
      name: trimmedName,
      sie_dim_no: sieDimNo,
      resets_annually: resetsAnnually,
      parent_sie_dim_no: parent === 'none' ? null : Number(parent),
    })
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="new-dimension-name">{t('form_name_label')}</Label>
          <Input
            id="new-dimension-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            autoFocus
          />
          {nameError && <p className="text-xs text-destructive">{nameError}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="new-dimension-number">{t('dim_form_number_label')}</Label>
          <Input
            id="new-dimension-number"
            type="number"
            inputMode="numeric"
            min={20}
            step={1}
            value={numberStr}
            onChange={(e) => setNumberStr(e.target.value)}
            className="tabular-nums"
          />
          <p className="text-xs text-muted-foreground">{t('dim_form_number_help')}</p>
          {numberError && <p className="text-xs text-destructive">{numberError}</p>}
        </div>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor="new-dimension-resets">{t('dim_form_resets_label')}</Label>
          <p className="text-xs text-muted-foreground max-w-md">
            {t('dim_form_resets_help')}
          </p>
        </div>
        <Switch
          id="new-dimension-resets"
          checked={resetsAnnually}
          onCheckedChange={setResetsAnnually}
        />
      </div>

      <div className="space-y-3">
        <button
          type="button"
          onClick={() => setShowAdvanced((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
          aria-expanded={showAdvanced}
        >
          <ChevronRightIcon
            className={`h-3 w-3 transition-transform ${showAdvanced ? 'rotate-90' : ''}`}
            aria-hidden="true"
          />
          {t('dim_form_advanced')}
        </button>
        {showAdvanced && (
          <div className="space-y-2">
            <Label>{t('dim_form_parent_label')}</Label>
            <Select value={parent} onValueChange={setParent}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t('dim_form_parent_none')}</SelectItem>
                {parentOptions.map((dim) => (
                  <SelectItem key={dim.id} value={String(dim.sie_dim_no)}>
                    {dim.name} ({dim.sie_dim_no})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">{t('dim_form_parent_help')}</p>
          </div>
        )}
      </div>

      <div className="flex justify-end pt-2">
        <Button type="submit" loading={isSaving}>
          {t('form_create')}
        </Button>
      </div>
      <RowFailure className="text-right">{failure}</RowFailure>
    </form>
  )
}

/** Select value for "first in the list"; every other option is a dimension id. */
const PLACEMENT_FIRST = 'first'

interface EditDimensionFormInput {
  /** Trimmed; ignored for a system dimension, which cannot be renamed. */
  name: string
  is_active: boolean
  /** Id of the dimension to list right before this one; null = first. */
  after: string | null
}

/**
 * Edit form for a registry dimension, the value form's recipe one level up:
 * name (custom dimensions only: the route refuses renaming the system pair
 * 1/6), placement in the register order, the aktiv switch for archiving,
 * and delete for custom dimensions behind a confirm.
 */
function EditDimensionForm({
  dimension,
  dimensions,
  isSaving,
  onSubmit,
  failure,
  onDelete,
}: {
  dimension: DimensionDto
  /** The registry in display order: populates the placement select. */
  dimensions: DimensionDto[]
  isSaving: boolean
  onSubmit: (input: EditDimensionFormInput) => void | Promise<void>
  /** Why the last save failed, said under the buttons (RowFailure). */
  failure: string | null
  /** Custom dimensions only. The caller performs the DELETE and toasts a refusal. */
  /** Answers why the delete failed (the confirm says it), null when it went through. */
  onDelete?: () => Promise<string | null>
}) {
  const t = useTranslations('dimensions')
  const [name, setName] = useState(dimension.name)
  const [isActive, setIsActive] = useState(dimension.is_active)
  const [after, setAfter] = useState(
    () => placementOf(dimensions, dimension.id) ?? PLACEMENT_FIRST,
  )
  const [nameError, setNameError] = useState<string | null>(null)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)
  const [deleteFailure, setDeleteFailure] = useDialogFailure(confirmDeleteOpen)

  const others = dimensions.filter((d) => d.id !== dimension.id)

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const trimmedName = name.trim()
    if (!dimension.is_system && (!trimmedName || trimmedName.length > 60)) {
      setNameError(t('dim_form_name_invalid'))
      return
    }
    setNameError(null)
    void onSubmit({
      name: trimmedName,
      is_active: isActive,
      after: after === PLACEMENT_FIRST ? null : after,
    })
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="edit-dimension-name">{t('form_name_label')}</Label>
          <Input
            id="edit-dimension-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={dimension.is_system}
            autoComplete="off"
          />
          {dimension.is_system && (
            <p className="text-xs text-muted-foreground">{t('dim_form_system_name_help')}</p>
          )}
          {nameError && <p className="text-xs text-destructive">{nameError}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="edit-dimension-placement">{t('dim_form_placement_label')}</Label>
          <Select value={after} onValueChange={setAfter}>
            <SelectTrigger id="edit-dimension-placement">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={PLACEMENT_FIRST}>{t('dim_form_placement_first')}</SelectItem>
              {others.map((dim) => (
                <SelectItem key={dim.id} value={dim.id}>
                  {t('dim_form_placement_after', { name: dim.name })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{t('dim_form_placement_help')}</p>
        </div>
      </div>

      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <Label htmlFor="edit-dimension-active">{t('dim_form_active_label')}</Label>
          <p className="text-xs text-muted-foreground max-w-md">
            {t('dim_form_active_help')}
          </p>
        </div>
        <Switch
          id="edit-dimension-active"
          checked={isActive}
          onCheckedChange={setIsActive}
        />
      </div>

      <div className="flex items-center justify-between gap-3 pt-2">
        {onDelete ? (
          <Button
            type="button"
            variant="outline"
            className="text-destructive hover:text-destructive"
            disabled={isSaving}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <TrashIcon className="h-4 w-4" />
            {t('delete_dimension')}
          </Button>
        ) : (
          <span />
        )}
        <Button type="submit" loading={isSaving}>
          {t('form_save')}
        </Button>
      </div>
      <RowFailure className="text-right">{failure}</RowFailure>

      {onDelete && (
        <DestructiveConfirmDialog
          open={confirmDeleteOpen}
          onOpenChange={setConfirmDeleteOpen}
          title={t('delete_dimension_confirm_title')}
          description={t('delete_dimension_confirm_description', { name: dimension.name })}
          confirmLabel={t('delete_confirm_label')}
          cancelLabel={t('delete_cancel_label')}
          onConfirm={async () => {
            const failed = await onDelete()
            if (!failed) return
            setDeleteFailure(failed)
            return false
          }}
          failure={deleteFailure}
        />
      )}
    </form>
  )
}
