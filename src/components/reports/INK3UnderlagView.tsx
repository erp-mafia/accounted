'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  ArrowDownTrayIcon,
  ArrowUturnLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExclamationCircleIcon,
  PencilIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Badge } from '@/components/ui/badge'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { LoadError } from '@/components/ui/empty-state'
import { HelpPopover } from '@/components/ui/help-popover'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AccountNumber } from '@/components/ui/account-number'
import { StepBar } from '@/components/ui/step-bar'
import { IncomeTaxSkatteverketStatus, useYearAtSkatteverket } from '@/components/reports/IncomeTaxSkatteverketStatus'
import {
  IncomeTaxStepBar,
  IncomeTaxStepper,
  PassedChecks,
  StepPanel,
  useIncomeTaxStep,
} from '@/components/reports/IncomeTaxSteps'
import { DeclarationFold, DeclarationSection } from '@/components/reports/declaration-parts'
import { DeclarationWarnings } from '@/components/reports/DeclarationWarnings'
import { formatWholeKronor } from '@/components/reports/DeclarationRutaRow'
import { ReportStepsLoading } from '@/components/reports/ReportLoading'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { ink3CheckItems } from '@/lib/reports/income-tax-steps'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { ink3FieldsAwaitingInput, ink3IsPercent, ink3Sections, ink3SignMark } from '@/lib/reports/ink3/presentation'
import type {
  Ink3Field,
  Ink3FieldValue,
  Ink3FirstPageField,
  Ink3FirstPageGroup,
  Ink3Inputs,
  Ink3Treatment,
  Ink3Underlag,
} from '@/lib/reports/ink3/types'

/**
 * The INK3 underlag for an ideell förening (#47): what goes in each ruta of
 * INK3R, INK3S and INK3SUF, the per-account treatment that builds the taxable
 * column, the allmännyttig statement, and an override per ruta. Three steps,
 * like the moms page: Kontrollera (what stops the return, the questions and
 * the amounts only the förening can give), Granska (the blanketter) and
 * Lämna in. The user types the figures into Skatteverket's e-tjänst and signs
 * the first page there, or sends the return to Skatteverket from here where
 * the company can (IncomeTaxSkatteverketStatus). Ruta labels are
 * Skatteverket's and stay Swedish in both locales.
 */

const FORENING_GUIDE_URL =
  'https://skatteverket.se/foreningar/deklarera/deklareraforideellforeningellerstiftelse.4.1927c51b15e7ee438721ff8.html'

/** What the screen edits: amounts as typed text until saved. */
interface Draft {
  allmannyttig: boolean | null
  treatments: Record<string, Ink3Treatment>
  values: Record<string, string | boolean>
  /** First-page rutor (1.3, 1.4, 1.7-1.15) as typed text. */
  firstPage: Record<string, string>
}

/** What a value cell reads: an INK3 field, or a first-page ruta shaped like one. */
type CellField = Pick<
  Ink3Field,
  'code' | 'ruta' | 'label' | 'datatyp' | 'value' | 'computed' | 'source' | 'overridable' | 'needsInput'
> & { unit?: 'kr' | 'kWh' }

const FIRST_PAGE_GROUPS: readonly Ink3FirstPageGroup[] = [
  'inkomstskatt',
  'sarskild_loneskatt',
  'fastighetsavgift',
  'fastighetsskatt',
  'skattereduktion',
]

/** A first-page ruta as a value cell: keyed by its ruta, whole numbers not below zero. */
function firstPageCell(field: Ink3FirstPageField): CellField {
  return {
    code: field.ruta,
    ruta: field.ruta,
    label: field.label,
    datatyp: 'Numeriskt_B',
    value: field.value,
    computed: field.computed,
    source: field.source,
    overridable: field.overridable,
    needsInput: false,
    unit: field.unit,
  }
}

type Statement = 'yes' | 'no' | 'unset'

