'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useMemo, useState, useRef } from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { SettingsListSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Badge } from '@/components/ui/badge'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useToast } from '@/components/ui/use-toast'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { SettingsGroup } from '@/components/settings/SettingsRows'
import { SettingsTopBarPortal, useSettingsTopBarSlots } from '@/components/settings/SettingsTopBar'
import { useCompany } from '@/contexts/CompanyContext'
import { BYRA_TEMPLATES_HREF } from '@/lib/navigation/settings-sections'
import {
  ArrowDownTrayIcon,
  ArrowUpTrayIcon,
  ChevronDownIcon,
  EllipsisHorizontalIcon,
  EyeIcon,
  EyeSlashIcon,
  PencilIcon,
  PlusIcon,
  Square2StackIcon,
  TrashIcon,
} from '@/components/icons'
import { convertLibraryToBookingTemplate, isPerLineTemplate, templateLineLabel, templateLineVatRate } from '@/lib/bookkeeping/template-library'
import { GROUP_LABEL_KEYS, libraryTemplateGroup } from '@/lib/bookkeeping/template-groups'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { TemplateForm } from '@/components/settings/TemplateForm'
import { downloadFile } from '@/lib/browser/download-file'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { cn } from '@/lib/utils'
import type { BookingTemplateLibrary, BookingTemplateLibraryLine } from '@/types'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import { useAccounts, useBookingTemplates } from '@/lib/reference-data/hooks'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { HOVER_REVEAL_CLASS, VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'

/** The legal forms a template applies to, labelled for the editor and the rows. */
function useEntityLabels(): Record<string, string> {
  const t = useTranslations('settings_booking_templates')
  return {
    all: t('entity_all'),
    enskild_firma: t('entity_enskild_firma'),
    aktiebolag: t('entity_aktiebolag'),
    ideell_forening: t('entity_ideell_forening'),
    ekonomisk_forening: t('entity_ekonomisk_forening'),
    bostadsrattsforening: t('entity_bostadsrattsforening'),
  }
}

/** Soft-deletes a company or team template, then refreshes the session-cached list every picker reads. */
function useDeleteTemplate(): {
  deletingId: string | null
  handleDelete: (id: string) => Promise<void>
  failureFor: (id: string) => string | null
} {
  const t = useTranslations('settings_booking_templates')
  const { toast } = useToast()
  const [deletingId, setDeletingId] = useState<string | null>(null)
  // A delete that failed says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  async function handleDelete(id: string) {
    clearRowFailure()
    setDeletingId(id)
    try {
      const res = await fetch('/api/settings/booking-templates', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      })
      if (!res.ok) {
        failRow(id, t('toast_delete_failed'))
        return
      }
      // This list and every picker read the session cache: refresh it.
      void invalidateReferenceData('ref:booking-templates')
      toast({ title: t('toast_deleted') })
    } finally {
      setDeletingId(null)
    }
  }
  return { deletingId, handleDelete, failureFor }
}

/**
 * Where the open company's team templates come from, for its Bokföringsmallar:
 * the viewer's byrå (its client: read here, edited in the byrå's settings),
 * another party's team (read here), or the viewer's own team (edited here).
 */
function useTeamTemplateOrigin(): { readOnly: boolean; byraName: string | null; editAtByra: boolean } {
  const { company, team, byraTeam } = useCompany()
  const { canWrite } = useCanWrite()
  const teamId = company?.team_id ?? null
  const fromOwnByra = !!teamId && byraTeam?.id === teamId
  const othersTeam = !!teamId && !fromOwnByra && team?.id !== teamId
  return {
    readOnly: fromOwnByra || othersTeam,
    byraName: fromOwnByra ? byraTeam?.name?.trim() || null : null,
    editAtByra: fromOwnByra && canWrite,
  }
}

