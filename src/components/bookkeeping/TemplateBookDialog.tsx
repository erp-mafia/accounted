'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { cn, formatCurrency } from '@/lib/utils'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { isPerLineTemplate, templateFormLines } from '@/lib/bookkeeping/template-library'
import {
  balancingAmountInput,
  checkTemplateLines,
  shownTemplateLines,
  templateLinesSeed,
  withLineAccount,
  withLineAmount,
  withLineDimension,
  type TemplateLinesEdits,
} from '@/lib/bookkeeping/template-line-edit'
import { proposalLinesToFormLines } from '@/lib/bookkeeping/proposal-lines'
import { useProposalPreview } from '@/lib/hooks/use-proposal-preview'
import type { BookingTemplate } from '@/lib/bookkeeping/booking-templates'
import TemplatePicker from '@/components/transactions/TemplatePicker'
import { KonteringLinesEditor } from '@/components/bookkeeping/KonteringLinesEditor'
import { useCompany } from '@/contexts/CompanyContext'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { parseAmountInput } from '@/lib/money'
import { ArrowLeftIcon, ArrowUturnLeftIcon, CheckIcon, HashtagIcon } from '@/components/icons'
import type { BookingTemplateLibrary } from '@/types'
import { useAccounts, useCompanySettings, useFiscalPeriods } from '@/lib/reference-data/hooks'
import type { FormLine } from '@/components/bookkeeping/JournalEntryForm'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { rememberPostedMonth, voucherDateNotice } from '@/lib/bookkeeping/voucher-date-notice'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { AttnLine } from '@/components/ui/attn-line'
import VoucherWarningsDialog from '@/components/bookkeeping/VoucherWarningsDialog'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { Badge } from '@/components/ui/badge'
import NoDocRequiredChoice from '@/components/bookkeeping/NoDocRequiredChoice'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Fired after a verifikat is booked from a template. */
  onCreated: () => void
}

/**
 * A line in the dialog. `side` is the side a per-line template's line books
 * on: its amount field there is the one marked for typing. A line the person
 * adds, and every line of a ratio template, has none.
 */
type DialogLine = FormLine & { side?: 'debit' | 'credit' }

const BLANK_LINE: DialogLine = { account_number: '', debit_amount: '', credit_amount: '', line_description: '' }

/** Whether this amount field is on the side a per-line mall's line does not book on. */
function isOtherSide(line: DialogLine | undefined, field: 'debit_amount' | 'credit_amount'): boolean {
  if (!line?.side) return false
  return line.side !== (field === 'debit_amount' ? 'debit' : 'credit')
}

/** A line's dimensions as one short tag, e.g. "KS01 · P001", in dimension number order. */
function compactDimensions(dimensions: Record<string, string>): string {
  return Object.entries(dimensions)
    .filter(([, code]) => code)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, code]) => code)
    .join(' · ')
}

/**
 * "Bokför från mall" (UI-migration plan PR 4, scene 9): a centered modal
 * with the same picker every other surface uses (catalog, standard and own
 * library templates, by family), then date, verifikationstext (the mall's
 * name until changed) + editable amount that recomputes
 * the kontering live, a "Balanserar" row, and direct booking (user action, so
 * no Granskning detour).
 *
 * The kontering is the mall's starting point, not a lock (crm#1351): its
 * lines sit in the same editor as a verifikat's, so a share that differs
 * from booking to booking (a fee taken off a payout) is adjusted before
 * booking, and booking waits until debit and credit match. A new total or
 * another mall computes the lines again; the mall itself is never changed
 * (lib/bookkeeping/template-line-edit.ts).
 *
 * A line's kostnadsställe and projekt are booked with it, so they show on the
 * line as a tag, and with dimensions on, the line's # button opens their
 * fields under the account, as in Bokför direkt.
 */