function draftFromInputs(inputs: Ink3Inputs): Draft {
  const values: Record<string, string | boolean> = {}
  for (const [code, value] of Object.entries(inputs.fieldOverrides)) {
    values[code] = typeof value === 'number' ? String(value) : value
  }
  const firstPage: Record<string, string> = {}
  for (const [ruta, value] of Object.entries(inputs.firstPage ?? {})) firstPage[ruta] = String(value)
  return { allmannyttig: inputs.allmannyttig, treatments: { ...inputs.accountTreatments }, values, firstPage }
}

/** Whole kronor typed by a person: spaces allowed, no öre. */
function parseWholeKronor(text: string): number | null {
  const compact = text.replace(/[\s ]/g, '').replace(/^−/, '-')
  return /^-?\d{1,12}$/.test(compact) ? Number(compact) : null
}

/** The draft as the API body; null with the codes that do not parse. */
function toBody(draft: Draft, fieldsByCode: ReadonlyMap<string, Ink3Field>) {
  const overrides: Record<string, Ink3FieldValue> = {}
  const invalid: string[] = []
  for (const [code, value] of Object.entries(draft.values)) {
    const field = fieldsByCode.get(code)
    if (!field) continue
    if (field.datatyp === 'Str_X') {
      if (value === true) overrides[code] = true
    } else if (field.datatyp === 'Str_36') {
      if (typeof value === 'string' && value.trim() !== '') overrides[code] = value.trim()
    } else if (typeof value === 'string' && value.trim() !== '') {
      const amount = parseWholeKronor(value)
      if (amount === null) invalid.push(code)
      else overrides[code] = amount
    }
  }
  const firstPage: Record<string, number> = {}
  for (const [ruta, value] of Object.entries(draft.firstPage)) {
    if (value.trim() === '') continue
    const amount = parseWholeKronor(value)
    if (amount === null || amount < 0) invalid.push(ruta)
    else firstPage[ruta] = amount
  }
  return {
    invalid,
    body: {
      allmannyttig: draft.allmannyttig,
      account_treatments: draft.treatments,
      field_overrides: overrides,
      first_page: firstPage,
    },
  }
}

function statementOf(value: boolean | null): Statement {
  return value === null ? 'unset' : value ? 'yes' : 'no'
}

function amountText(value: Ink3FieldValue | null, unit: 'kr' | 'kWh' = 'kr'): string {
  if (typeof value !== 'number') return ''
  return unit === 'kWh' ? `${(Math.trunc(value) + 0).toLocaleString('sv-SE')} kWh` : formatWholeKronor(value)
}

