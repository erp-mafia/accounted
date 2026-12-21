'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { SettingsFormWrapper } from '@/components/settings/SettingsFormWrapper'
import { SettingsLoadError } from '@/components/settings/SettingsLoadError'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import {
  SettingsGroup,
  SettingsInput,
  SettingsReveal,
  SettingsRow,
  SettingsRowNote,
  SettingsSectionHeader,
  SettingsSelect,
} from '@/components/settings/SettingsRows'
import { TaxTableStatus } from '@/components/salary/TaxTableStatus'
import { VacationYearSettings } from '@/components/settings/sections/VacationYearSettings'
import { ShiftPremiumRulesPanel } from '@/components/salary/premium-rules/ShiftPremiumRulesPanel'
import { PayTypesPanel } from '@/components/salary/pay-types/PayTypesPanel'
import { PayCodeMapsPanel } from '@/components/salary/pay-import/PayCodeMapsPanel'
import { VacationLiabilitySettings } from '@/components/settings/sections/VacationLiabilitySettings'
import { Switch } from '@/components/ui/switch'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useSettings } from '@/components/settings/useSettings'
import { usePaymentFileAccount } from '@/lib/hooks/use-payment-file-account'
import { payingAccountDisplay } from '@/lib/payments/paying-account-label'
import { resolveDefaultSeriesForSource, voucherSeriesLabel } from '@/lib/bookkeeping/voucher-series-resolver'
import { resolveEmployerSwitches } from '@/lib/salary/employer-switches'
import {
  DEFAULT_SALARY_CALCULATION_POLICY,
  SALARY_CALCULATION_POLICY_KEYS,
  SALARY_CALCULATION_POLICY_OPTIONS,
  type SalaryCalculationPolicy,
  type SalaryCalculationPolicyKey,
} from '@/lib/salary/calculation-policy'
import type { CompanySettings } from '@/types'
import { BANK_ACCOUNTS_HOME_HREF } from '@/lib/cash-accounts/home'

/**
 * One <select> per calculation convention. The form field name is the policy
 * key prefixed so it cannot collide with a column; the value is validated
 * against the allowed options on save and falls back to the default (the
 * historical engine) for anything unexpected, exactly like the other selects.
 */
function readPolicyFromForm(formData: FormData): SalaryCalculationPolicy {
  const policy = { ...DEFAULT_SALARY_CALCULATION_POLICY } as Record<SalaryCalculationPolicyKey, string>
  for (const key of SALARY_CALCULATION_POLICY_KEYS) {
    const raw = formData.get(`policy_${key}`)
    const options: readonly string[] = SALARY_CALCULATION_POLICY_OPTIONS[key]
    if (typeof raw === 'string' && options.includes(raw)) policy[key] = raw
  }
  return policy as SalaryCalculationPolicy
}

/**
 * The company's tjänsteställe (agi_workplace_street, agi_workplace_city):
 * sent only when it changed, as a pair (both or neither, S_186 and S_187),
 * so an unrelated save never writes the columns. Empty clears both.
 */
function companyWorkplaceUpdates(
  formData: FormData,
  stored: { street: string | null; city: string | null },
): Record<string, string | null> {
  if (!formData.has('agi_workplace_street')) return {}
  const street = ((formData.get('agi_workplace_street') as string | null) ?? '').trim() || null
  const city = ((formData.get('agi_workplace_city') as string | null) ?? '').trim() || null
  if (street === stored.street && city === stored.city) return {}
  return { agi_workplace_street: street, agi_workplace_city: city }
}


/** How many days before payday the month's draft run may be created by itself. */
const AUTO_RUN_DAY_CHOICES = [3, 5, 7, 10, 14] as const