export default function TemplateBookDialog({ open, onOpenChange, onCreated }: Props) {
  const t = useTranslations('bookkeeping')
  const tLines = useTranslations('journal_form')
  const { toast } = useToast()

  const { company } = useCompany()
  const { periods } = useFiscalPeriods()
  const { period: workingPeriod } = useFiscalScope()
  const { accounts, isLoading: accountsLoading } = useAccounts()
  // The # button per line shows only with dimensions on, as in the verifikat
  // form; a tag the mall set shows either way, because it is booked.
  const { settings: companySettings } = useCompanySettings()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  // The line whose dimension fields are open under its account. Every opening
  // is its own (see dimFieldsRef): a row opened again after a line was removed
  // can hold another line.
  const [dimFields, setDimFields] = useState<{ row: number; opening: number } | null>(null)
  const dimRow = dimFields?.row ?? null
  const dimOpenings = useRef(0)
  const setDimRow = (row: number | null) => {
    setDimFields(row === null ? null : { row, opening: ++dimOpenings.current })
  }
  const [selected, setSelected] = useState<
    { kind: 'library'; raw: BookingTemplateLibrary } | { kind: 'static'; template: BookingTemplate } | null
  >(null)
  const [entryDate, setEntryDate] = useState(() => todayIsoStockholm())
  const [amountInput, setAmountInput] = useState('')
  // The person's changes to the computed lines, for the mall and total they were made on.
  const [edits, setEdits] = useState<TemplateLinesEdits<DialogLine> | null>(null)
  // Which button's request is in flight: only that one spins, both stay disabled.
  const [submitting, setSubmitting] = useState<'book' | 'draft' | null>(null)
  // A failed booking says so in the footer and the dialog stays open (DialogFailure), never in a toast.
  const [failure, setFailure] = useDialogFailure(open)
  // The warnings a refused booking came back with (VOUCHER_NEEDS_CONFIRMATION),
  // shown for the person to confirm or go back and correct the lines.
  const [voucherWarnings, setVoucherWarnings] = useState<VoucherWarning[] | null>(null)
  // "Inget underlag krävs", as in Ny verifikation: off until the person turns
  // it on, sent with a posting only, never with a draft. The route marks the
  // verifikat it posts and answers beside it whether the mark stuck.
  const [noDocRequired, setNoDocRequired] = useState(false)
  const [noDocReason, setNoDocReason] = useState('')
  // The verifikationstext as typed; null until the person changes it, so it
  // starts as the mall's name and follows a newly picked mall.
  const [descriptionInput, setDescriptionInput] = useState<string | null>(null)

  // Reset per open so yesterday's half-typed amount never leaks into today.
  useEffect(() => {
    if (open) return
    setSelected(null)
    setAmountInput('')
    setEdits(null)
    setDimFields(null)
    setDescriptionInput(null)
    setEntryDate(todayIsoStockholm())
    setNoDocRequired(false)
    setNoDocReason('')
  }, [open])

  const amount = useMemo(() => {
    const parsed = parseAmountInput(amountInput)
    return parsed !== null && parsed > 0 ? parsed : 0
  }, [amountInput])

  const accountNames = useMemo(
    () => new Map(accounts.map((a) => [a.account_number, a.account_name])),
    [accounts],
  )
  // A per-line mall has no total: each line gets its own amount, a line left
  // empty is not booked, and booking waits until debit and credit match.
  const perLine = selected?.kind === 'library' && isPerLineTemplate(selected.raw)

  // The live kontering, recomputed on every amount change: an own library
  // template from its line pattern (applyTemplate), a catalog template by
  // the server the way a bank row of that total is booked with it (moms,
  // omvänd skattskyldighet settled with the company's momskoder). A per-line
  // mall's lines carry no amounts, so they need none.
  const staticPreview = useProposalPreview(
    selected?.kind === 'static' && amount > 0 ? { amount, template_id: selected.template.id } : null,
  )
  const computedLines = useMemo<DialogLine[]>(() => {
    if (!selected) return []
    const name = (accountNumber: string) => accountNames.get(accountNumber)
    if (selected.kind === 'library' && isPerLineTemplate(selected.raw)) {
      const templateLines = selected.raw.lines
      return templateFormLines(selected.raw, 0, name).map((line, i) => ({ ...line, side: templateLines[i]?.side }))
    }
    if (amount <= 0) return []
    return selected.kind === 'library'
      ? templateFormLines(selected.raw, amount, name)
      : proposalLinesToFormLines(staticPreview.lines)
  }, [selected, amount, staticPreview.lines, accountNames])
  // Never book lines computed for an amount the field no longer shows.
  const linesPending = selected?.kind === 'static' && staticPreview.loading
  const selectedName = selected ? (selected.kind === 'library' ? selected.raw.name : selected.template.name_sv) : null
  // A mall booked every day (a dagskassa) gets its date or a changed heading
  // here instead of one mall per variant, as Ny verifikation allows.
  const description = (descriptionInput ?? selectedName ?? '').trim()
  const seed = templateLinesSeed(
    selected ? (selected.kind === 'library' ? selected.raw.id : selected.template.id) : '',
    perLine ? 0 : amount,
  )
  const lines = shownTemplateLines(computedLines, edits, seed)
  const edited = edits !== null && edits.seed === seed
  const check = useMemo(() => checkTemplateLines(lines), [lines])
  const balanced = !linesPending && check.bookable

  // Every change starts from the lines as they are when it lands and belongs
  // to this mall and total.
  const editLines = (change: (current: DialogLine[]) => DialogLine[]) => {
    if (linesPending) return
    setEdits((current) => ({ seed, lines: change(shownTemplateLines(computedLines, current, seed)) }))
  }

  // The mall, total and opening the open dimension fields belong to. A new
  // code is created by a request, and its pick lands when the request
  // answers: only while the same fields are still open, so it never reaches
  // another line, another total or a closed dialog.
  const dimFieldsKey = dimFields === null ? null : `${seed}#${dimFields.opening}`
  const dimFieldsRef = useRef<string | null>(null)
  useEffect(() => {
    dimFieldsRef.current = dimFieldsKey
  }, [dimFieldsKey])

  const periodForDate = periods.find(
    (p) => p.period_start <= entryDate && entryDate <= p.period_end,
  )
  const dateNotice = voucherDateNotice({ entryDate, dateIsStated: false, datePeriod: periodForDate, workingPeriod })

  // `asDraft` posts with ?as_draft=true, which the route already understands
  // (createDraftEntry vs createJournalEntry). A draft gets no voucher number
  // and stays editable, matching the "Spara som utkast" affordance the manual
  // JournalEntryForm has always had. Booking from a template previously
  // committed straight away, with no way to review first.
  // `acknowledged`: the warning codes the person confirmed in the warnings
  // dialog. The server checks again and refuses anything new.
  const handleBook = async (asDraft = false, acknowledged?: string[]) => {
    if (!selected || !balanced || !description) return
    setFailure(null)
    if (!periodForDate) {
      setFailure(t('tpl_no_period'))
      return
    }
    setSubmitting(asDraft ? 'draft' : 'book')
    try {
      const res = await fetch(
        `/api/bookkeeping/journal-entries${asDraft ? '?as_draft=true' : ''}`,
        {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fiscal_period_id: periodForDate.id,
          entry_date: entryDate,
          description,
          lines: check.postLines,
          ...(acknowledged ? { acknowledged_warnings: acknowledged } : {}),
          ...(noDocRequired && !asDraft
            ? { no_document_required: { reason: noDocReason.trim() || null } }
            : {}),
        }),
        },
      )
      const result = await res.json()
      if (!res.ok) {
        // A voucher that deviates is not a failure: show what deviates and
        // let the person book it anyway, as the manual form does. As a toast
        // it said "read the warnings and confirm" with neither on screen.
        const warnings = result?.error?.details?.warnings
        if (!asDraft && result?.error?.code === 'VOUCHER_NEEDS_CONFIRMATION' && Array.isArray(warnings)) {
          setVoucherWarnings(warnings as VoucherWarning[])
          return
        }
        setFailure(`${asDraft ? t('tpl_toast_draft_failed') : t('toast_post_failed')}: ${getErrorMessage(result, { context: 'journal_entry' })}`)
        return
      }
      // MRU ordering for the next open; fire-and-forget.
      if (selected.kind === 'library') {
        void fetch(`/api/settings/booking-templates/${selected.raw.id}/touch`, {
          method: 'POST',
        }).catch(() => {}) // ordering only: the booking already landed
      }
      if (!asDraft && result.no_document_required === false) {
        // Posted, but "Inget underlag krävs" did not stick: the verifikat
        // shows as missing underlag until it is marked in the list.
        toast({
          title: tLines('toast_created_no_doc_mark_failed_title'),
          description: tLines('toast_created_no_doc_mark_failed_description', {
            voucher: formatVoucher(result.data ?? {}),
          }),
          variant: 'destructive',
        })
      } else {
        toast({
          title: asDraft ? t('tpl_toast_draft_saved_title') : t('toast_posted_title'),
          description: asDraft
            ? t('tpl_toast_draft_saved_description')
            : t('toast_posted_description', {
                voucher: formatVoucher(result.data ?? {}),
              }),
        })
      }
      if (!asDraft) rememberPostedMonth(company?.id, entryDate)
      onOpenChange(false)
      onCreated()
    } catch {
      setFailure(t('toast_post_failed_generic'))
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <>
    <VoucherWarningsDialog
      warnings={voucherWarnings}
      processing={submitting !== null}
      onCancel={() => setVoucherWarnings(null)}
      onConfirm={() => {
        const confirmed = voucherWarnings
        setVoucherWarnings(null)
        if (confirmed) void handleBook(false, confirmed.map((warning) => warning.code))
      }}
    />
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent
        className={cn('sm:min-w-[460px]', selected ? 'sm:max-w-2xl' : 'sm:max-w-lg')}
        // Escape with a line's dimension fields open closes the fields, not
        // the dialog and the lines the person has adjusted. Fields left open
        // on a line that is gone (a cleared total) hold nothing back.
        onEscapeKeyDown={(e) => {
          if (dimRow === null || !lines[dimRow]) return
          e.preventDefault()
          setDimRow(null)
        }}
      >
        <DialogHeader>
          {/* data-ph-mask: the template name is user data */}
          <DialogTitle data-ph-mask="">
            {selectedName ?? t('tpl_dialog_title')}
          </DialogTitle>
        </DialogHeader>

        {!selected ? (
          <div className="-mx-2 flex h-[420px] min-h-0 flex-col overflow-hidden">
            <TemplatePicker
              direction="all"
              entityType={company?.entity_type}
              dense
              includeSystemLibrary
              onSelect={(template) => setSelected({ kind: 'static', template })}
              onPickLibraryTemplate={(raw) => setSelected({ kind: 'library', raw })}
            />
          </div>
        ) : (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => {
                setSelected(null)
                setDimRow(null)
                setDescriptionInput(null)
                setFailure(null)
              }}
              disabled={submitting !== null}
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
            >
              <ArrowLeftIcon className="h-3.5 w-3.5" />
              {t('tpl_back')}
            </button>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="tpl-date">{t('tpl_date_label')}</Label>
                <Input
                  id="tpl-date"
                  type="date"
                  value={entryDate}
                  onChange={(e) => setEntryDate(e.target.value)}
                />
              </div>
              {!perLine && (
                <div className="space-y-2">
                  <Label htmlFor="tpl-amount">{t('tpl_amount_label')}</Label>
                  <Input
                    id="tpl-amount"
                    inputMode="decimal"
                    placeholder="0,00"
                    value={amountInput}
                    onChange={(e) => setAmountInput(e.target.value)}
                    autoFocus
                    className="tabular-nums"
                  />
                </div>
              )}
            </div>
            {dateNotice?.kind === 'other_year' && (
              <AttnLine>{tLines('date_other_year', { year: dateNotice.year, working: dateNotice.working })}</AttnLine>
            )}

            <div className="space-y-2">
              <Label htmlFor="tpl-description">{tLines('description')}</Label>
              {/* data-ph-mask: the verifikationstext is user data */}
              <Input
                id="tpl-description"
                data-ph-mask=""
                value={descriptionInput ?? selectedName ?? ''}
                onChange={(e) => setDescriptionInput(e.target.value)}
                placeholder={tLines('description_placeholder')}
                aria-invalid={!description}
              />
              {!description && (
                <p className="text-xs text-destructive">{tLines('validation_description')}</p>
              )}
            </div>

            {/* Live kontering: the mall's lines, editable before booking */}
            {(selected.kind === 'static' && staticPreview.error) || lines.length === 0 ? (
              <div className="rounded-lg bg-control shadow-raised">
                {selected.kind === 'static' && staticPreview.error ? (
                  <p role="alert" className="px-3 py-4 text-center text-[13px] text-destructive">
                    {staticPreview.error}
                  </p>
                ) : (
                  <p className="px-3 py-4 text-center text-[13px] text-muted-foreground">
                    {t('tpl_enter_amount')}
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {perLine ? t('tpl_lines_hint_per_line') : t('tpl_lines_hint')}
                </p>
                <KonteringLinesEditor
                  lines={lines}
                  accounts={accounts}
                  accountName={(accountNumber) => accountNames.get(accountNumber)}
                  accountsDisabled={accountsLoading || linesPending}
                  onAccountChange={(index, accountNumber) =>
                    editLines((current) =>
                      withLineAccount(current, index, accountNumber, accountNames.get(accountNumber) ?? ''),
                    )
                  }
                  onAmountChange={(index, field, value) =>
                    editLines((current) => withLineAmount(current, index, field, value))
                  }
                  amountInputProps={(index, field) => ({
                    onDoubleClick: () => {
                      const fill = balancingAmountInput(lines, index, field)
                      if (fill !== null) editLines((current) => withLineAmount(current, index, field, fill))
                    },
                    title: t('tpl_fill_balance_tooltip'),
                    // A per-line mall's line is typed on its own side: the
                    // other side's field stays blank instead of showing 0,00.
                    ...(isOtherSide(lines[index], field) ? { placeholder: '' } : {}),
                  })}
                  onAdd={() => editLines((current) => [...current, { ...BLANK_LINE }])}
                  onRemove={(index) => {
                    setDimRow(null)
                    editLines((current) => current.filter((_, i) => i !== index))
                  }}
                  renderAccountExtra={(index) => {
                    const dimensions = lines[index]?.dimensions
                    if (dimensionsEnabled && dimRow === index) {
                      return (
                        <div className="mt-2">
                          {/* Keyed by the mall and total: a new total starts
                              the fields over, so a pick that came too late
                              for the old lines never shows on the new ones.
                              Locked while the lines are recomputed, as the
                              account picker is. */}
                          <LineDimensionFields
                            key={seed}
                            stacked
                            disabled={linesPending}
                            dimensions={dimensions}
                            onChange={(dimNo, code) => {
                              if (dimFieldsRef.current !== dimFieldsKey) return
                              editLines((current) => withLineDimension(current, index, dimNo, code))
                            }}
                            inputClassName="h-8"
                          />
                        </div>
                      )
                    }
                    if (!dimensions || Object.keys(dimensions).length === 0) return null
                    return (
                      // A long code wraps inside the account cell instead of running past it.
                      <Badge
                        data-ph-mask=""
                        variant="outline"
                        className="mt-1 h-auto max-w-full whitespace-normal break-all py-0.75 font-mono text-xs font-normal"
                      >
                        {compactDimensions(dimensions)}
                      </Badge>
                    )
                  }}
                  renderRowActions={
                    dimensionsEnabled
                      ? (index) => (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            onClick={() => setDimRow(dimRow === index ? null : index)}
                            className={
                              Object.keys(lines[index]?.dimensions ?? {}).length > 0
                                ? 'text-foreground'
                                : 'text-muted-foreground'
                            }
                            aria-label={tLines('row_dimensions_aria')}
                            aria-expanded={dimRow === index}
                            title={tLines('row_dimensions_aria')}
                          >
                            <HashtagIcon className="h-4 w-4" />
                          </Button>
                        )
                      : undefined
                  }
                  labels={{
                    account: tLines('col_account'),
                    debit: tLines('col_debit'),
                    credit: tLines('col_credit'),
                    addRow: tLines('add_line'),
                    removeRow: tLines('remove_line'),
                  }}
                  toolbar={
                    edited ? (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          // Closing the fields drops a pick still on its way:
                          // it belongs to lines that are no longer there.
                          setDimRow(null)
                          setEdits(null)
                        }}
                      >
                        <ArrowUturnLeftIcon className="h-4 w-4" aria-hidden />
                        {t('tpl_reset_lines')}
                      </Button>
                    ) : undefined
                  }
                />
                <div
                  className={cn(
                    'flex items-center justify-between border-t-hairline px-1 pt-2 text-xs',
                    balanced ? 'text-success' : 'text-destructive',
                  )}
                >
                  <span className="inline-flex items-center gap-1.5">
                    {balanced && <CheckIcon className="h-3.5 w-3.5" />}
                    {balanced
                      ? t('tpl_balances')
                      : check.incomplete > 0
                        ? t('tpl_line_incomplete')
                        : check.difference !== 0
                          ? t('tpl_not_balancing_diff', { amount: formatCurrency(Math.abs(check.difference)) })
                          : t('tpl_not_balancing')}
                  </span>
                  <span className="tabular-nums">
                    {formatCurrency(check.totalDebit)} / {formatCurrency(check.totalCredit)}
                  </span>
                </div>
              </div>
            )}

            <NoDocRequiredChoice
              checked={noDocRequired}
              onCheckedChange={setNoDocRequired}
              reason={noDocReason}
              onReasonChange={setNoDocReason}
              disabled={submitting !== null}
            />

            <DialogFooter>
              {failure && <DialogFailure>{failure}</DialogFailure>}
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting !== null}>
                {t('tpl_cancel')}
              </Button>
              <Button
                variant="outline"
                onClick={() => void handleBook(true)}
                disabled={!balanced || !description || submitting !== null}
                loading={submitting === 'draft'}
                title={t('tpl_save_draft_tooltip')}
              >
                {t('tpl_save_draft')}
              </Button>
              <Button
                onClick={() => void handleBook()}
                disabled={!balanced || !description || submitting !== null}
                loading={submitting === 'book'}
              >
                {t('tpl_book')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
    </>
  )
}