export function BookingTemplatesPanel() {
  const t = useTranslations('settings_booking_templates')
  const tGroup = useTranslations('tx_template_picker')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const tCommon = useTranslations('common')
  const { canWrite } = useCanWrite()
  const ENTITY_LABELS = useEntityLabels()
  const teamOrigin = useTeamTemplateOrigin()

  // The panel renders the same session-cached list the pickers use
  // (lib/reference-data); every write below invalidates it so registry and
  // pickers can never disagree.
  const { templates, isLoading, error: templatesError, refresh: retryTemplates } = useBookingTemplates()
  const { deletingId, handleDelete, failureFor: deleteFailureFor } = useDeleteTemplate()
  // Hiding or restoring a template that failed says so under its row, too.
  const { failureFor: hideFailureFor, fail: failHide, clear: clearHideFailure } = useRowFailure()
  const failureFor = (id: string) => deleteFailureFor(id) ?? hideFailureFor(id)
  const [hidingId, setHidingId] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  // A failed export or import says so under the panel's buttons (RowFailure), never in a toast.
  const [transferFailure, setTransferFailure] = useState<string | null>(null)
  // Shared dialog for editing a company/team template or customizing (duplicating)
  // a read-only system template. Mode is derived from is_system.
  const [activeTemplate, setActiveTemplate] = useState<BookingTemplateLibrary | null>(null)
  const importRef = useRef<HTMLInputElement>(null)

  // A read that failed with nothing cached says so in place of the rows
  // (LoadError below), never "no templates", which is only true after a real
  // answer. A failed revalidation keeps the cached list on screen.
  const loadFailed = !!templatesError && templates.length === 0

  const refreshTemplates = () => {
    void invalidateReferenceData('ref:booking-templates')
  }

  // Hide/unhide a system template for the current company only. Opt-in per
  // company: hidden templates stay listed in the collapsed section below so
  // nothing ever disappears silently.
  async function handleToggleHidden(id: string, hide: boolean) {
    clearHideFailure()
    setHidingId(id)
    try {
      const res = await fetch(`/api/settings/booking-templates/${id}/hide`, {
        method: hide ? 'POST' : 'DELETE',
      })
      if (!res.ok) {
        failHide(id, hide ? t('toast_hide_failed') : t('toast_unhide_failed'))
        return
      }
      void invalidateReferenceData('ref:booking-templates')
      toast({ title: hide ? t('toast_hidden') : t('toast_unhidden') })
    } catch {
      // fetch itself rejected (network); the same line as a non-ok status.
      failHide(id, hide ? t('toast_hide_failed') : t('toast_unhide_failed'))
    } finally {
      setHidingId(null)
    }
  }

  async function handleExport() {
    // The button is disabled while a run is in flight; this also covers the
    // keyboard/double-click race before React has re-rendered it.
    if (isExporting) return
    setTransferFailure(null)
    setIsExporting(true)
    try {
      const result = await downloadFile({
        url: '/api/settings/booking-templates/export',
        filename: 'bokforingsmallar.json',
        locale,
      })
      // Success is silent on purpose: the saved file is the feedback. On
      // failure nothing was written to disk: the line under the buttons says why.
      if (!result.ok) {
        setTransferFailure(`${t('toast_export_failed')}: ${result.reason === 'timeout' ? t('toast_export_timeout') : result.message}`)
      }
    } finally {
      setIsExporting(false)
    }
  }

  async function handleImport(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setTransferFailure(null)
    try {
      const text = await file.text()
      const payload = JSON.parse(text)
      const res = await fetch('/api/settings/booking-templates/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json()
      if (!res.ok) {
        setTransferFailure(`${t('toast_import_error')}: ${getErrorMessage(json, { locale: locale, fallback: t('toast_import_generic') })}`)
        return
      }
      toast({ title: t('toast_import_done'), description: t('toast_import_count', { count: json.imported }) })
      refreshTemplates()
    } catch {
      // Not JSON, or a request that never answered: the file is the likely cause, said under the buttons.
      setTransferFailure(`${t('toast_import_error')}: ${t('toast_invalid_file')}`)
    } finally {
      // Reset input so same file can be imported again
      if (importRef.current) importRef.current.value = ''
    }
  }

  // Group templates by scope. Hidden system templates get their own collapsed
  // section instead of vanishing: the hide feature is per-company and always
  // reversible from here.
  const systemTemplates = templates.filter((tt) => tt.is_system && !tt.is_hidden)
  const hiddenSystemTemplates = templates.filter((tt) => tt.is_system && tt.is_hidden)
  const teamTemplates = templates.filter((tt) => tt.team_id && !tt.is_system)
  const companyTemplates = templates.filter((tt) => tt.company_id && !tt.is_system)

  // Names of existing company templates: used for a soft "name already exists"
  // hint when creating or customizing (never blocks save).
  const companyTemplateNames = companyTemplates.map((tt) => tt.name)

  return (
    <>
    {/* The top bar names the page, so the panel's actions sit there: Ny mall as
        the page's one primary, export and import under the menu beside it. */}
    {canWrite && (
      <SettingsTopBarPortal slot="action">
        <div className="flex items-center gap-2">
          <Dialog open={showCreate} onOpenChange={setShowCreate}>
            <DialogTrigger asChild>
              <Button size="toolbar">
                <PlusIcon className="h-4 w-4" />
                {t('new_template')}
              </Button>
            </DialogTrigger>
            <DialogContent size="form">
              <DialogHeader>
                <DialogTitle>{t('create_dialog_title')}</DialogTitle>
              </DialogHeader>
              <TemplateForm
                mode="create"
                entityLabels={ENTITY_LABELS}
                duplicateNamePool={companyTemplateNames}
                onSaved={() => {
                  setShowCreate(false)
                  refreshTemplates()
                }}
              />
            </DialogContent>
          </Dialog>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-toolbar"
                className="text-muted-foreground hover:text-foreground"
                loading={isExporting}
                aria-label={tCommon('more_options')}
              >
                {!isExporting && <EllipsisHorizontalIcon className="h-4 w-4" />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void handleExport()}>
                <ArrowDownTrayIcon className="h-4 w-4" />
                {t('export')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => importRef.current?.click()}>
                <ArrowUpTrayIcon className="h-4 w-4" />
                {t('import')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </SettingsTopBarPortal>
    )}
    <input
      ref={importRef}
      type="file"
      accept=".json"
      className="hidden"
      onChange={handleImport}
    />
    <RowFailure className="text-right">{transferFailure}</RowFailure>

    {isLoading ? (
      <SettingsGroup>
        <SettingsListSkeleton rows={4} />
      </SettingsGroup>
    ) : loadFailed ? (
      <LoadError title={t('toast_fetch_failed')} onRetry={() => void retryTemplates()} />
    ) : templates.length === 0 ? (
      <EmptyState title={t('empty_state')} className="pt-4" />
    ) : null}

    {!isLoading && templates.length > 0 && (
      <>
        {/* System templates */}
        {systemTemplates.length > 0 && (
          <TemplateSection
            title={t('section_system')}
            templates={systemTemplates}
            expandedId={expandedId}
            onToggle={setExpandedId}
            deletingId={deletingId}
            onDelete={handleDelete}
            failureFor={failureFor}
            canDelete={false}
            canEdit={false}
            canCustomize={canWrite}
            onCustomize={setActiveTemplate}
            canHide={canWrite}
            onHide={(tt) => handleToggleHidden(tt.id, true)}
            hidingId={hidingId}
            entityLabels={ENTITY_LABELS}
          />
        )}

        {/* Hidden system templates: collapsed by default, restore per row.
            Kept visible as a section so hiding is never silent. */}
        {hiddenSystemTemplates.length > 0 && (
          <SettingsGroup>
            <button
              type="button"
              onClick={() => setShowHidden((v) => !v)}
              aria-expanded={showHidden}
              className="flex items-center gap-2 px-1 text-xs font-medium text-muted-foreground"
            >
              <ChevronDownIcon
                className={cn('h-4 w-4 shrink-0 transition-transform', !showHidden && '-rotate-90')}
              />
              <span>{t('section_hidden')}</span>
              <span className="tabular-nums">{hiddenSystemTemplates.length}</span>
            </button>
            {showHidden && (
              <div>
                {hiddenSystemTemplates.map((tt) => (
                  <div
                    key={tt.id}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline px-1 py-3 transition-colors duration-150 hover:bg-secondary/60"
                  >
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
                      <span className="truncate text-sm text-muted-foreground">{tt.name}</span>
                      <span className="text-xs text-muted-foreground">
                        {tGroup(GROUP_LABEL_KEYS[libraryTemplateGroup(tt)])}
                        {tt.entity_type !== 'all' && ` · ${ENTITY_LABELS[tt.entity_type]}`}
                      </span>
                    </span>
                    {canWrite && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => handleToggleHidden(tt.id, false)}
                        loading={hidingId === tt.id}
                        aria-label={t('unhide')}
                        title={t('unhide')}
                        className="shrink-0 text-muted-foreground hover:text-foreground"
                      >
                        {hidingId !== tt.id && <EyeIcon className="h-3.5 w-3.5" />}
                      </Button>
                    )}
                    <RowFailure className="basis-full">{failureFor(tt.id)}</RowFailure>
                  </div>
                ))}
              </div>
            )}
          </SettingsGroup>
        )}

        {/* Team templates. A byrå's (or anyone else's) team templates are
            read here and edited where the team is: for the byrå, its
            settings (Mallar för klienterna). The viewer's own team's are
            edited here, as before. */}
        {teamTemplates.length > 0 && (
          <TemplateSection
            title={
              teamOrigin.byraName
                ? t('section_from_byra', { name: teamOrigin.byraName })
                : teamOrigin.readOnly
                  ? t('section_from_byra_unnamed')
                  : t('section_team')
            }
            aside={
              teamOrigin.editAtByra ? (
                <Link
                  href={BYRA_TEMPLATES_HREF}
                  className="text-xs text-muted-foreground underline decoration-foreground/25 underline-offset-[3px] hover:text-foreground"
                >
                  {t('edit_at_byra')}
                </Link>
              ) : undefined
            }
            templates={teamTemplates}
            expandedId={expandedId}
            onToggle={setExpandedId}
            deletingId={deletingId}
            onDelete={handleDelete}
            failureFor={failureFor}
            canDelete={canWrite && !teamOrigin.readOnly}
            canEdit={canWrite && !teamOrigin.readOnly}
            onEdit={setActiveTemplate}
            entityLabels={ENTITY_LABELS}
          />
        )}

        {/* Company templates */}
        {companyTemplates.length > 0 && (
          <TemplateSection
            title={t('section_company')}
            templates={companyTemplates}
            expandedId={expandedId}
            onToggle={setExpandedId}
            deletingId={deletingId}
            onDelete={handleDelete}
            failureFor={failureFor}
            canDelete={canWrite}
            canEdit={canWrite}
            onEdit={setActiveTemplate}
            entityLabels={ENTITY_LABELS}
          />
        )}
      </>
    )}

    {/* Shared edit / customize dialog. Editing a company or team template uses
        PUT; customizing a read-only system template creates a company-scoped
        copy via POST. The form is keyed by template id so it re-seeds state when
        switching between rows. */}
    <Dialog open={!!activeTemplate} onOpenChange={(open) => { if (!open) setActiveTemplate(null) }}>
      <DialogContent size="form">
        <DialogHeader>
          <DialogTitle>
            {activeTemplate?.is_system ? t('customize_dialog_title') : t('edit_dialog_title')}
          </DialogTitle>
        </DialogHeader>
        {activeTemplate && (
          <TemplateForm
            key={activeTemplate.id}
            mode={activeTemplate.is_system ? 'duplicate' : 'edit'}
            initialTemplate={activeTemplate}
            entityLabels={ENTITY_LABELS}
            duplicateNamePool={companyTemplateNames}
            onSaved={() => {
              setActiveTemplate(null)
              refreshTemplates()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
    </>
  )
}

/**
 * The byrå's settings, Mallar för klienterna: the byrå's team templates,
 * which every client of the byrå books with, edited with the same rows and
 * editor as a company's own and the same routes (their scope checks read the
 * open company's team, and RLS asks for a team member who may write in it).
 * The caller renders it while the open company is one of the byrå's clients.
 */
export function ByraTemplatesPanel({ teamId }: { teamId: string }) {
  const t = useTranslations('settings_booking_templates')
  const { canWrite } = useCanWrite()
  const ENTITY_LABELS = useEntityLabels()
  const topBar = useSettingsTopBarSlots() !== null
  const { templates, isLoading, error: templatesError, refresh: retryTemplates } = useBookingTemplates()
  const { deletingId, handleDelete, failureFor } = useDeleteTemplate()
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [activeTemplate, setActiveTemplate] = useState<BookingTemplateLibrary | null>(null)

  const teamTemplates = templates.filter((tt) => tt.team_id === teamId && !tt.is_system)
  const loadFailed = !!templatesError && templates.length === 0
  const refreshTemplates = () => {
    void invalidateReferenceData('ref:booking-templates')
  }

  const createButton = canWrite ? (
    <Button size={topBar ? 'toolbar' : 'default'} onClick={() => setShowCreate(true)}>
      <PlusIcon className="h-4 w-4" />
      {t('new_template')}
    </Button>
  ) : null

  return (
    <>
      {createButton &&
        (topBar ? <SettingsTopBarPortal slot="action">{createButton}</SettingsTopBarPortal> : <div className="px-1 pt-3">{createButton}</div>)}

      {isLoading ? (
        <SettingsListSkeleton rows={4} />
      ) : loadFailed ? (
        <LoadError title={t('toast_fetch_failed')} onRetry={() => void retryTemplates()} />
      ) : teamTemplates.length === 0 ? (
        <EmptyState title={t('byra_empty')} />
      ) : (
        <TemplateSection
          title={t('section_byra')}
          templates={teamTemplates}
          expandedId={expandedId}
          onToggle={setExpandedId}
          deletingId={deletingId}
          onDelete={handleDelete}
          failureFor={failureFor}
          canDelete={canWrite}
          canEdit={canWrite}
          onEdit={setActiveTemplate}
          entityLabels={ENTITY_LABELS}
        />
      )}

      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('create_dialog_title')}</DialogTitle>
          </DialogHeader>
          <TemplateForm
            mode="create"
            teamId={teamId}
            entityLabels={ENTITY_LABELS}
            duplicateNamePool={teamTemplates.map((tt) => tt.name)}
            onSaved={() => {
              setShowCreate(false)
              refreshTemplates()
            }}
          />
        </DialogContent>
      </Dialog>

      <Dialog open={!!activeTemplate} onOpenChange={(open) => { if (!open) setActiveTemplate(null) }}>
        <DialogContent size="form">
          <DialogHeader>
            <DialogTitle>{t('edit_dialog_title')}</DialogTitle>
          </DialogHeader>
          {activeTemplate && (
            <TemplateForm
              key={activeTemplate.id}
              mode="edit"
              initialTemplate={activeTemplate}
              entityLabels={ENTITY_LABELS}
              onSaved={() => {
                setActiveTemplate(null)
                refreshTemplates()
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function TemplateSection({
  title,
  aside,
  templates,
  expandedId,
  onToggle,
  deletingId,
  onDelete,
  canDelete,
  canEdit = false,
  canCustomize = false,
  canHide = false,
  onEdit,
  onCustomize,
  onHide,
  hidingId = null,
  entityLabels,
  failureFor,
}: {
  title: string
  /** A quiet link at the end of the section's eyebrow line. */
  aside?: React.ReactNode
  templates: BookingTemplateLibrary[]
  expandedId: string | null
  onToggle: (id: string | null) => void
  deletingId: string | null
  onDelete: (id: string) => void
  canDelete: boolean
  canEdit?: boolean
  canCustomize?: boolean
  canHide?: boolean
  onEdit?: (template: BookingTemplateLibrary) => void
  onCustomize?: (template: BookingTemplateLibrary) => void
  onHide?: (template: BookingTemplateLibrary) => void
  hidingId?: string | null
  entityLabels: Record<string, string>
  /** Why a template's last action failed, said in a line under its row (RowFailure). */
  failureFor?: (id: string) => string | null
}) {
  const t = useTranslations('settings_booking_templates')
  const tGroup = useTranslations('tx_template_picker')
  const tCommon = useTranslations('common')
  // A line saved without text shows its account's name, as it is booked.
  const { accounts } = useAccounts()
  const accountNames = useMemo(
    () => new Map(accounts.map((a) => [a.account_number, a.account_name])),
    [accounts],
  )
  return (
    <SettingsGroup>
      {/* Origin eyebrow with count; mirrors SettingsGroup's label line. */}
      <div className="flex items-center gap-2 px-1">
        <p className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <span>{title}</span>
          <span className="tabular-nums">{templates.length}</span>
        </p>
        {aside ? <span className="ml-auto">{aside}</span> : null}
      </div>
      <div>
        {templates.map((tt) => {
          const isExpanded = expandedId === tt.id
          const isConvertible = convertLibraryToBookingTemplate(tt) !== null
          const busy = hidingId === tt.id || deletingId === tt.id
          return (
            <div key={tt.id} className="border-b-hairline">
              <div className="group flex items-center gap-3 px-1 py-3 transition-colors duration-150 hover:bg-secondary/60">
                <button
                  type="button"
                  onClick={() => onToggle(isExpanded ? null : tt.id)}
                  aria-expanded={isExpanded}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <ChevronDownIcon
                    className={cn(
                      'h-4 w-4 shrink-0 text-muted-foreground transition-transform',
                      !isExpanded && '-rotate-90',
                    )}
                  />
                  <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="truncate text-sm">{tt.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {tGroup(GROUP_LABEL_KEYS[libraryTemplateGroup(tt)])}
                      {tt.entity_type !== 'all' && ` · ${entityLabels[tt.entity_type]}`}
                      {isPerLineTemplate(tt) && ` · ${t('per_line_meta')}`}
                    </span>
                    {!isConvertible && (
                      <Badge variant="warning" className="px-1.5 py-0 text-xs">
                        {t('unconvertible_badge')}
                      </Badge>
                    )}
                  </span>
                </button>
                {/* The same icons on every row wait for the row's hover (keyboard focus and touch show them). */}
                <span className={cn('flex shrink-0 items-center gap-1', HOVER_REVEAL_CLASS, busy && 'opacity-100')}>
                  {canCustomize && onCustomize && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => onCustomize(tt)}
                      aria-label={t('customize')}
                      title={t('customize')}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <Square2StackIcon className="h-4 w-4" />
                    </Button>
                  )}
                  {canHide && onHide && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => onHide(tt)}
                      loading={hidingId === tt.id}
                      aria-label={t('hide')}
                      title={t('hide')}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      {hidingId !== tt.id && <EyeSlashIcon className="h-3.5 w-3.5" />}
                    </Button>
                  )}
                  {canEdit && onEdit && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => onEdit(tt)}
                      aria-label={t('edit')}
                      title={t('edit')}
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                    >
                      <PencilIcon className="h-4 w-4" />
                    </Button>
                  )}
                  {canDelete && (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => onDelete(tt.id)}
                      loading={deletingId === tt.id}
                      aria-label={tCommon('delete')}
                      title={tCommon('delete')}
                      className="shrink-0 text-muted-foreground hover:text-destructive"
                    >
                      {deletingId !== tt.id && <TrashIcon className="h-3.5 w-3.5" />}
                    </Button>
                  )}
                </span>
              </div>
              {isExpanded && (
                <div className="px-1 pb-3">
                  {tt.description && (
                    <p className="mb-2 text-xs text-muted-foreground">{tt.description}</p>
                  )}
                  <table className="w-full text-xs">
                    <thead>
                      <tr>
                        <th className={cn(VTH_CLASS, 'w-14')}>{t('th_account')}</th>
                        <th className={VTH_CLASS}>{t('th_description')}</th>
                        <th className={cn(VTH_CLASS, 'w-16 text-center')}>{t('th_type')}</th>
                        <th className={cn(VTH_CLASS, 'w-12 text-right')}>{t('th_debit')}</th>
                        <th className={cn(VTH_CLASS, 'w-12 pr-0 text-right')}>{t('th_credit')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tt.lines.map((line: BookingTemplateLibraryLine, i: number) => {
                        const vatRate = line.type === 'vat' ? templateLineVatRate(line) : undefined
                        return (
                          <tr key={i}>
                            <td className={cn(VTD_CLASS, 'font-mono')}>{line.account}</td>
                            <td className={VTD_CLASS}>{templateLineLabel(line, (account) => accountNames.get(account))}</td>
                            <td className={cn(VTD_CLASS, 'text-center')}>
                              {vatRate
                                ? t('vat_with_rate', { rate: (vatRate * 100).toFixed(0) })
                                : line.type === 'settlement' ? t('type_settlement') : t('type_cost_revenue')}
                            </td>
                            <td className={cn(VTD_CLASS, 'text-right')}>{line.side === 'debit' ? t('debit_short') : ''}</td>
                            <td className={cn(VTD_CLASS, 'pr-0 text-right')}>{line.side === 'credit' ? t('credit_short') : ''}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              <RowFailure className="px-1 pb-2">{failureFor?.(tt.id)}</RowFailure>
            </div>
          )
        })}
      </div>
    </SettingsGroup>
  )
}
