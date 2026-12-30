'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { Checkbox } from '@/components/ui/checkbox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { InfoTooltip } from '@/components/ui/info-tooltip'
import MunicipalityCombobox from './MunicipalityCombobox'
import { asksForeignSocialInsurance } from '@/lib/salary/foreign-social-insurance'
import { needsTaxTable } from '@/lib/salary/tax-table-rule'
import { deriveTaxColumn, taxColumnAgeLimit, taxColumnOptions } from '@/lib/salary/tax-column'
import { stockholmYearMonth } from '@/lib/dates/iso'

export interface EmployeeTaxValue {
  f_skatt_status: string
  is_sidoinkomst: boolean
  /** Idrottsersättning (lib/salary/sports-compensation.ts): no skatteavdrag, no avgifter, no tax table. */
  sports_compensation: boolean
  /** First and last day of an A1 certificate (lib/salary/foreign-social-insurance.ts); both null without one. */
  foreign_social_insurance_from: string | null
  foreign_social_insurance_to: string | null
  tax_table_number: number | null
  tax_column: number
  tax_municipality: string
  /**
   * Jämkning (Skatteverket beslut om ändrad beräkning av skatteavdrag). All
   * three are null when there is no beslut; a null percentage clears it.
   */
  jamkning_percentage: number | null
  jamkning_valid_from: string | null
  jamkning_valid_to: string | null
  /**
   * True once the user edited any of the three jämkning inputs this session.
   * Hosts use it (via jamkningPatch) to leave a stored beslut alone on
   * unrelated edits instead of re-sending or wiping it.
   */
  jamkning_touched: boolean
  /**
   * Förhöjt skatteavdrag the employee asked for (lib/salary/extra-tax.ts):
   * whole kronor per run or a requested total percentage, at most one set.
   */
  extra_tax_amount: number | null
  extra_tax_percentage: number | null
  /** True once the user edited the extra-tax inputs this session (extraTaxPatch). */
  extra_tax_touched: boolean
}

type ExtraTaxForm = 'none' | 'amount' | 'percentage'

interface EmployeeTaxCardProps {
  /** Live personnummer (full or masked): drives the column suggestion. */
  personnummer: string
  initial?: Partial<EmployeeTaxValue>
  /** The company's legal form may pay idrottsersättning (paysSportsCompensation). */
  offersSportsCompensation?: boolean
  /** Income year the table/column applies to. Defaults to the current year. */
  year?: number
  disabled?: boolean
  /**
   * Render the fields without the Card chrome (no border/header), for hosts
   * that lay their own section dividers around it (e.g. the compact
   * NewEmployeeDialog). The edit page keeps the default boxed rendering.
   */
  flat?: boolean
  onChange: (value: EmployeeTaxValue) => void
}

function RequiredMark() {
  return <span className="text-destructive ml-0.5">*</span>
}

/**
 * The "Skatt" card on the employee form. Instead of asking the user to look up
 * an opaque skattetabell (29-42) and kolumn (1-6), it derives both from data we
 * already have: the folkbokföringskommun fills the tax table, and the
 * personnummer fills the column. Manual overrides remain for edge cases.
 * A jämkning beslut (fixed percentage with a validity period) can be entered
 * alongside the table: the engine uses the percentage while the beslut is
 * valid and falls back to the table outside that window.
 */
