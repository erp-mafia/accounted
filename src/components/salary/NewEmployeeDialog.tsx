'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { useCompany } from '@/contexts/CompanyContext'
import { paysSportsCompensation } from '@/lib/company/entity-type'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  holdEscapeWhileUnsaved,
  useEditedSinceOpen,
  DialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import {
  semestertillaggRateFromPercentInput,
  semestertillaggRateToPercent,
  STATUTORY_SEMESTERTILLAGG_RATE,
  vacationDaysFromInput,
  vacationPayRateBasis,
  vacationPayRateFromPercentInput,
} from '@/lib/salary/vacation-pay-rate'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import {
  validateEmployeeBankAccount,
  isValidClearing,
  normalizeBankNumber,
  lookupBankByClearing,
  BANK_ISSUE_MESSAGES_SV,
} from '@/lib/payments/bank-account'
import { employeeAccountWarning } from '@/lib/payments/swedbank'
import EmployeeTaxCard, { type EmployeeTaxValue } from '@/components/salary/EmployeeTaxCard'
import SemestertillaggRateInput from '@/components/salary/SemestertillaggRateInput'
import LineDimensionFields from '@/components/dimensions/LineDimensionFields'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

function RequiredMark() {
  return <span className="text-destructive ml-0.5">*</span>
}

// Small caps section label; sections are separated by a hairline divider
// instead of being boxed in their own cards (compact, Linear-style layout).
const SECTION_HEADER = 'text-xs font-medium text-muted-foreground'

/** Compact label + control stack shared by every field in the dialog. */
function Field({
  label,
  htmlFor,
  required,
  className,
  children,
}: {
  label: string
  htmlFor?: string
  required?: boolean
  className?: string
  children: React.ReactNode
}) {
  return (
    <div className={cn('space-y-1', className)}>
      <Label htmlFor={htmlFor}>
        {label}
        {required && <RequiredMark />}
      </Label>
      {children}
    </div>
  )
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Fired after a successful create. Hosts close the dialog and refresh their list. */
  onCreated: () => void
}

/**
 * "Ny anställd" as a modal: mirrors NewSupplierInvoiceDialog. The last
 * register entity (after customers/suppliers/articles) to move off a full
 * page. Compact layout: borderless sections split by hairline dividers
 * (no per-section cards) with a sticky Spara bar, to keep scrolling short.
 */