export function SalarySettingsContent() {
  const t = useTranslations('settings_salary')
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const tSalary = useTranslations('salary')
  const tTax = useTranslations('settings_tax_form')
  const { settings, isLoading, updateSettings, refetch } = useSettings()
  // The account the salary payment files pay from: the primary bank account,
  // the one the net pay is booked on (crm#1483). Read-only here; it changes
  // with the primary under Pengar → Konton och saldo, the accounts' home.
  const { account: payingAccount } = usePaymentFileAccount(null)
  // Controlled so the LB sunset note reacts to the selection before save.
  const [format, setFormat] = useState<'bg_lb' | 'pain001' | null>(null)
  // Controlled: the Radix Switch is not a form element, so its value rides
  // along in handleSave instead of FormData.
  const [netRounding, setNetRounding] = useState<boolean | null>(null)
  // Payslip sections on the employee's copy (crm#202). Controlled Switches,
  // same null = not touched rule.
  const [showEmployerCost, setShowEmployerCost] = useState<boolean | null>(null)
  const [showBreakdown, setShowBreakdown] = useState<boolean | null>(null)
  // Regionalt stöd (PH 208): controlled Switch, same null = not touched rule.
  const [regionalSupport, setRegionalSupport] = useState<boolean | null>(null)
  // Employer flags moved here from Skatt (2026-09-24). Controlled for the
  // same reason; null = not touched, read the saved value.
  const [paysSalaries, setPaysSalaries] = useState<boolean | null>(null)
  const [employerRegistered, setEmployerRegistered] = useState<boolean | null>(null)
  const [employerSeasonal, setEmployerSeasonal] = useState<boolean | null>(null)

  if (isLoading) return <SettingsLoadingSkeleton />
  if (!settings) return <SettingsLoadError onRetry={refetch} />

  const effectiveFormat = format ?? settings.preferred_payment_format ?? 'pain001'
  const effectiveNetRounding = netRounding ?? settings.salary_net_rounding ?? false
  const effectiveShowEmployerCost = showEmployerCost ?? settings.salary_payslip_show_employer_cost ?? true
  const effectiveShowBreakdown = showBreakdown ?? settings.salary_payslip_show_breakdown ?? true
  const effectiveRegionalSupport = regionalSupport ?? settings.salary_regional_support ?? false
  // An unanswered employer_registered shows pays_salaries and is saved only
  // once the person sets it: an untouched NULL stays NULL (crm#1790).
  const employer = resolveEmployerSwitches(settings, { paysSalaries, employerRegistered, employerSeasonal })
  const effectivePays = employer.paysSalaries
  const effectiveRegistered = employer.employerRegistered
  const effectiveSeasonal = employer.employerSeasonal
  // The series salary runs start on is the Lön row of the per-type map under
  // Bokföring, its one home: shown here with the way there. Each run seeds
  // run.voucher_series from it and can change its own.
  const currentSeries = resolveDefaultSeriesForSource(settings, 'salary_payment')
  const currentSeriesName = voucherSeriesLabel(currentSeries, settings.voucher_series_labels)
  // {} on a company that never touched the conventions = every default.
  const currentPolicy: SalaryCalculationPolicy = {
    ...DEFAULT_SALARY_CALCULATION_POLICY,
    ...(settings.salary_calculation_policy ?? {}),
  }

  // The company's tjänsteställe as stored, for the save to send only a change.
  const storedWorkplace = { street: settings.agi_workplace_street ?? null, city: settings.agi_workplace_city ?? null }

  function handleSave(formData: FormData) {
    const payDayRaw = parseInt((formData.get('salary_pay_day') as string) || '25', 10)
    const payDay = Number.isFinite(payDayRaw) ? Math.min(28, Math.max(1, payDayRaw)) : 25
    const paymentFormat = (formData.get('preferred_payment_format') as string) || 'pain001'
    const deviationRaw = formData.get('salary_deviation_period') as string | null
    const autoRunRaw = parseInt((formData.get('salary_auto_run_days_before') as string) || '', 10)
    const autoRunDays = Number.isFinite(autoRunRaw) ? Math.min(20, Math.max(1, autoRunRaw)) : null
    const deviationPeriod = deviationRaw === 'previous_month' ? 'previous_month' : 'same_month'

    const updates: Record<string, unknown> = {
      salary_pay_day: payDay,
      preferred_payment_format: paymentFormat,
      salary_net_rounding: effectiveNetRounding,
      salary_payslip_show_employer_cost: effectiveShowEmployerCost,
      salary_payslip_show_breakdown: effectiveShowBreakdown,
      salary_regional_support: effectiveRegionalSupport,
      salary_deviation_period: deviationPeriod,
      salary_auto_run_days_before: autoRunDays,
      ...employer.updates,
      // All six conventions travel together: the internal settings route
      // stores the object as a whole.
      salary_calculation_policy: readPolicyFromForm(formData),
      ...companyWorkplaceUpdates(formData, storedWorkplace),
    }

    return {
      updates,
      onSuccess: (data: Record<string, unknown>) => {
        updateSettings(data as Partial<CompanySettings>)
      },
    }
  }

  return (
    <div>
      <SettingsSectionHeader title={tNav('salary')} intro={tIntro('salary')} />

      <SettingsFormWrapper onSave={handleSave}>
        {/* Whether the company pays salaries at all: drives the AGI
            obligation and whether Löner shows in the menu. Everything below
            folds away while it is off, but stays mounted so saving the
            switch never resets the payroll defaults. */}
        <SettingsGroup>
          <SettingsRow label={tTax('pays_salaries_label')} htmlFor="pays_salaries" help={tTax('pays_salaries_help')}>
            <Switch
              id="pays_salaries"
              checked={effectivePays}
              onCheckedChange={(v) => {
                const checked = v === true
                setPaysSalaries(checked)
                // Paying out salary obliges employer registration (SFL 7 kap. 1 §).
                if (checked) setEmployerRegistered(true)
              }}
            />
            <input type="hidden" name="pays_salaries" value={effectivePays ? 'true' : 'false'} />
          </SettingsRow>
          <SettingsRow
            label={tTax('employer_registered_label')}
            htmlFor="employer_registered"
            help={tTax('employer_registered_help')}
            borderless={effectiveRegistered}
          >
            <Switch
              id="employer_registered"
              checked={effectiveRegistered}
              onCheckedChange={(v) => {
                const checked = v === true
                setEmployerRegistered(checked)
                if (!checked) setEmployerSeasonal(false)
              }}
            />
          </SettingsRow>
          <SettingsReveal open={effectiveRegistered}>
            <SettingsRow
              label={tTax('employer_seasonal_label')}
              htmlFor="employer_seasonal"
              help={tTax('employer_seasonal_help')}
            >
              <Switch
                id="employer_seasonal"
                checked={effectiveSeasonal}
                onCheckedChange={(v) => setEmployerSeasonal(v === true)}
              />
            </SettingsRow>
          </SettingsReveal>
        </SettingsGroup>

        <SettingsReveal open={effectivePays} indent={false}>
        <SettingsGroup label={t('payments_heading')} help={t('info_payroll_scope')}>
          <SettingsRow
            label={t('pay_day_label')}
            htmlFor="salary_pay_day"
            help={t('pay_day_help')}
            align="baseline"
          >
            <SettingsInput
              id="salary_pay_day"
              name="salary_pay_day"
              type="number"
              inputMode="numeric"
              min={1}
              max={28}
              defaultValue={settings.salary_pay_day ?? 25}
              className="max-w-24 flex-none tabular-nums"
            />
          </SettingsRow>
          {/* The month's draft run created by itself before payday
              (lib/salary/auto-run.ts): off, or so many days ahead. */}
          <SettingsRow label={t('auto_run_label')} htmlFor="salary_auto_run_days_before" help={t('auto_run_help')}>
            <SettingsSelect
              id="salary_auto_run_days_before"
              name="salary_auto_run_days_before"
              defaultValue={settings.salary_auto_run_days_before == null ? '' : String(settings.salary_auto_run_days_before)}
            >
              <option value="">{t('auto_run_off')}</option>
              {AUTO_RUN_DAY_CHOICES.map((days) => (
                <option key={days} value={String(days)}>
                  {t('auto_run_days', { count: days })}
                </option>
              ))}
            </SettingsSelect>
          </SettingsRow>
          <SettingsRow
            label={t('format_label')}
            htmlFor="preferred_payment_format"
            help={t('format_help')}
            borderless={effectiveFormat === 'bg_lb'}
          >
            <SettingsSelect
              id="preferred_payment_format"
              name="preferred_payment_format"
              value={effectiveFormat}
              onChange={(e) => setFormat(e.target.value as 'bg_lb' | 'pain001')}
            >
              <option value="pain001">{t('format_pain001')}</option>
              <option value="bg_lb">{t('format_bg_lb')}</option>
            </SettingsSelect>
          </SettingsRow>
          {effectiveFormat === 'bg_lb' && (
            <p className="border-b-hairline px-1 pb-3 text-xs leading-relaxed text-attn">
              {t('sunset_warning')}
            </p>
          )}
          {/* Which account pays the salaries is not a payroll setting: the
              file pays from the account the net pay is booked on, the
              primary bank account (crm#1483). Shown read-only (convention
              15) with the way to change it; salary_default_bank, the bank
              whose upload instructions open first, now follows this
              account and is kept only as its fallback. */}
          <SettingsRow label={t('paying_account_label')} htmlFor="salary_paying_account" help={t('paying_account_help')}>
            <SettingsInput
              id="salary_paying_account"
              disabled
              value={payingAccount ? payingAccountDisplay(payingAccount.account) : ''}
              placeholder={payingAccount ? undefined : t('paying_account_loading')}
              // The whole line: the note and the link go under it, so a
              // narrow row never cuts the account's name.
              className="basis-full tabular-nums"
              data-ph-mask=""
              readOnly
            />
            {payingAccount?.missing && (
              <SettingsRowNote>
                {t(payingAccount.missing === 'iban' ? 'paying_account_no_iban' : 'paying_account_no_bic')}{' '}
                <Link href="/settings/invoicing" className={QUIET_LINK_CLASS}>
                  {t('paying_account_fill_in')}
                </Link>
              </SettingsRowNote>
            )}
            <Link href={BANK_ACCOUNTS_HOME_HREF} className={QUIET_LINK_CLASS}>
              {t('paying_account_change')}
            </Link>
          </SettingsRow>
          <SettingsRow
            label={t('deviation_period_label')}
            htmlFor="salary_deviation_period"
            help={t('deviation_period_help')}
          >
            <SettingsSelect
              id="salary_deviation_period"
              name="salary_deviation_period"
              defaultValue={settings.salary_deviation_period ?? 'same_month'}
            >
              <option value="same_month">{t('deviation_period_same_month')}</option>
              <option value="previous_month">{t('deviation_period_previous_month')}</option>
            </SettingsSelect>
          </SettingsRow>
          <SettingsRow label={t('net_rounding_label')} help={t('net_rounding_help')}>
            <Switch
              id="salary_net_rounding"
              aria-label={t('net_rounding_toggle')}
              checked={effectiveNetRounding}
              onCheckedChange={(next) => setNetRounding(next)}
            />
          </SettingsRow>
        </SettingsGroup>

        {/* Calculation conventions (lib/salary/calculation-policy.ts): one
            select per convention, the first option of each being the
            historical engine. Labels and help live under settings_salary as
            policy_<key>_label / _help / _<option>. */}
        <SettingsGroup label={t('policy_heading')} help={t('policy_help')}>
          {SALARY_CALCULATION_POLICY_KEYS.map((key) => (
            <SettingsRow
              key={key}
              label={t(`policy_${key}_label`)}
              htmlFor={`policy_${key}`}
              help={t(`policy_${key}_help`)}
            >
              <SettingsSelect id={`policy_${key}`} name={`policy_${key}`} defaultValue={currentPolicy[key]}>
                {SALARY_CALCULATION_POLICY_OPTIONS[key].map((option) => (
                  <option key={option} value={option}>
                    {t(`policy_${key}_${option}`)}
                  </option>
                ))}
              </SettingsSelect>
            </SettingsRow>
          ))}
        </SettingsGroup>

        {/* Regionalt stöd (lib/salary/regional-support.ts): the company
            attests a fast driftställe in a stödområde, and the employee page
            who works there; runs calculated afterwards declare FK471/FK476
            and book the avdrag. */}
        <SettingsGroup label={t('avgifter_heading')}>
          <SettingsRow label={t('regional_support_label')} help={t('regional_support_help')}>
            <Switch
              id="salary_regional_support"
              aria-label={t('regional_support_toggle')}
              checked={effectiveRegionalSupport}
              onCheckedChange={(next) => setRegionalSupport(next)}
            />
          </SettingsRow>
        </SettingsGroup>

        {/* The company's tjänsteställe for the arbetsgivardeklaration (fält
            245 and 246, lib/salary/agi/workplace.ts): the answer for an
            employee without one of their own. Stated by the company, never
            assumed. Shown once the row has the columns (migration
            20261211152913), so a save never sends what the database lacks. */}
        {'agi_workplace_street' in settings && (
          <SettingsGroup label={t('agi_workplace_heading')} help={t('agi_workplace_help')}>
            <SettingsRow label={t('agi_workplace_street_label')} htmlFor="agi_workplace_street">
              <SettingsInput
                id="agi_workplace_street"
                name="agi_workplace_street"
                defaultValue={settings.agi_workplace_street ?? ''}
                maxLength={50}
              />
            </SettingsRow>
            <SettingsRow label={t('agi_workplace_city_label')} htmlFor="agi_workplace_city">
              <SettingsInput
                id="agi_workplace_city"
                name="agi_workplace_city"
                defaultValue={settings.agi_workplace_city ?? ''}
                maxLength={50}
              />
            </SettingsRow>
          </SettingsGroup>
        )}

        {/* What the employee's copy of the payslip prints (crm#202). The
            employer's own view always prints both sections
            (lib/salary/payslips/build-payslip-data). */}
        <SettingsGroup label={t('payslip_heading')} help={t('payslip_help')}>
          <SettingsRow label={t('payslip_employer_cost_label')} help={t('payslip_employer_cost_help')}>
            <Switch
              id="salary_payslip_show_employer_cost"
              aria-label={t('payslip_employer_cost_toggle')}
              checked={effectiveShowEmployerCost}
              onCheckedChange={(next) => setShowEmployerCost(next)}
            />
          </SettingsRow>
          {/* The breakdown's steps carry the employer cost figures, so the
              employee copy prints it only while the employer cost is shown
              (payslipSectionsFor). The stored value is kept as is. */}
          <SettingsRow
            label={t('payslip_breakdown_label')}
            help={effectiveShowEmployerCost ? t('payslip_breakdown_help') : t('payslip_breakdown_requires_employer_cost')}
          >
            <Switch
              id="salary_payslip_show_breakdown"
              aria-label={t('payslip_breakdown_toggle')}
              checked={effectiveShowEmployerCost && effectiveShowBreakdown}
              disabled={!effectiveShowEmployerCost}
              onCheckedChange={(next) => setShowBreakdown(next)}
            />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label={t('accounting_heading')}>
          <SettingsRow
            label={t('voucher_series_label')}
            htmlFor="salary_voucher_series"
            help={t('voucher_series_help')}
          >
            {/* No name attribute: a read-only value, never part of the save. */}
            <SettingsInput
              id="salary_voucher_series"
              disabled
              readOnly
              value={currentSeriesName ? `${currentSeries}  ${currentSeriesName}` : currentSeries}
              className="basis-full font-mono"
            />
            <Link href="/settings/bookkeeping" className={QUIET_LINK_CLASS}>
              {t('voucher_series_change')}
            </Link>
          </SettingsRow>
        </SettingsGroup>
        </SettingsReveal>
      </SettingsFormWrapper>

      {effectivePays ? (
      <>
      {/* Tax tables: automatic, read-only status. Lives outside the form so
          the recheck action never interacts with the save flow. */}
      <SettingsGroup
        label={t('tax_tables_heading')}
        help={t.rich('info_current_year', {
          strong: (chunks) => <strong>{chunks}</strong>,
        })}
      >
        <SettingsRow label={tSalary('th_status')} help={t('tax_tables_help')}>
          <TaxTableStatus />
        </SettingsRow>
      </SettingsGroup>

      {/* Semesterår: a choice while the settings service accepts a basis
          change, locked with its reason once open vacation-ledger rows
          exist. Vacation itself is configured per employee; the rule row
          only points there. */}
      <VacationYearSettings settings={settings} onSaved={updateSettings} />
      {/* Semesterlöneskuld: how 2920/2940 are booked. Its own confirm, not
          the save bar: switching can post the catch-up verifikat. */}
      <VacationLiabilitySettings settings={settings} onSaved={updateSettings} />

      {/* OB and overtime rules: their own list and editor dialog, outside
          the form so the dirty-form save bar never reacts to them. */}
      <ShiftPremiumRulesPanel />

      {/* The company's own pay types (löneartsregister): their own list and
          dialog, outside the form like the premium rules. */}
      <PayTypesPanel />

      {/* The codes other systems' files carry, mapped to the pay types by the
          file import; shown once a file has been read in. */}
      <PayCodeMapsPanel />
      </>
      ) : null}
    </div>
  )
}