export default function EmployeeTaxCard({
  personnummer,
  initial,
  offersSportsCompensation,
  year,
  disabled,
  flat,
  onChange,
}: EmployeeTaxCardProps) {
  const t = useTranslations('salary_employee')
  const incomeYear = year ?? stockholmYearMonth().year

  const [fSkatt, setFSkatt] = useState(initial?.f_skatt_status ?? 'a_skatt')
  const [sido, setSido] = useState(initial?.is_sidoinkomst ?? false)
  const [sports, setSports] = useState(initial?.sports_compensation ?? false)
  // Also where it is already set, so it can always be unticked.
  const showSports = offersSportsCompensation === true || initial?.sports_compensation === true
  const [certificate, setCertificate] = useState(initial?.foreign_social_insurance_to != null)
  const [certificateFrom, setCertificateFrom] = useState(initial?.foreign_social_insurance_from ?? '')
  const [certificateTo, setCertificateTo] = useState(initial?.foreign_social_insurance_to ?? '')
  const showCertificate = asksForeignSocialInsurance({ f_skatt_status: fSkatt, sports_compensation: sports })
  const hasCertificate = showCertificate && certificate
  const [municipality, setMunicipality] = useState(initial?.tax_municipality ?? '')
  const [tableNumber, setTableNumber] = useState<number | null>(initial?.tax_table_number ?? null)
  const [rate, setRate] = useState<number | null>(null)
  const [tableManual, setTableManual] = useState(false)
  const [column, setColumn] = useState(initial?.tax_column ?? 1)
  // Editing an existing employee: respect their saved column. New employee:
  // let the personnummer drive it until the user picks one.
  const [columnTouched, setColumnTouched] = useState(initial?.tax_column != null)
  // Jämkning is kept as raw input strings so a half-typed value ("12.") does
  // not snap; the parsed number is derived below. Not rounded: decimals like
  // 12.5 are legal (the API caps at 0..100).
  const [jamkningPct, setJamkningPct] = useState(
    initial?.jamkning_percentage != null ? String(initial.jamkning_percentage) : ''
  )
  const [jamkningFrom, setJamkningFrom] = useState(initial?.jamkning_valid_from ?? '')
  const [jamkningTo, setJamkningTo] = useState(initial?.jamkning_valid_to ?? '')
  // Set by the three jämkning handlers. Until then the seeded beslut is shown
  // as-is: a row stored through the API/MCP without an end date (allowed by
  // the schema) must not block the form's native validation on an unrelated
  // edit, and must not be re-sent either (see jamkningPatch).
  const [jamkningTouched, setJamkningTouched] = useState(false)
  // Förhöjt skatteavdrag: one form at a time, so the switch picks which
  // column the single input fills and the other is reported as null.
  const [extraTaxForm, setExtraTaxForm] = useState<ExtraTaxForm>(
    initial?.extra_tax_amount != null ? 'amount' : initial?.extra_tax_percentage != null ? 'percentage' : 'none'
  )
  const [extraTaxInput, setExtraTaxInput] = useState(
    initial?.extra_tax_amount != null
      ? String(initial.extra_tax_amount)
      : initial?.extra_tax_percentage != null
        ? String(initial.extra_tax_percentage)
        : ''
  )
  const [extraTaxTouched, setExtraTaxTouched] = useState(false)

  const requiresTable = needsTaxTable({ f_skatt_status: fSkatt, is_sidoinkomst: sido, sports_compensation: sports })

  const jamkningValue = (() => {
    const n = parseFloat(jamkningPct)
    return Number.isFinite(n) ? n : null
  })()
  // The jämkning inputs are only rendered where the tax table is, so
  // like tax_table_number they are reported as null otherwise. Hosts must not
  // treat that null as "clear the beslut": the edit page routes the value
  // through jamkningPatch, which omits the keys whenever the inputs were
  // hidden or untouched, so a stored beslut survives toggling the status.
  const hasJamkning = requiresTable && jamkningValue !== null
  // Seeded beslut missing a date: the engine will not apply it. Shown as a
  // non-blocking hint until the user edits the fields, at which point the
  // native `required` on both dates takes over.
  const jamkningIncomplete =
    !jamkningTouched && jamkningValue !== null && (!jamkningFrom || !jamkningTo)

  const extraTaxValue = (() => {
    const n = parseFloat(extraTaxInput)
    return Number.isFinite(n) ? n : null
  })()
  // Reported as null outside the A-skatt branch like jämkning; hosts route
  // the value through extraTaxPatch, which omits the keys when hidden.
  const extraTaxAmount = requiresTable && extraTaxForm === 'amount' ? extraTaxValue : null
  const extraTaxPercentage = requiresTable && extraTaxForm === 'percentage' ? extraTaxValue : null

  const derivedColumn = useMemo(
    () => deriveTaxColumn(personnummer, incomeYear),
    [personnummer, incomeYear]
  )
  const isSenior = personnummer.replace(/\D/g, '').length >= 8 && derivedColumn === null

  // The effective column is the user's explicit choice once they've made one,
  // otherwise the value suggested from the personnummer (falling back to 1).
  // Derived in render: no setState-in-effect needed.
  const effectiveColumn = columnTouched ? column : (derivedColumn ?? 1)

  // Report the current value up. onChange via ref so an unstable parent callback
  // doesn't retrigger the effect (deps are the primitive values only).
  const onChangeRef = useRef(onChange)
  useEffect(() => {
    onChangeRef.current = onChange
  })
  useEffect(() => {
    onChangeRef.current({
      f_skatt_status: fSkatt,
      is_sidoinkomst: sido,
      sports_compensation: sports,
      foreign_social_insurance_from: hasCertificate ? certificateFrom || null : null,
      foreign_social_insurance_to: hasCertificate ? certificateTo || null : null,
      tax_table_number: requiresTable ? tableNumber : null,
      tax_column: effectiveColumn,
      tax_municipality: municipality.trim(),
      jamkning_percentage: hasJamkning ? jamkningValue : null,
      jamkning_valid_from: hasJamkning ? jamkningFrom || null : null,
      jamkning_valid_to: hasJamkning ? jamkningTo || null : null,
      jamkning_touched: jamkningTouched,
      extra_tax_amount: extraTaxAmount,
      extra_tax_percentage: extraTaxPercentage,
      extra_tax_touched: extraTaxTouched,
    })
  }, [
    fSkatt,
    sido,
    sports,
    hasCertificate,
    certificateFrom,
    certificateTo,
    tableNumber,
    effectiveColumn,
    municipality,
    requiresTable,
    hasJamkning,
    jamkningValue,
    jamkningFrom,
    jamkningTo,
    jamkningTouched,
    extraTaxAmount,
    extraTaxPercentage,
    extraTaxTouched,
  ])

  const body = (
    <>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor="f_skatt_status">
              <InfoTooltip content={t('tax_form_tooltip')}>
                {t('tax_form_label')}
              </InfoTooltip>
            </Label>
            <Select value={fSkatt} onValueChange={setFSkatt} disabled={disabled}>
              <SelectTrigger id="f_skatt_status">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="a_skatt">A-skatt</SelectItem>
                <SelectItem value="f_skatt">F-skatt</SelectItem>
                <SelectItem value="fa_skatt">FA-skatt</SelectItem>
                <SelectItem value="not_verified">{t('tax_status_not_verified')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-end pb-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={sido}
                onCheckedChange={(value) => setSido(value === true)}
                disabled={disabled}
              />
              <InfoTooltip content={t('tax_sidoinkomst_tooltip')}>
                {t('tax_sidoinkomst_label')}
              </InfoTooltip>
            </label>
          </div>
        </div>

        {showSports && (
          <div className="flex items-start gap-2">
            <Checkbox
              id="sports_compensation"
              checked={sports}
              onCheckedChange={(checked) => setSports(checked === true)}
              disabled={disabled}
              className="mt-0.5"
            />
            <div className="space-y-1">
              <Label htmlFor="sports_compensation">{t('tax_sports_label')}</Label>
              <p className="text-xs text-muted-foreground">{t('tax_sports_hint')}</p>
            </div>
          </div>
        )}

        {showCertificate && (
          <div className="space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                id="foreign_social_insurance"
                checked={certificate}
                onCheckedChange={(checked) => setCertificate(checked === true)}
                disabled={disabled}
              />
              <InfoTooltip content={t('tax_a1_tooltip')}>
                {t('tax_a1_label')}
              </InfoTooltip>
            </label>
            {certificate && (
              <div className="space-y-2">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="foreign_social_insurance_from">
                      {t('tax_a1_from')}
                      <RequiredMark />
                    </Label>
                    <Input
                      id="foreign_social_insurance_from"
                      type="date"
                      value={certificateFrom}
                      onChange={(e) => setCertificateFrom(e.target.value)}
                      required
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="foreign_social_insurance_to">
                      {t('tax_a1_to')}
                      <RequiredMark />
                    </Label>
                    <Input
                      id="foreign_social_insurance_to"
                      type="date"
                      value={certificateTo}
                      min={certificateFrom || undefined}
                      onChange={(e) => setCertificateTo(e.target.value)}
                      required
                      disabled={disabled}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t('tax_a1_dates_hint')}</p>
              </div>
            )}
          </div>
        )}

        {requiresTable ? (
          <>
            <div className="space-y-2">
              <Label htmlFor="tax_municipality">
                <InfoTooltip content={t('tax_municipality_tooltip')}>
                  {t('tax_municipality_label')}
                </InfoTooltip>
                <RequiredMark />
              </Label>
              <MunicipalityCombobox
                id="tax_municipality"
                value={municipality}
                year={incomeYear}
                disabled={disabled}
                onChange={(value) => {
                  setMunicipality(value)
                  // Clearing the field must clear the derived table/rate too:
                  // otherwise we'd report an empty kommun alongside a stale
                  // table number (an inconsistent pair). Manual entry keeps its
                  // own value.
                  if (!value && !tableManual) {
                    setTableNumber(null)
                    setRate(null)
                  }
                }}
                onSelect={(kommun, table, totalRate) => {
                  setMunicipality(kommun)
                  setRate(totalRate)
                  if (!tableManual) setTableNumber(table)
                }}
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="tax_table_number">
                  <InfoTooltip content={t('tax_table_tooltip')}>
                    {t('tax_table_label')}
                  </InfoTooltip>
                  <RequiredMark />
                </Label>

                {tableManual ? (
                  <Input
                    id="tax_table_number"
                    type="number"
                    min="29"
                    max="42"
                    value={tableNumber ?? ''}
                    onChange={(e) => setTableNumber(parseInt(e.target.value) || null)}
                    disabled={disabled}
                  />
                ) : tableNumber ? (
                  <div className="flex items-baseline gap-2 rounded-lg px-3 py-2 bg-control shadow-raised">
                    <span className="font-sans text-xl tabular-nums">{tableNumber}</span>
                    {(municipality || rate != null) && (
                      <span className="text-xs text-muted-foreground">
                        {municipality}
                        {rate != null ? ` · ${rate.toLocaleString('sv-SE')} %` : ''}
                      </span>
                    )}
                  </div>
                ) : (
                  <p className="rounded-lg border border-dashed border-input px-3 py-2 text-sm text-muted-foreground">
                    {t('tax_table_pick_municipality')}
                  </p>
                )}

                {!disabled && (
                  <button
                    type="button"
                    onClick={() => setTableManual((v) => !v)}
                    className="text-xs text-primary hover:underline underline-offset-[3px]"
                  >
                    {tableManual ? t('tax_table_use_municipality') : t('tax_table_enter_manually')}
                  </button>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="tax_column">
                  <InfoTooltip content={t('tax_column_tooltip')}>
                    {t('tax_column_label')}
                  </InfoTooltip>
                </Label>
                <Select
                  value={String(effectiveColumn)}
                  onValueChange={(v) => {
                    setColumn(parseInt(v))
                    setColumnTouched(true)
                  }}
                  disabled={disabled}
                >
                  <SelectTrigger id="tax_column">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {taxColumnOptions(incomeYear).map((opt) => (
                      <SelectItem key={opt.value} value={String(opt.value)}>
                        {opt.value}. {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!columnTouched && derivedColumn != null ? (
                  <p className="text-xs text-muted-foreground">
                    {t('tax_column_suggested', { age: taxColumnAgeLimit(incomeYear) })}
                  </p>
                ) : isSenior && !columnTouched ? (
                  <p className="text-xs text-attn">
                    {t('tax_column_senior_warning', { age: taxColumnAgeLimit(incomeYear) })}
                  </p>
                ) : null}
              </div>
            </div>

            {/* Jämkning: a Skatteverket beslut overrides the table with a fixed
                percentage for a bounded period. The engine only applies it when
                BOTH dates are set, so both are required as soon as the user
                edits the beslut (native `required`: both hosts render this
                inside a <form>). A seeded beslut is never blocked on: rows
                stored before #2058 may still lack valid_to (every write path
                now requires it), and such a row must stay editable elsewhere.
                The table fields stay visible above: they apply again once the
                beslut expires. */}
            <div className="space-y-2">
              <Label htmlFor="jamkning_percentage">
                <InfoTooltip content={t('tax_jamkning_tooltip')}>
                  {t('tax_jamkning_label')}
                </InfoTooltip>
              </Label>
              <Input
                id="jamkning_percentage"
                type="number"
                min="0"
                max="100"
                step="any"
                inputMode="decimal"
                value={jamkningPct}
                onChange={(e) => {
                  setJamkningPct(e.target.value)
                  setJamkningTouched(true)
                }}
                disabled={disabled}
              />
              <p className="text-xs text-muted-foreground">{t('tax_jamkning_hint')}</p>
            </div>

            {jamkningValue !== null && (
              <div className="space-y-2">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="jamkning_valid_from">
                      {t('tax_jamkning_valid_from')}
                      <RequiredMark />
                    </Label>
                    <Input
                      id="jamkning_valid_from"
                      type="date"
                      value={jamkningFrom}
                      onChange={(e) => {
                        setJamkningFrom(e.target.value)
                        setJamkningTouched(true)
                      }}
                      required={jamkningTouched}
                      disabled={disabled}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="jamkning_valid_to">
                      {t('tax_jamkning_valid_to')}
                      <RequiredMark />
                    </Label>
                    <Input
                      id="jamkning_valid_to"
                      type="date"
                      value={jamkningTo}
                      min={jamkningFrom || undefined}
                      onChange={(e) => {
                        setJamkningTo(e.target.value)
                        setJamkningTouched(true)
                      }}
                      required={jamkningTouched}
                      disabled={disabled}
                    />
                  </div>
                </div>
                {jamkningIncomplete ? (
                  <p className="text-xs text-attn">{t('tax_jamkning_incomplete_hint')}</p>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('tax_jamkning_dates_hint')}</p>
                )}
              </div>
            )}

            {/* Förhöjt skatteavdrag (SFL 11 kap. 22 §): the employee's own
                request, on top of the table or the jämkning. Kronor per run
                or a requested total percentage, never both, so one switch
                picks the form and one input holds the value. */}
            <div className="space-y-2">
              <Label htmlFor="extra_tax_form">
                <InfoTooltip content={t('tax_extra_tooltip')}>
                  {t('tax_extra_label')}
                </InfoTooltip>
              </Label>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Select
                  value={extraTaxForm}
                  onValueChange={(v) => {
                    setExtraTaxForm(v as ExtraTaxForm)
                    if (v === 'none') setExtraTaxInput('')
                    setExtraTaxTouched(true)
                  }}
                  disabled={disabled}
                >
                  <SelectTrigger id="extra_tax_form">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">{t('tax_extra_form_none')}</SelectItem>
                    <SelectItem value="amount">{t('tax_extra_form_amount')}</SelectItem>
                    <SelectItem value="percentage">{t('tax_extra_form_percentage')}</SelectItem>
                  </SelectContent>
                </Select>
                {extraTaxForm !== 'none' && (
                  <Input
                    id="extra_tax_value"
                    aria-label={
                      extraTaxForm === 'amount' ? t('tax_extra_amount_label') : t('tax_extra_percentage_label')
                    }
                    placeholder={
                      extraTaxForm === 'amount' ? t('tax_extra_amount_label') : t('tax_extra_percentage_label')
                    }
                    type="number"
                    min={extraTaxForm === 'amount' ? '1' : '0.01'}
                    max={extraTaxForm === 'amount' ? '1000000' : '100'}
                    step={extraTaxForm === 'amount' ? '1' : '0.01'}
                    inputMode={extraTaxForm === 'amount' ? 'numeric' : 'decimal'}
                    value={extraTaxInput}
                    onChange={(e) => {
                      setExtraTaxInput(e.target.value)
                      setExtraTaxTouched(true)
                    }}
                    required={extraTaxTouched}
                    disabled={disabled}
                  />
                )}
              </div>
              {extraTaxForm !== 'none' && (
                <p className="text-xs text-muted-foreground">
                  {extraTaxForm === 'amount' ? t('tax_extra_amount_hint') : t('tax_extra_percentage_hint')}
                </p>
              )}
              <p className="text-xs text-muted-foreground">{t('tax_extra_restriction_hint')}</p>
            </div>
          </>
        ) : (
          <p className="rounded-lg border border-dashed border-input px-3 py-3 text-sm text-muted-foreground">
            {fSkatt !== 'f_skatt' && sports
              ? t('tax_no_table_sports')
              : sido
                ? t('tax_no_table_sidoinkomst')
                : t('tax_no_table_f_skatt')}
          </p>
        )}
    </>
  )

  if (flat) {
    return <div className="space-y-4">{body}</div>
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('tax_title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">{body}</CardContent>
    </Card>
  )
}