export default function NewEmployeeDialog({ open, onOpenChange, onCreated }: Props) {
  const tEmployee = useTranslations('salary_employee')
  const { edited, editProps } = useEditedSinceOpen()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide"
 // Override the primitive's own padding + whole-dialog scroll: this
 // dialog is a fixed header + scrolling body + solid footer (flex
 // column), so the footer never overlaps scrolling content.
 className="flex flex-col p-0 gap-0 overflow-hidden"
 // Escape closes an untouched dialog, like every other overlay, but a
 // half-typed employee must survive a stray Escape: then closing is
 // explicit, the header X or Avbryt. The fields are uncontrolled (read
 // on submit), so "changed since open" decides (useEditedSinceOpen). A
 // backdrop click never closes it. Same convention as
 // NewJournalEntryDialog.
 onEscapeKeyDown={(e) => holdEscapeWhileUnsaved(e, edited())}
 onPointerDownOutside={(e) => e.preventDefault()}
 onInteractOutside={(e) => e.preventDefault()}
>
        <DialogHeader className="border-b-hairline px-6 pb-4 pt-6">
          <DialogTitle>{tEmployee('new_title')}</DialogTitle>
        </DialogHeader>
        <div className="contents" {...editProps}>
          <NewEmployeeForm onCreated={onCreated} onCancel={() => onOpenChange(false)} />
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Why a failed save is reported twice (toast AND an inline line): the dialog
 * is a Radix modal, which aria-hides everything outside DialogContent while
 * it is open, including the root-layout Toaster. The toast is visible on
 * screen but absent from the accessibility tree, so a screen reader (and the
 * E2E driver that filed #1996) hears nothing. The inline role="alert" line
 * lives inside the dialog and persists until the next attempt, and it is the
 * one place the support reference (requestId) is shown.
 */
interface SubmitError {
  message: string
  requestId: string | null
}

function readRequestId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null
  const inner = (body as { error?: unknown }).error
  if (typeof inner !== 'object' || inner === null) return null
  const id = (inner as { requestId?: unknown }).requestId
  return typeof id === 'string' && id.trim() ? id : null
}

/**
 * POST the employee and describe the failure, if any, in one sentence.
 * Returns null on success. Never throws: every arm (non-2xx envelope, a
 * non-JSON body such as Vercel's plain-text FUNCTION_INVOCATION_FAILED or a
 * 413 HTML page, a fetch that never completed) ends in a SubmitError so the
 * caller has exactly one thing to report.
 */
async function submitEmployee(body: unknown, locale: ErrorLocale): Promise<SubmitError | null> {
  try {
    const res = await fetch('/api/salary/employees', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (res.ok) {
      // The roster pickers (expense claimant, reports) read the cached list.
      void invalidateReferenceData('ref:employees')
      return null
    }

    // A body that is not JSON leaves null: getErrorMessage then falls back to
    // the HTTP status map, still in the user's language.
    const result: unknown = await res.json().catch(() => null)
    // The route hand-builds its 409 (duplicate personnummer) and generic
    // insert-failure 500 bodies as flat strings, so only the typed envelopes
    // carry error.requestId. withRouteContext sets X-Request-Id on every
    // response, so fall back to the header: those DB-failure arms are exactly
    // the ones support needs a correlation id for.
    return {
      message: getErrorMessage(result, { context: 'salary', statusCode: res.status, locale }),
      requestId: readRequestId(result) ?? res.headers.get('X-Request-Id'),
    }
  } catch (err) {
    return {
      message: getErrorMessage(err, { context: 'salary', locale }),
      requestId: null,
    }
  }
}

// Inner component so form state resets whenever the dialog reopens (Radix
// unmounts DialogContent children on close).
function NewEmployeeForm({ onCreated, onCancel }: { onCreated: () => void; onCancel: () => void }) {
  const t = useTranslations('employees')
  const tEmployee = useTranslations('salary_employee')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<SubmitError | null>(null)
  const [employmentType, setEmploymentType] = useState('employee')
  // Wage series (70xx arbetare, 72xx tjänsteman); only asked of employees.
  const [personnelCategory, setPersonnelCategory] = useState('tjansteman')
  const [salaryType, setSalaryType] = useState('monthly')
  const [personnummer, setPersonnummer] = useState('')
  const [vacationRule, setVacationRule] = useState('procentregeln')
  const payRateBasis = vacationPayRateBasis(vacationRule)
  // Controlled so the below-0,43 % warning follows the typed value. crm#1529
  const [semestertillaggInput, setSemestertillaggInput] = useState(
    String(semestertillaggRateToPercent(STATUTORY_SEMESTERTILLAGG_RATE)),
  )
  const [clearing, setClearing] = useState('')
  const [account, setAccount] = useState('')
  // Suppress the (soft) check-digit warning while the user is still typing in
  // the bank fields; only surface it once they move focus away.
  const [bankFocused, setBankFocused] = useState(false)
  // Default dimensions bag ({sie_dim_no: object_code}) proposed on the
  // employee's salary-cost lines at booking. The fields render only when
  // company_settings.dimensions_enabled: same UI gate as the voucher form.
  const { settings: companySettings } = useCompanySettings()
  const { company } = useCompany()
  const dimensionsEnabled = companySettings?.dimensions_enabled === true
  // Regionalt stöd: asked only while the company claims the avdrag.
  const asksRegionalSupport = companySettings?.salary_regional_support === true
  const [regionalSupport, setRegionalSupport] = useState(false)
  const [dimensions, setDimensions] = useState<Record<string, string>>({})
  const [tax, setTax] = useState<EmployeeTaxValue>({
    f_skatt_status: 'a_skatt',
    is_sidoinkomst: false,
    sports_compensation: false,
    foreign_social_insurance_from: null,
    foreign_social_insurance_to: null,
    tax_table_number: null,
    tax_column: 1,
    tax_municipality: '',
    jamkning_percentage: null,
    jamkning_valid_from: null,
    jamkning_valid_to: null,
    jamkning_touched: false,
    extra_tax_amount: null,
    extra_tax_percentage: null,
    extra_tax_touched: false,
  })

  function setDimension(dimNo: string, code: string | null) {
    setDimensions((prev) => {
      const next = { ...prev }
      const value = code?.trim()
      if (value) next[dimNo] = value
      else delete next[dimNo]
      return next
    })
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()

    // Block on structurally invalid bank details before hitting the server.
    const bankIssues = validateEmployeeBankAccount(clearing, account)
    if (bankIssues.length > 0) {
      // Said in the footer beside Skapa, like a refusal from the server.
      setSubmitError({ message: `${tEmployee('new_bank_check')}: ${bankIssues.map((i) => i.message).join('. ')}`, requestId: null })
      return
    }

    setSaving(true)
    setSubmitError(null)

    const form = new FormData(e.currentTarget)
    const body = {
      first_name: form.get('first_name') as string,
      last_name: form.get('last_name') as string,
      // Optional: an empty field is left out, never sent as ''.
      employee_number: (form.get('employee_number') as string | null)?.trim() || undefined,
      personnummer: personnummer.replace(/\D/g, ''),
      employment_type: employmentType,
      // Owners and board members book on their own accounts: the category is
      // left at its default for them.
      personnel_category: employmentType === 'employee' ? personnelCategory : undefined,
      employment_start: form.get('employment_start') as string,
      employment_end: form.get('employment_end') as string || undefined,
      employment_degree: parseFloat(form.get('employment_degree') as string) || 100,
      hours_per_week: parseFloat(form.get('hours_per_week') as string) || 40,
      workdays_per_week: parseFloat(form.get('workdays_per_week') as string) || 5,
      salary_type: salaryType,
      monthly_salary: salaryType === 'monthly' ? (parseFloat(form.get('monthly_salary') as string) || undefined) : undefined,
      hourly_rate: salaryType === 'hourly' ? (parseFloat(form.get('hourly_rate') as string) || undefined) : undefined,
      f_skatt_status: tax.f_skatt_status,
      is_sidoinkomst: tax.is_sidoinkomst,
      sports_compensation: tax.sports_compensation ? true : undefined,
      foreign_social_insurance_from: tax.foreign_social_insurance_from ?? undefined,
      foreign_social_insurance_to: tax.foreign_social_insurance_to ?? undefined,
      tax_table_number: tax.tax_table_number ?? undefined,
      tax_column: tax.tax_column,
      tax_municipality: tax.tax_municipality || undefined,
      jamkning_percentage: tax.jamkning_percentage ?? undefined,
      jamkning_valid_from: tax.jamkning_valid_from ?? undefined,
      jamkning_valid_to: tax.jamkning_valid_to ?? undefined,
      extra_tax_amount: tax.extra_tax_amount ?? undefined,
      extra_tax_percentage: tax.extra_tax_percentage ?? undefined,
      email: form.get('email') as string || undefined,
      phone: form.get('phone') as string || undefined,
      address_line1: form.get('address_line1') as string || undefined,
      postal_code: form.get('postal_code') as string || undefined,
      city: form.get('city') as string || undefined,
      clearing_number: normalizeBankNumber(clearing) || undefined,
      bank_account_number: normalizeBankNumber(account) || undefined,
      vacation_rule: vacationRule,
      // 0 is a real value (vacation_rule none, e.g. a company owner outside
      // semesterlagen); only an empty field falls back to the default 25.
      vacation_days_per_year: vacationDaysFromInput(form.get('vacation_days_per_year')) ?? 25,
      // Empty (or hidden under the rule none) = statutory rate.
      vacation_pay_rate: vacationPayRateFromPercentInput(form.get('vacation_pay_rate')),
      // Sammalöneregeln only (the one rule that reads it); otherwise left out
      // and the API default (0,43 %) applies. crm#1529
      semestertillagg_rate: vacationRule === 'sammaloneregeln'
        ? semestertillaggRateFromPercentInput(form.get('semestertillagg_rate'))
        : undefined,
      // Always sent: {} means no default dimensions.
      default_dimensions: dimensions,
      regional_support: asksRegionalSupport && regionalSupport ? true : undefined,
    }

    // `saving` is released in finally no matter how the request ends: a
    // thrown fetch (offline, connection reset) used to escape this handler
    // before setSaving(false) ran, leaving the dialog silent with Spara stuck
    // on "Sparar..." forever. #1996
    let failure: SubmitError | null
    try {
      failure = await submitEmployee(body, locale)
    } finally {
      setSaving(false)
    }

    if (!failure) {
      toast({ title: tEmployee('new_created') })
      onCreated()
      return
    }

    // Said in the footer beside Skapa (the modal's aria-hiding cannot swallow it), never in a toast.
    setSubmitError({ ...failure, message: `${tEmployee('new_create_failed')}: ${failure.message}` })
  }

  const bankName = lookupBankByClearing(clearing)
  // One verdict for the pair, from the definition the payment files use: an
  // account is judged together with its clearing, never on its own.
  const bankIssues = validateEmployeeBankAccount(clearing, account)
  const accountFormatIssue = bankIssues.some((i) => i.code === 'account_format')
  const bankWarning = bankFocused || bankIssues.length > 0 ? null : employeeAccountWarning(clearing, account)

  return (
    <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="divide-y-hairline">
        {/* Personuppgifter */}
        <section className="space-y-3 py-4 first:pt-0">
          <h3 className={SECTION_HEADER}>{tEmployee('form_personal_info')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={tEmployee('form_first_name')} htmlFor="first_name" required>
              <Input id="first_name" name="first_name" required />
            </Field>
            <Field label={tEmployee('form_last_name')} htmlFor="last_name" required>
              <Input id="last_name" name="last_name" required />
            </Field>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={t('th_personnummer')} htmlFor="personnummer" required>
              <Input
                id="personnummer"
                name="personnummer"
                placeholder={tEmployee('new_personnummer_placeholder')}
                required
                maxLength={13}
                value={personnummer}
                onChange={(e) => setPersonnummer(e.target.value)}
              />
            </Field>
            <Field label={tEmployee('form_email')} htmlFor="email">
              <Input id="email" name="email" type="email" placeholder={tEmployee('new_email_placeholder')} />
            </Field>
          </div>
          <Field label={tEmployee('form_phone')} htmlFor="phone" className="max-w-xs">
            <Input id="phone" name="phone" />
          </Field>
          <Field label={tEmployee('form_employee_number')} htmlFor="employee_number" className="max-w-xs">
            <Input id="employee_number" name="employee_number" maxLength={30} />
            <p className="text-xs text-muted-foreground">{tEmployee('form_employee_number_hint')}</p>
          </Field>
        </section>

        {/* Adress */}
        <section className="space-y-3 py-4">
          <h3 className={SECTION_HEADER}>{tEmployee('form_address')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_160px_minmax(0,1fr)] gap-3">
            <Field label={tEmployee('form_street_address')} htmlFor="address_line1">
              <Input id="address_line1" name="address_line1" />
            </Field>
            <Field label={tEmployee('form_postal_code')} htmlFor="postal_code">
              <Input id="postal_code" name="postal_code" />
            </Field>
            <Field label={tEmployee('form_city')} htmlFor="city">
              <Input id="city" name="city" />
            </Field>
          </div>
        </section>

        {/* Anställning & lön */}
        <section className="space-y-3 py-4">
          <h3 className={SECTION_HEADER}>{tEmployee('form_employment_salary')}</h3>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <Field label={tEmployee('form_employment_type')} htmlFor="employment_type">
              <Select value={employmentType} onValueChange={setEmploymentType}>
                <SelectTrigger id="employment_type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="employee">{tEmployee('form_employment_type_employee')}</SelectItem>
                  <SelectItem value="company_owner">{tEmployee('form_employment_type_company_owner')}</SelectItem>
                  <SelectItem value="board_member">{tEmployee('form_employment_type_board_member')}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {employmentType === 'employee' && (
              <Field label={tEmployee('form_personnel_category')} htmlFor="personnel_category">
                <Select value={personnelCategory} onValueChange={setPersonnelCategory}>
                  <SelectTrigger id="personnel_category">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="tjansteman">{tEmployee('form_personnel_category_tjansteman')}</SelectItem>
                    <SelectItem value="arbetare">{tEmployee('form_personnel_category_arbetare')}</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">{tEmployee('form_personnel_category_hint')}</p>
              </Field>
            )}
            <Field label={tEmployee('form_employment_start')} htmlFor="employment_start" required>
              <Input id="employment_start" name="employment_start" type="date" required />
            </Field>
            <Field label={tEmployee('form_employment_end')} htmlFor="employment_end">
              <Input id="employment_end" name="employment_end" type="date" />
            </Field>
            <Field label={tEmployee('form_employment_degree')} htmlFor="employment_degree">
              <Input id="employment_degree" name="employment_degree" type="number" defaultValue="100" min="1" max="100" />
              <p className="text-xs text-muted-foreground">{tEmployee('form_employment_degree_hint')}</p>
            </Field>
            <Field label={tEmployee('form_hours_per_week')} htmlFor="hours_per_week">
              <Input id="hours_per_week" name="hours_per_week" type="number" defaultValue="40" min="1" max="80" step="0.5" />
            </Field>
            <Field label={tEmployee('form_workdays_per_week')} htmlFor="workdays_per_week">
              <Input id="workdays_per_week" name="workdays_per_week" type="number" defaultValue="5" min="1" max="7" step="0.01" />
            </Field>
            <Field label={tEmployee('form_salary_type')} htmlFor="salary_type" required>
              <Select value={salaryType} onValueChange={setSalaryType}>
                <SelectTrigger id="salary_type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="monthly">{tEmployee('form_salary_type_monthly')}</SelectItem>
                  <SelectItem value="hourly">{tEmployee('form_salary_type_hourly')}</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {salaryType === 'monthly' ? (
              <Field label={tEmployee('form_monthly_salary')} htmlFor="monthly_salary" required>
                <Input
                  id="monthly_salary"
                  name="monthly_salary"
                  type="number"
                  step="0.01"
                  min="1"
                  required
                  aria-describedby="no_pay_hint"
                  // 0 is an owner who takes no salary: say the way on, not the
                  // browser's "must be at least 1".
                  onChange={(e) =>
                    e.target.setCustomValidity(
                      e.target.value !== '' && Number(e.target.value) === 0 ? tEmployee('form_monthly_salary_zero') : '',
                    )
                  }
                />
              </Field>
            ) : (
              <Field label={tEmployee('form_hourly_rate')} htmlFor="hourly_rate" required>
                <Input id="hourly_rate" name="hourly_rate" type="number" step="0.01" min="0.01" required />
              </Field>
            )}
          </div>
          {/* An individuppgift is only for someone who got pay, a benefit or
              travel compensation (SFL 26 kap. 19 a-19 c §§). */}
          <p id="no_pay_hint" className="text-xs text-muted-foreground">
            {tEmployee.rich('form_no_pay_hint', {
              link: (chunks) => (
                <Link href="/salary" className={QUIET_LINK_CLASS}>
                  {chunks}
                </Link>
              ),
            })}
          </p>
          {asksRegionalSupport && (
            <div className="flex items-start gap-2">
              <Checkbox
                id="regional_support"
                checked={regionalSupport}
                onCheckedChange={(checked) => setRegionalSupport(checked === true)}
                className="mt-0.5"
              />
              <div className="space-y-1">
                <Label htmlFor="regional_support">{tEmployee('form_regional_support')}</Label>
                <p className="text-xs text-muted-foreground">{tEmployee('form_regional_support_hint')}</p>
              </div>
            </div>
          )}
        </section>

        {/* Skatt */}
        <section className="space-y-3 py-4">
          <h3 className={SECTION_HEADER}>{tEmployee('new_section_tax')}</h3>
          <EmployeeTaxCard
            personnummer={personnummer}
            offersSportsCompensation={paysSportsCompensation(company?.entity_type)}
            onChange={setTax}
            flat
          />
        </section>

        {/* Semester */}
        <section className="space-y-3 py-4">
          <h3 className={SECTION_HEADER}>{tEmployee('new_section_vacation')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={tEmployee('form_vacation_rule')} htmlFor="vacation_rule">
              <Select value={vacationRule} onValueChange={setVacationRule}>
                <SelectTrigger id="vacation_rule">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="procentregeln">{tEmployee('form_vacation_rule_procentregeln')}</SelectItem>
                  <SelectItem value="sammaloneregeln">{tEmployee('form_vacation_rule_sammaloneregeln')}</SelectItem>
                  <SelectItem value="semesterersattning">{tEmployee('form_vacation_rule_semesterersattning')}</SelectItem>
                  <SelectItem value="none">{tEmployee('form_vacation_rule_none')}</SelectItem>
                </SelectContent>
              </Select>
              {vacationRule === 'none' && (
                <p className="text-xs text-muted-foreground">
                  {tEmployee('new_vacation_none_hint')}
                </p>
              )}
              {vacationRule === 'semesterersattning' && (
                <p className="text-xs text-muted-foreground">
                  {tEmployee('form_vacation_semesterersattning_hint')}
                </p>
              )}
            </Field>
            <Field label={tEmployee('form_vacation_days')} htmlFor="vacation_days_per_year">
              <Input
                id="vacation_days_per_year"
                name="vacation_days_per_year"
                type="number"
                min={vacationRule === 'none' ? 0 : 25}
                max="40"
                defaultValue="25"
              />
              <p className="text-xs text-muted-foreground">
                {vacationRule === 'none'
                  ? tEmployee('form_vacation_days_hint_none')
                  : tEmployee('form_vacation_days_hint')}
              </p>
            </Field>
            {payRateBasis && (
              <Field
                key={payRateBasis}
                label={payRateBasis === 'variable_pay' ? tEmployee('form_vacation_pay_rate_variable') : tEmployee('form_vacation_pay_rate')}
                htmlFor="vacation_pay_rate"
              >
                <Input id="vacation_pay_rate" name="vacation_pay_rate" type="number" step="0.01" min="12" max="30" placeholder="12" />
                <p className="text-xs text-muted-foreground">
                  {payRateBasis === 'variable_pay' ? tEmployee('form_vacation_pay_rate_variable_hint') : tEmployee('form_vacation_pay_rate_hint')}
                </p>
              </Field>
            )}
            {vacationRule === 'sammaloneregeln' && (
              <Field label={tEmployee('form_semestertillagg_rate')} htmlFor="semestertillagg_rate">
                <SemestertillaggRateInput value={semestertillaggInput} onChange={setSemestertillaggInput} />
              </Field>
            )}
          </div>
        </section>

        {/* Kostnadsställe / Projekt (standard) */}
        {dimensionsEnabled && (
          <section className="space-y-3 py-4">
            <h3 className={SECTION_HEADER}>{tEmployee('new_section_dimensions')}</h3>
            <LineDimensionFields dimensions={dimensions} onChange={setDimension} />
            <p className="text-xs text-muted-foreground">
              {tEmployee('form_dimensions_hint')}
            </p>
          </section>
        )}

        {/* Bankkonto */}
        <section className="space-y-3 py-4">
          <h3 className={SECTION_HEADER}>{tEmployee('form_bank_account')}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label={tEmployee('form_clearing_number')} htmlFor="clearing_number">
              <Input
                id="clearing_number"
                name="clearing_number"
                inputMode="numeric"
                value={clearing}
                onChange={(e) => setClearing(e.target.value)}
                onFocus={() => setBankFocused(true)}
                onBlur={() => setBankFocused(false)}
                aria-invalid={clearing !== '' && !isValidClearing(normalizeBankNumber(clearing))}
              />
              {clearing !== '' && !isValidClearing(normalizeBankNumber(clearing)) ? (
                <p className="text-xs text-destructive">{BANK_ISSUE_MESSAGES_SV.clearing_format}</p>
              ) : bankName ? (
                <p className="text-xs text-muted-foreground">{bankName}</p>
              ) : (
                <p className="text-xs text-muted-foreground">{tEmployee('form_bank_hint')}</p>
              )}
            </Field>
            <Field label={tEmployee('form_account_number')} htmlFor="bank_account_number">
              <Input
                id="bank_account_number"
                name="bank_account_number"
                inputMode="numeric"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                onFocus={() => setBankFocused(true)}
                onBlur={() => setBankFocused(false)}
                aria-invalid={accountFormatIssue}
              />
              {accountFormatIssue && (
                <p className="text-xs text-destructive">{BANK_ISSUE_MESSAGES_SV.account_format}</p>
              )}
            </Field>
          </div>
          {bankWarning && (
            <p className="text-xs text-attn">{tEmployee(`bank_warn_${bankWarning}`)}</p>
          )}
        </section>
        </div>
      </div>

      {/* Solid footer outside the scroll area: always visible, never overlaps
          content (the body above scrolls independently). */}
      <div className="flex items-center gap-3 border-t-hairline bg-background px-6 py-4">
        {submitError && (
          <DialogFailure className="flex-1">
            {submitError.message}
            {submitError.requestId && (
              <>
                {' '}
                <span className="tabular-nums text-muted-foreground">
                  {t('save_error_request_id', { id: submitError.requestId })}
                </span>
              </>
            )}
          </DialogFailure>
        )}
        <Button type="button" variant="ghost" className="ml-auto" onClick={onCancel}>
          {tEmployee('form_cancel')}
        </Button>
        {/* The primary names the thing it creates (V7 creation forms). */}
        <Button type="submit" loading={saving}>
          {tEmployee('new_submit')}
        </Button>
      </div>
    </form>
  )
}