export function INK3UnderlagView({
  periodId,
  sendsReturn = false,
}: {
  periodId: string
  /** The company can send the return to Skatteverket from here (incomeTaxApiAvailable). */
  sendsReturn?: boolean
}) {
  const t = useTranslations('ink3_underlag')
  const tSteps = useTranslations('income_tax_steps')
  const { canWrite, lockedTitle } = useViewerLock()
  const errorLocale = useLocale() as ErrorLocale
  const [result, setResult] = useState<{ key: string; data?: Ink3Underlag; error?: string } | null>(null)
  const [saved, setSaved] = useState<Ink3Inputs | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [retryKey, setRetryKey] = useState(0)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [invalidCodes, setInvalidCodes] = useState<string[]>([])

  const fetchKey = `${periodId}:${retryKey}`

  useEffect(() => {
    let cancelled = false
    const query = `period_id=${encodeURIComponent(periodId)}`
    Promise.all([fetch(`/api/reports/ink3?${query}`), fetch(`/api/reports/ink3/inputs?${query}`)])
      .then(async ([underlagRes, inputsRes]) => {
        const underlag = await underlagRes.json().catch(() => null)
        const inputs = await inputsRes.json().catch(() => null)
        if (cancelled) return
        if (!underlagRes.ok || underlag?.error || !inputsRes.ok || !inputs?.data) {
          const failed = !underlagRes.ok || underlag?.error ? underlag : inputs
          setResult({ key: fetchKey, error: getErrorMessage(failed, { locale: errorLocale, fallback: t('load_failed') }) })
          return
        }
        setSaved(inputs.data)
        setDraft(draftFromInputs(inputs.data))
        setResult({ key: fetchKey, data: underlag.data })
      })
      .catch(() => {
        if (!cancelled) setResult({ key: fetchKey, error: t('load_failed') })
      })
    return () => {
      cancelled = true
    }
  }, [fetchKey, periodId, errorLocale, t])

  const upToDate = result !== null && result.key === fetchKey
  const data = result?.data ?? null
  const error = upToDate ? (result.error ?? null) : null
  const loading = !upToDate

  const fieldsByCode = useMemo(() => new Map((data?.fields ?? []).map((f) => [f.code, f])), [data])
  const sections = useMemo(() => (data ? ink3Sections(data.fields) : null), [data])
  const dirty = useMemo(
    () => draft !== null && saved !== null && JSON.stringify(draft) !== JSON.stringify(draftFromInputs(saved)),
    [draft, saved],
  )
  const year = useYearAtSkatteverket({
    periodId,
    refreshKey: retryKey,
    unsaved: dirty,
    sendsReturn,
    ready: data !== null && draft !== null,
  })
  const check = data ? ink3CheckItems(data) : null
  const { step, goTo, next, reviewed, stepperRef } = useIncomeTaxStep(check, year)

  const setValue = (code: string, value: string | boolean | undefined) => {
    setDraft((current) => {
      if (!current) return current
      const values = { ...current.values }
      if (value === undefined) delete values[code]
      else values[code] = value
      return { ...current, values }
    })
  }

  const setFirstPage = (ruta: string, value: string | boolean | undefined) => {
    setDraft((current) => {
      if (!current) return current
      const firstPage = { ...current.firstPage }
      if (typeof value === 'string') firstPage[ruta] = value
      else delete firstPage[ruta]
      return { ...current, firstPage }
    })
  }

  const setTreatment = (account: string, treatment: Ink3Treatment | null) => {
    setDraft((current) => {
      if (!current) return current
      const treatments = { ...current.treatments }
      if (treatment === null) delete treatments[account]
      else treatments[account] = treatment
      return { ...current, treatments }
    })
  }

  const save = async () => {
    if (!draft) return
    const { invalid, body } = toBody(draft, fieldsByCode)
    setInvalidCodes(invalid)
    if (invalid.length > 0) {
      setSaveError(t('invalid_amount'))
      return
    }
    setSaving(true)
    setSaveError(null)
    try {
      const res = await fetch(`/api/reports/ink3/inputs?period_id=${encodeURIComponent(periodId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json?.error) {
        setSaveError(getErrorMessage(json, { locale: errorLocale, fallback: t('save_failed') }))
        return
      }
      setSaved(json.data)
      setDraft(draftFromInputs(json.data))
      setRetryKey((k) => k + 1)
    } catch {
      setSaveError(t('save_failed'))
    } finally {
      setSaving(false)
    }
  }

  if (error) {
    return <LoadError title={error} onRetry={() => setRetryKey((k) => k + 1)} />
  }

  if (!data || !sections || !draft || !check || step === null) return <ReportStepsLoading />

  const valueCell = (field: Ink3Field | null) =>
    field ? (
      <ValueCell
        field={field}
        draftValue={draft.values[field.code]}
        invalid={invalidCodes.includes(field.code)}
        onChange={(value) => setValue(field.code, value)}
      />
    ) : null

  // A bilaga the förening does not file keeps its figures on screen, marked.
  const sectionTitle = (title: string, blankett: 'INK3R' | 'INK3S') =>
    data.blanketter.includes(blankett) ? title : `${title} (${t('not_filed')})`
  const waiting = ink3FieldsAwaitingInput(data.fields, data.blanketter)
  const sending = year.overview !== null
  const guideLink = (
    <a href={FORENING_GUIDE_URL} target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-[3px]">
      {t('how_to_file')}
    </a>
  )
  const purposes = sections.sufPurposes.flatMap((field) => {
    const value = draft.values[field.code]
    if (field.datatyp === 'Str_X') return value === true ? [field.label] : []
    return typeof value === 'string' ? [`${field.label}: ${value}`] : []
  })

  return (
    <div className={`space-y-8 transition-opacity duration-150 ${loading ? 'opacity-60' : ''}`}>
      <IncomeTaxStepper
        step={step}
        onSelect={goTo}
        check={check}
        taxableResult={data.totals.taxableSurplus}
        reviewed={reviewed}
        year={year}
        stepperRef={stepperRef}
      />

      {saveError && (
        <div role="alert" className="flex items-start gap-2 px-1 text-sm text-destructive">
          <ExclamationCircleIcon className="mt-1 h-4 w-4 shrink-0" />
          {saveError}
        </div>
      )}

      <StepPanel step={1} active={step}>
        {check.toFix.length > 0 && (
          <DeclarationWarnings title={tSteps('to_fix_title', { count: check.toFix.length })} warnings={check.toFix} />
        )}

        <section className="px-1">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[13px]">{t('allmannyttig_label')}</span>
            <SegmentedControl<Statement>
              aria-label={t('allmannyttig_label')}
              value={statementOf(draft.allmannyttig)}
              onChange={(value) => setDraft({ ...draft, allmannyttig: value === 'unset' ? null : value === 'yes' })}
              options={[
                { value: 'yes', label: t('allmannyttig_yes') },
                { value: 'no', label: t('allmannyttig_no') },
                { value: 'unset', label: t('allmannyttig_unset') },
              ]}
            />
            <HelpPopover>{t('allmannyttig_note')}</HelpPopover>
          </div>
        </section>

        {draft.allmannyttig === true && (
          <DeclarationSection title={t('suf_purposes')}>
            <div className="grid gap-2 sm:grid-cols-2">
              {sections.sufPurposes.map((field) =>
                field.datatyp === 'Str_X' ? (
                  <label key={field.code} className="flex items-center gap-2 text-[13px]">
                    <Checkbox
                      checked={draft.values[field.code] === true}
                      onCheckedChange={(checked) => setValue(field.code, checked === true ? true : undefined)}
                    />
                    {field.label}
                  </label>
                ) : (
                  <label key={field.code} className="flex items-center gap-2 text-[13px] sm:col-span-2">
                    <span className="shrink-0">{field.label}</span>
                    <Input
                      value={typeof draft.values[field.code] === 'string' ? (draft.values[field.code] as string) : ''}
                      maxLength={36}
                      onChange={(e) => setValue(field.code, e.target.value === '' ? undefined : e.target.value)}
                    />
                  </label>
                ),
              )}
            </div>
          </DeclarationSection>
        )}

        {waiting.length > 0 && (
          <DeclarationSection title={tSteps('ink3_amounts_title')}>
            <Table>
              <TableBody>
                {waiting.map((field) => (
                  <TableRow key={field.code}>
                    <TableCell className="w-14 px-0 py-2 font-mono text-xs text-muted-foreground">{field.ruta ?? ''}</TableCell>
                    <TableCell className="px-0 py-2">{field.label}</TableCell>
                    <TableCell className="px-0 py-2 text-right">{valueCell(field)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </DeclarationSection>
        )}

        <DeclarationSection title={t('accounts_heading')} help={t('accounts_note')}>
          {data.accounts.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{t('accounts_empty')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-0">{t('col_account')}</TableHead>
                  <TableHead className="px-0">{t('col_ruta')}</TableHead>
                  <TableHead className="px-0 text-right">{t('col_amount')}</TableHead>
                  <TableHead className="px-0 text-right">{t('col_treatment')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.accounts.map((account) => (
                  <TableRow key={account.accountNumber}>
                    <TableCell className="px-0 py-2">
                      <AccountNumber number={account.accountNumber} name={account.accountName} size="sm" />
                      <span className="ml-2">{account.accountName}</span>
                    </TableCell>
                    <TableCell className="px-0 py-2 font-mono text-xs text-muted-foreground">{account.ruta}</TableCell>
                    <TableCell className="px-0 py-2 text-right tabular-nums">{formatWholeKronor(account.amount)}</TableCell>
                    <TableCell className="px-0 py-2 text-right">
                      <Select
                        value={draft.treatments[account.accountNumber] ?? 'unset'}
                        onValueChange={(value) =>
                          setTreatment(account.accountNumber, value === 'unset' ? null : (value as Ink3Treatment))
                        }
                      >
                        <SelectTrigger className="ml-auto h-8 w-40" aria-label={`${t('col_treatment')} ${account.accountNumber}`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="taxable">{t('treatment_taxable')}</SelectItem>
                          <SelectItem value="exempt">{t('treatment_exempt')}</SelectItem>
                          <SelectItem value="shared">{t('treatment_shared')}</SelectItem>
                          <SelectItem value="unset">{t('treatment_unset')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </DeclarationSection>

        {check.warnings.length > 0 && (
          <DeclarationWarnings title={tSteps('warnings_title', { count: check.warnings.length })} warnings={check.warnings} />
        )}
        <PassedChecks passed={check.passed} />
      </StepPanel>

      <StepPanel step={2} active={step} printed>
        <div className="space-y-3 px-1">
          <div className="flex items-center gap-2">
            <p className="text-sm text-muted-foreground">
              {t('period_line', {
                company: data.companyInfo.companyName,
                year: data.fiscalYear.name,
                period: data.beskattningsperiod,
              })}
              {data.companyInfo.orgNumber && ` · ${t('org_number', { orgNumber: formatOrgNumberDisplay(data.companyInfo.orgNumber) })}`}
            </p>
            <HelpPopover>{t('help')}</HelpPopover>
          </div>
          {!data.blanketter.includes('INK3R') && (
            <p className="text-[13px] leading-6 text-foreground">{t('exempt_only_note')}</p>
          )}
        </div>

        {/* There while INK3S is not filed too: an amount typed in it is what makes it filed. */}
        <DeclarationSection title={sectionTitle(t('section_ink3s'), 'INK3S')}>
          <FieldTable fields={sections.ink3s} valueCell={valueCell} />
        </DeclarationSection>

        <DeclarationSection title={tSteps('whole_return')}>
          <DeclarationFold title={t('section_first_page')}>
            <p className="mb-3 text-xs leading-5 text-muted-foreground">{t('first_page_note')}</p>
            <Table>
              <TableBody>
                {FIRST_PAGE_GROUPS.flatMap((group) => {
                  const rows = (data.firstPage ?? []).filter((f) => f.group === group)
                  if (rows.length === 0) return []
                  return [
                    <TableRow key={group} className="hover:bg-transparent">
                      <TableCell colSpan={3} className="px-0 pb-1 pt-3 text-xs font-medium text-muted-foreground">
                        {t(`first_page_group_${group}`)}
                      </TableCell>
                    </TableRow>,
                    ...rows.map((field) => (
                      <TableRow key={field.ruta}>
                        <TableCell className="w-14 px-0 py-2 font-mono text-xs text-muted-foreground">{field.ruta}</TableCell>
                        <TableCell className="px-0 py-2">{field.label}</TableCell>
                        <TableCell className="px-0 py-2 text-right">
                          <ValueCell
                            field={firstPageCell(field)}
                            draftValue={draft.firstPage[field.ruta]}
                            invalid={invalidCodes.includes(field.ruta)}
                            onChange={(value) => setFirstPage(field.ruta, value)}
                          />
                        </TableCell>
                      </TableRow>
                    )),
                  ]
                })}
              </TableBody>
            </Table>
          </DeclarationFold>

          <DeclarationFold
            title={sectionTitle(t('section_income'), 'INK3R')}
            amount={formatWholeKronor(data.totals.bookkeepingResult)}
          >
            <p className="mb-3 text-xs leading-5 text-muted-foreground">{t('income_rows_note')}</p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-14 px-0">{t('col_ruta')}</TableHead>
                  <TableHead className="px-0">{t('col_post')}</TableHead>
                  <TableHead className="px-0 text-right">{t('col_bokforing')}</TableHead>
                  <TableHead className="px-0 text-right">{t('col_skattepliktig')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sections.incomeStatement.map((row) => (
                  <TableRow key={row.key}>
                    <TableCell className="px-0 py-2 font-mono text-xs text-muted-foreground">{row.ruta}</TableCell>
                    <TableCell className="px-0 py-2">
                      <span className="mr-1 font-mono text-xs text-muted-foreground">{row.sign}</span>
                      {row.label}
                      <AccountsToggle ruta={row.ruta} field={row.bokforing} />
                    </TableCell>
                    <TableCell className="px-0 py-2 text-right">{valueCell(row.bokforing)}</TableCell>
                    <TableCell className="px-0 py-2 text-right">{valueCell(row.skattepliktig)}</TableCell>
                  </TableRow>
                ))}
                {sections.results.map((field) => (
                  <TableRow key={field.code} className="font-medium">
                    <TableCell className="px-0 py-2 font-mono text-xs text-muted-foreground">{field.ruta}</TableCell>
                    <TableCell className="px-0 py-2">{field.label}</TableCell>
                    <TableCell className="px-0 py-2 text-right tabular-nums">
                      {field.column === 'bokforing' ? amountText(field.value) : ''}
                    </TableCell>
                    <TableCell className="px-0 py-2 text-right tabular-nums">
                      {field.column === 'skattepliktig' ? amountText(field.value) : ''}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </DeclarationFold>

          <DeclarationFold title={sectionTitle(t('section_assets'), 'INK3R')} amount={formatWholeKronor(data.totals.totalAssets)}>
            <FieldTable fields={sections.assets} valueCell={valueCell} total={{ label: t('total_assets'), amount: data.totals.totalAssets }} />
          </DeclarationFold>

          <DeclarationFold
            title={sectionTitle(t('section_equity'), 'INK3R')}
            amount={formatWholeKronor(data.totals.totalEquityLiabilities)}
          >
            <FieldTable
              fields={sections.equityLiabilities}
              valueCell={valueCell}
              total={{ label: t('total_equity'), amount: data.totals.totalEquityLiabilities }}
            />
          </DeclarationFold>

          <DeclarationFold title={t('section_suf')}>
            {draft.allmannyttig !== true ? (
              <p className="text-[13px] text-muted-foreground">{t('suf_not_applicable')}</p>
            ) : (
              <div className="space-y-6">
                <div>
                  <h4 className="mb-2 text-[13px] font-medium">{t('suf_purposes')}</h4>
                  <p className="text-[13px]">{purposes.join(', ')}</p>
                </div>
                <div>
                  <h4 className="mb-2 text-[13px] font-medium">{t('suf_property')}</h4>
                  <Table>
                    <TableBody>
                      {sections.sufProperty.map((field) => (
                        <TableRow key={field.code}>
                          <TableCell className="px-0 py-2">
                            {ink3IsPercent(field) ? t('suf_area_percent') : t('suf_area_sqm')}
                          </TableCell>
                          <TableCell className="w-24 px-0 py-2 text-right font-mono text-xs text-muted-foreground">{field.code}</TableCell>
                          <TableCell className="px-0 py-2 text-right">{valueCell(field)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <div>
                  <h4 className="mb-2 text-[13px] font-medium">{t('suf_amounts')}</h4>
                  <FieldTable fields={sections.sufAmounts} valueCell={valueCell} />
                </div>
              </div>
            )}
          </DeclarationFold>
        </DeclarationSection>
      </StepPanel>

      <StepPanel step={3} active={step}>
        {sending ? (
          <>
            <IncomeTaxSkatteverketStatus year={year} otherWay={<Ink3PdfButton periodId={periodId} variant="outline" blocked={dirty} />} />
            <div className="px-1 text-sm text-muted-foreground">
              <DeclarationFold title={tSteps('ink3_file_yourself')}>
                <p className="text-[13px] leading-6">
                  {t('filing_note')} {guideLink}
                </p>
              </DeclarationFold>
            </div>
          </>
        ) : (
          <DeclarationSection title={tSteps('ink3_file_title')} help={t('filing_note')}>
            <div className="space-y-4 text-sm">
              <p className="max-w-2xl">
                {tSteps('ink3_file_how')} {t('filing_note_nothing_sent')} {guideLink}
              </p>
              <div>
                <Ink3PdfButton periodId={periodId} variant="default" blocked={dirty} />
              </div>
            </div>
          </DeclarationSection>
        )}
      </StepPanel>

      {/* While something is not saved, the bar saves it: what is sent and
          downloaded is what is saved. Then the way on. */}
      {dirty ? (
        <StepBar className="print:hidden" note={tSteps('unsaved_changes')}>
          <Button variant="ghost" onClick={() => saved && setDraft(draftFromInputs(saved))} disabled={saving}>
            {t('discard')}
          </Button>
          <Button onClick={save} loading={saving} disabled={!canWrite} title={lockedTitle}>
            {t('save')}
          </Button>
        </StepBar>
      ) : (
        <IncomeTaxStepBar step={step} check={check} onNext={next} />
      )}
    </div>
  )
}

/**
 * The return as a PDF, to file from. Its own component: the download's toast
 * hook re-renders the button, not the page. `blocked` while figures are not
 * saved: the PDF is made from what is saved.
 */
function Ink3PdfButton({
  periodId,
  variant,
  blocked,
}: {
  periodId: string
  variant: 'default' | 'outline'
  blocked: boolean
}) {
  const tSteps = useTranslations('income_tax_steps')
  const { pending, download } = useExportDownload()
  return (
    <Button
      variant={variant}
      loading={pending}
      disabled={blocked}
      onClick={() => void download(`/api/reports/ink3?period_id=${encodeURIComponent(periodId)}&format=pdf`, 'INK3.pdf')}
    >
      {!pending && <ArrowDownTrayIcon className="h-4 w-4" />}
      {tSteps('ink3_pdf')}
    </Button>
  )
}

function FieldTable({
  fields,
  valueCell,
  total,
}: {
  fields: Ink3Field[]
  valueCell: (field: Ink3Field) => React.ReactNode
  total?: { label: string; amount: number }
}) {
  const t = useTranslations('ink3_underlag')
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-14 px-0">{t('col_ruta')}</TableHead>
          <TableHead className="px-0">{t('col_post')}</TableHead>
          <TableHead className="w-20 px-0 text-right">{t('col_code')}</TableHead>
          <TableHead className="px-0 text-right">{t('col_amount')}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {fields.map((field) => (
          <TableRow key={field.code}>
            <TableCell className="px-0 py-2 font-mono text-xs text-muted-foreground">{field.ruta ?? ''}</TableCell>
            <TableCell className="px-0 py-2">
              {ink3SignMark(field) && <span className="mr-1 font-mono text-xs text-muted-foreground">{ink3SignMark(field)}</span>}
              {field.label}
              <AccountsToggle ruta={field.ruta ?? field.code} field={field} />
            </TableCell>
            <TableCell className="px-0 py-2 text-right font-mono text-xs text-muted-foreground">{field.code}</TableCell>
            <TableCell className="px-0 py-2 text-right">{valueCell(field)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
      {total && (
        <tfoot>
          <tr className="border-t-total font-medium">
            <td className="py-2" colSpan={3}>
              {total.label}
            </td>
            <td className="py-2 text-right tabular-nums">{formatWholeKronor(total.amount)}</td>
          </tr>
        </tfoot>
      )}
    </Table>
  )
}

/** The accounts behind a books ruta, behind a keyboard-reachable toggle. */
function AccountsToggle({ ruta, field }: { ruta: string; field: Ink3Field | null }) {
  const t = useTranslations('ink3_underlag')
  const [open, setOpen] = useState(false)
  if (!field || field.accounts.length === 0) return null
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t('hide_accounts', { ruta }) : t('show_accounts', { ruta })}
        onClick={() => setOpen((v) => !v)}
        className="ml-1 inline-flex h-6 w-6 items-center justify-center rounded-sm align-middle text-muted-foreground hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? <ChevronDownIcon className="h-4 w-4" /> : <ChevronRightIcon className="h-4 w-4" />}
      </button>
      {open && (
        <span className="mt-1 block space-y-0.5 pl-4 text-xs text-muted-foreground">
          {field.accounts.map((account) => (
            <span key={account.accountNumber} className="flex justify-between gap-4">
              <span>
                {account.accountNumber} {account.accountName}
              </span>
              <span className="tabular-nums">{formatWholeKronor(account.amount)}</span>
            </span>
          ))}
        </span>
      )}
    </>
  )
}

/**
 * One ruta's value: a sum as plain text; an input field (INK3S, INK3SUF) as
 * an input; a books or computed figure as text with a pencil to override it,
 * and the override with a reset back to the computed figure.
 */
function ValueCell({
  field,
  draftValue,
  invalid,
  onChange,
}: {
  field: CellField
  draftValue: string | boolean | undefined
  invalid: boolean
  onChange: (value: string | boolean | undefined) => void
}) {
  const t = useTranslations('ink3_underlag')
  const label = field.ruta ?? field.code

  if (!field.overridable) {
    return <span className="tabular-nums">{amountText(field.value, field.unit)}</span>
  }

  if (field.datatyp === 'Str_X') {
    return (
      <Checkbox
        aria-label={field.label}
        checked={draftValue === true}
        onCheckedChange={(checked) => onChange(checked === true ? true : undefined)}
      />
    )
  }

  const input = (
    <Input
      value={typeof draftValue === 'string' ? draftValue : ''}
      inputMode="numeric"
      aria-label={t('edit_amount', { ruta: label })}
      aria-invalid={invalid || undefined}
      className={`ml-auto h-8 w-36 text-right tabular-nums ${invalid ? 'border-destructive' : ''}`}
      onChange={(e) => onChange(e.target.value === '' && field.source === 'input' ? undefined : e.target.value)}
    />
  )

  if (field.source === 'input') return input

  if (draftValue !== undefined) {
    return (
      <span className="inline-flex items-center justify-end gap-1">
        <Badge variant="outline">{t('overridden')}</Badge>
        {input}
        <Button variant="ghost" size="icon" aria-label={t('reset_amount', { ruta: label })} onClick={() => onChange(undefined)}>
          <ArrowUturnLeftIcon className="h-4 w-4" />
        </Button>
      </span>
    )
  }

  return (
    <span className="inline-flex items-center justify-end gap-1">
      {field.needsInput && <Badge variant="warning">{t('needs_input')}</Badge>}
      <span className="tabular-nums">{amountText(field.value, field.unit)}</span>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t('edit_amount', { ruta: label })}
        onClick={() => onChange(String(field.computed ?? 0))}
      >
        <PencilIcon className="h-4 w-4" />
      </Button>
    </span>
  )
}

