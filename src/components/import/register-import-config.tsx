'use client'

import { useMemo, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ExclamationTriangleIcon } from '@/components/icons'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn, formatAmount } from '@/lib/utils'
import { parseAmountInput } from '@/lib/money'
import { makeNotice, type ImportNotice } from '@/lib/import/notices'
import type { RegisterImportEntity } from '@/lib/import/register-import-link'
import type { RegisterColumnSpec } from '@/components/import/RegisterColumnMappingStep'
import {
  useArticleReviewFields,
  useCustomerReviewFields,
  useEmployeeReviewFields,
  useSupplierReviewFields,
  type ReviewField,
} from '@/components/import/register-review-fields'
import type { AnnotatedCustomerRow } from '@/lib/import/customers/types'
import { withPickedCustomerType } from '@/lib/import/customers/customer-type'
import type { AnnotatedSupplierRow } from '@/lib/import/suppliers/types'
import type { AnnotatedArticleRow, DetectedArticleColumns } from '@/lib/import/articles/types'
import type { AnnotatedEmployeeRow } from '@/lib/import/employees/types'
import { withPickedKommun } from '@/lib/import/employees/picked-kommun'
import { stockholmYearMonth } from '@/lib/dates/iso'
import type { CustomerType, SupplierType } from '@/types'
import MunicipalityCombobox from '@/components/salary/MunicipalityCombobox'
import { parseArticleFileInBrowser, type ArticleBrowserParseOutcome } from '@/lib/import/articles/browser-parse'

/**
 * What differs between the register imports (Kunder, Leverantörer,
 * Artiklar, Anställda). The wizard (RegisterImportFlow) and its review step
 * (RegisterEditStep) are one component each; everything a register needs of
 * its own is a value here.
 */

/** What the review step reads off every register's rows. */
export interface ReviewRow {
  name: string
  /** The row's line in the file (the header is line 1). */
  row_index?: number
  is_valid: boolean
  validation_errors: string[]
  duplicate_match: { existing_name: string; matched_by: string } | null
  possible_duplicate?: { existing_name: string } | null
  confirmed_duplicate_of?: string | null
}

/** One column of the review table besides status and the row actions. */
export interface EditColumn<R> {
  key: string
  header: string
  /** The header cell's width and alignment. */
  headClassName?: string
  /** The body cell's class, besides the shared padding. */
  cellClassName?: string
  cell(row: R, update: (updates: Partial<R>) => void): ReactNode
}

export interface RegisterImportConfig<R extends ReviewRow = ReviewRow> {
  entity: RegisterImportEntity
  /** The mapping step's fields, in display order. */
  columnSpecs: RegisterColumnSpec<string>[]
  /** Fields the parse route adds for review only, beyond REVIEW_ONLY_FIELDS. */
  executeReviewOnly: readonly string[]
  reviewFields: Readonly<Record<string, ReviewField<R>>>
  columns: EditColumn<R>[]
  /** Registers that ask about same-name rows: the party and the existing record's id. */
  possibleDuplicate: { party: 'customer' | 'supplier'; existingId(row: R): string | null } | null
  /** Notices the review step derives from the rows, and the parser notices those replace. */
  rowNotices?(rows: R[], parserNotices: ImportNotice[]): ImportNotice[]
  /**
   * Registers whose file is read in the browser instead of posted to the
   * parse route (articles: a supplier price list outgrows what the host
   * carries, crm#1383). Answers the parse route's shape.
   */
  parseInBrowser?(file: File, overrides: Record<string, number | null> | undefined): Promise<ArticleBrowserParseOutcome>
}

/** Reads import.register_column: the labels of the file columns to map. */
type ColumnLabels = (key: string) => string

const customerColumnSpecs = (tColumn: ColumnLabels, customerNumberLabel: string): RegisterColumnSpec<string>[] => [
  { key: 'name_col', label: tColumn('name'), required: true },
  { key: 'customer_number_col', label: customerNumberLabel, required: false },
  { key: 'org_number_col', label: tColumn('org_number'), required: false },
  { key: 'customer_type_col', label: tColumn('customer_type'), required: false },
  { key: 'email_col', label: tColumn('email'), required: false },
  { key: 'phone_col', label: tColumn('phone'), required: false },
  { key: 'address_line1_col', label: tColumn('address_line1'), required: false },
  { key: 'address_line2_col', label: tColumn('address_line2'), required: false },
  { key: 'postal_code_col', label: tColumn('postal_code'), required: false },
  { key: 'city_col', label: tColumn('city'), required: false },
  { key: 'country_col', label: tColumn('country'), required: false },
  { key: 'vat_number_col', label: tColumn('vat_number'), required: false },
  { key: 'payment_terms_col', label: tColumn('payment_terms'), required: false },
  { key: 'notes_col', label: tColumn('notes'), required: false },
]

const supplierColumnSpecs = (tColumn: ColumnLabels): RegisterColumnSpec<string>[] => [
  { key: 'name_col', label: tColumn('name'), required: true },
  { key: 'org_number_col', label: tColumn('org_number'), required: false },
  { key: 'supplier_type_col', label: tColumn('supplier_type'), required: false },
  { key: 'email_col', label: tColumn('email'), required: false },
  { key: 'phone_col', label: tColumn('phone'), required: false },
  { key: 'address_line1_col', label: tColumn('address_line1'), required: false },
  { key: 'address_line2_col', label: tColumn('address_line2'), required: false },
  { key: 'postal_code_col', label: tColumn('postal_code'), required: false },
  { key: 'city_col', label: tColumn('city'), required: false },
  { key: 'country_col', label: tColumn('country'), required: false },
  { key: 'vat_number_col', label: tColumn('vat_number'), required: false },
  { key: 'bankgiro_col', label: 'Bankgiro', required: false },
  { key: 'plusgiro_col', label: 'Plusgiro', required: false },
  { key: 'clearing_number_col', label: tColumn('clearing_number'), required: false },
  { key: 'bank_account_col', label: tColumn('bank_account'), required: false },
  { key: 'iban_col', label: 'IBAN', required: false },
  { key: 'bic_col', label: 'BIC/SWIFT', required: false },
  { key: 'payment_terms_col', label: tColumn('payment_terms'), required: false },
  { key: 'default_currency_col', label: tColumn('currency'), required: false },
  { key: 'notes_col', label: tColumn('notes'), required: false },
]

const articleColumnSpecs = (tColumn: ColumnLabels): RegisterColumnSpec<string>[] => [
  { key: 'name_col', label: tColumn('article_name'), required: true },
  { key: 'article_number_col', label: tColumn('article_number'), required: false },
  { key: 'type_col', label: tColumn('article_type'), required: false },
  { key: 'unit_col', label: tColumn('unit'), required: false },
  { key: 'price_col', label: tColumn('price'), required: false },
  { key: 'currency_col', label: tColumn('currency'), required: false },
  { key: 'vat_rate_col', label: tColumn('vat_rate'), required: false },
  { key: 'revenue_account_col', label: tColumn('revenue_account'), required: false },
  { key: 'cost_price_col', label: tColumn('cost_price'), required: false },
  { key: 'ean_col', label: 'EAN', required: false },
  { key: 'housework_type_col', label: tColumn('housework_type'), required: false },
  { key: 'name_en_col', label: tColumn('name_en'), required: false },
  { key: 'notes_col', label: tColumn('notes'), required: false },
]

/** Reads import.register_employees: the field names of the employee register. */
type EmployeeLabels = (key: string) => string

// Only the personnummer must be chosen: a name comes from the two halves or
// one combined column, which the parse checks row by row.
const employeeColumnSpecs = (tEmployees: EmployeeLabels): RegisterColumnSpec<string>[] => [
  { key: 'first_name_col', label: tEmployees('field_first_name'), required: false },
  { key: 'last_name_col', label: tEmployees('field_last_name'), required: false },
  { key: 'full_name_col', label: tEmployees('field_full_name'), required: false },
  { key: 'personnummer_col', label: tEmployees('field_personnummer'), required: true },
  { key: 'employee_number_col', label: tEmployees('field_employee_number'), required: false },
  { key: 'employment_start_col', label: tEmployees('field_employment_start'), required: false },
  { key: 'employment_end_col', label: tEmployees('field_employment_end'), required: false },
  { key: 'employment_degree_col', label: tEmployees('field_employment_degree'), required: false },
  { key: 'personnel_category_col', label: tEmployees('field_personnel_category'), required: false },
  { key: 'salary_type_col', label: tEmployees('field_salary_type'), required: false },
  { key: 'monthly_salary_col', label: tEmployees('field_monthly_salary'), required: false },
  { key: 'hourly_rate_col', label: tEmployees('field_hourly_rate'), required: false },
  { key: 'tax_table_col', label: tEmployees('field_tax_table'), required: false },
  { key: 'tax_column_col', label: tEmployees('field_tax_column'), required: false },
  { key: 'municipality_col', label: tEmployees('field_municipality'), required: false },
  { key: 'clearing_number_col', label: tEmployees('field_clearing_number'), required: false },
  { key: 'bank_account_col', label: tEmployees('field_bank_account'), required: false },
  { key: 'email_col', label: tEmployees('field_email'), required: false },
  { key: 'phone_col', label: tEmployees('field_phone'), required: false },
  { key: 'address_line1_col', label: tEmployees('field_address'), required: false },
  { key: 'postal_code_col', label: tEmployees('field_postal_code'), required: false },
  { key: 'city_col', label: tEmployees('field_city'), required: false },
  { key: 'vacation_days_col', label: tEmployees('field_vacation_days'), required: false },
  { key: 'hours_per_week_col', label: tEmployees('field_hours_per_week'), required: false },
  { key: 'ytd_gross_col', label: tEmployees('field_ytd_gross'), required: false },
  { key: 'ytd_tax_col', label: tEmployees('field_ytd_tax'), required: false },
  { key: 'ytd_net_col', label: tEmployees('field_ytd_net'), required: false },
  { key: 'vacation_paid_days_remaining_col', label: tEmployees('field_vacation_remaining'), required: false },
  { key: 'cutover_date_col', label: tEmployees('field_cutover_date'), required: false },
]

const VAT_RATES = [25, 12, 6, 0] as const

const MUTED_CELL = 'text-muted-foreground tabular-nums'

function nameColumn<R extends ReviewRow>(header: string): EditColumn<R> {
  return {
    key: 'name',
    header,
    cell: (row, update) => (
      <Input
        value={row.name}
        onChange={(e) => update({ name: e.target.value } as Partial<R>)}
        className="h-8"
      />
    ),
  }
}

/**
 * The register's type as an inline select, labelled from its own namespace.
 * `onPick` is what a pick changes on the row; the type alone when left out.
 */
function typeColumn<R extends ReviewRow>(
  header: string,
  headClassName: string,
  field: keyof R & string,
  options: readonly { value: string; label: string }[],
  onPick: (row: R, value: string) => Partial<R> = (_row, value) => ({ [field]: value }) as Partial<R>,
): EditColumn<R> {
  return {
    key: field,
    header,
    headClassName,
    cell: (row, update) => (
      <Select
        value={String(row[field])}
        onValueChange={(v) => update(onPick(row, v))}
      >
        <SelectTrigger className="h-8">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    ),
  }
}

/** The register's import config, for the register the wizard has open. */
export function useRegisterImportConfig(entity: RegisterImportEntity): RegisterImportConfig {
  const t = useTranslations('import.register_edit')
  const tColumn = useTranslations('import.register_column')
  const tCustomers = useTranslations('customers')
  const tSuppliers = useTranslations('suppliers')
  const tArticles = useTranslations('articles')
  const tCustomerForm = useTranslations('form_customer')
  const tEmployees = useTranslations('import.register_employees')
  // The income year whose kommun list the review step's kommun picker reads.
  const kommunYear = stockholmYearMonth().year
  const customerFields = useCustomerReviewFields()
  const employeeFields = useEmployeeReviewFields()
  const supplierFields = useSupplierReviewFields()
  const articleFields = useArticleReviewFields()

  return useMemo((): RegisterImportConfig => {
    if (entity === 'customers') {
      const config: RegisterImportConfig<AnnotatedCustomerRow> = {
        entity,
        columnSpecs: customerColumnSpecs(tColumn, tCustomerForm('customer_number_label')),
        executeReviewOnly: ['type_errors'],
        reviewFields: customerFields,
        possibleDuplicate: {
          party: 'customer',
          existingId: (row) => row.possible_duplicate?.customer_id ?? null,
        },
        columns: [
          {
            key: 'customer_number',
            header: tCustomers('col_customer_number'),
            headClassName: 'w-24',
            cellClassName: MUTED_CELL,
            cell: (row) => row.customer_number || '-',
          },
          nameColumn(t('col_name')),
          typeColumn<AnnotatedCustomerRow>(
            t('col_customer_type'),
            'w-44',
            'customer_type',
            (['individual', 'swedish_business', 'eu_business', 'non_eu_business'] as const).map((v) => ({
              value: v,
              label: tCustomers(`type_${v}`),
            })),
            // The type decides which country and numbers the row may have.
            (row, value) => withPickedCustomerType(row, value as CustomerType),
          ),
          {
            key: 'org_number',
            header: t('col_org_number'),
            headClassName: 'w-36',
            cellClassName: MUTED_CELL,
            cell: (row) => row.org_number || '-',
          },
          {
            key: 'email',
            header: t('col_email'),
            cellClassName: 'text-muted-foreground truncate max-w-xs',
            cell: (row) => row.email || '-',
          },
        ],
      }
      return config as unknown as RegisterImportConfig
    }

    if (entity === 'suppliers') {
      const config: RegisterImportConfig<AnnotatedSupplierRow> = {
        entity,
        columnSpecs: supplierColumnSpecs(tColumn),
        executeReviewOnly: [],
        reviewFields: supplierFields,
        possibleDuplicate: {
          party: 'supplier',
          existingId: (row) => row.possible_duplicate?.supplier_id ?? null,
        },
        columns: [
          nameColumn(t('col_name')),
          typeColumn<AnnotatedSupplierRow>(
            t('col_type'),
            'w-44',
            'supplier_type',
            (['swedish_business', 'eu_business', 'non_eu_business'] as const).map((v) => ({
              value: v,
              label: tSuppliers(`type_${v}`),
            })),
            // A type picked here is written onto a matched supplier too.
            (_row, value) => ({ supplier_type: value as SupplierType, supplier_type_stated: 'type' }),
          ),
          {
            key: 'org_number',
            header: t('col_org_number'),
            headClassName: 'w-36',
            cellClassName: MUTED_CELL,
            cell: (row) => row.org_number || '-',
          },
          {
            key: 'bank',
            header: t('col_bank'),
            headClassName: 'w-32',
            cellClassName: `${MUTED_CELL} truncate max-w-[10rem]`,
            cell: (row) => row.bankgiro || row.plusgiro || row.iban || '-',
          },
        ],
      }
      return config as unknown as RegisterImportConfig
    }

    if (entity === 'employees') {
      const config: RegisterImportConfig<AnnotatedEmployeeRow> = {
        entity,
        columnSpecs: employeeColumnSpecs(tEmployees),
        // The masked number is the review's; the full one rides in the payload.
        // The kommun pick's bookkeeping is the review step's too.
        executeReviewOnly: ['personnummer_masked', 'tax_place_errors', 'kommun_picked', 'kommun_table_derived'],
        reviewFields: employeeFields,
        possibleDuplicate: null,
        columns: [
          { key: 'name', header: t('col_name'), cell: (row) => row.name || '-' },
          {
            key: 'personnummer',
            header: tEmployees('col_personnummer'),
            headClassName: 'w-32',
            cellClassName: `${MUTED_CELL} whitespace-nowrap`,
            cell: (row) => row.personnummer_masked || '-',
          },
          {
            key: 'employee_number',
            header: tEmployees('col_employee_number'),
            headClassName: 'w-20',
            cellClassName: MUTED_CELL,
            cell: (row) => row.employee.employee_number || '-',
          },
          {
            key: 'salary',
            header: tEmployees('col_salary'),
            headClassName: 'text-right w-32',
            cellClassName: 'text-right tabular-nums whitespace-nowrap',
            cell: (row) => {
              const amount = row.employee.salary_type === 'hourly' ? row.employee.hourly_rate : row.employee.monthly_salary
              if (amount === undefined) return '-'
              return tEmployees(row.employee.salary_type === 'hourly' ? 'salary_hourly' : 'salary_monthly', {
                amount: formatAmount(amount),
              })
            },
          },
          {
            key: 'tax',
            header: tEmployees('col_tax'),
            headClassName: 'w-32',
            cellClassName: `${MUTED_CELL} whitespace-nowrap`,
            cell: (row) =>
              row.employee.tax_table_number === undefined
                ? '-'
                : tEmployees('tax_table_column', { table: row.employee.tax_table_number, column: row.employee.tax_column }),
          },
          {
            // A PAXml file names no folkbokföringskommun: the row asks for it
            // here, and the kommun brings its skattetabell when the file has none.
            key: 'kommun',
            header: tEmployees('col_kommun'),
            headClassName: 'w-44',
            cellClassName: 'whitespace-nowrap',
            cell: (row, update) =>
              row.tax_place_errors.length > 0 || row.kommun_picked ? (
                <MunicipalityCombobox
                  value={row.employee.tax_municipality ?? ''}
                  year={kommunYear}
                  className="w-40"
                  onSelect={(kommun, tableNumber) => update(withPickedKommun(row, kommun, tableNumber))}
                />
              ) : (
                <span className="text-muted-foreground">{row.employee.tax_municipality || '-'}</span>
              ),
          },
        ],
      }
      return config as unknown as RegisterImportConfig
    }

    const config: RegisterImportConfig<AnnotatedArticleRow> = {
      entity,
      columnSpecs: articleColumnSpecs(tColumn),
      // The parser's VAT reinterpretation marker is for the review step only.
      executeReviewOnly: ['vat_rate_adjusted'],
      reviewFields: articleFields,
      possibleDuplicate: null,
      parseInBrowser: (file, overrides) =>
        parseArticleFileInBrowser(file, overrides as DetectedArticleColumns | undefined),
      columns: [
        {
          key: 'article_number',
          header: t('col_article_number'),
          headClassName: 'w-28',
          cellClassName: MUTED_CELL,
          cell: (row) => row.article_number || t('article_number_auto'),
        },
        nameColumn(t('col_article_name')),
        typeColumn(
          t('col_type'),
          'w-28',
          'type',
          (['vara', 'tjanst'] as const).map((v) => ({ value: v, label: tArticles(`type_${v}`) })),
        ),
        {
          key: 'price',
          header: t('col_price'),
          headClassName: 'text-right w-28',
          cell: (row, update) => (
            <div className="flex items-center gap-1.5">
              <Input
                value={String(row.price_excl_vat)}
                inputMode="decimal"
                onChange={(e) => {
                  const price = parseAmountInput(e.target.value) ?? 0
                  update({
                    price_excl_vat: price,
                    is_valid: price >= 0,
                    validation_errors: price < 0 ? [t('price_negative')] : [],
                  })
                }}
                className="h-8 text-right tabular-nums"
              />
              {/* Exception chip: only non-SEK rows carry a marker. */}
              {row.currency && row.currency !== 'SEK' && (
                <span className="shrink-0 text-xs text-muted-foreground">{row.currency}</span>
              )}
            </div>
          ),
        },
        {
          key: 'vat_rate',
          header: t('col_vat'),
          headClassName: 'w-24',
          cell: (row, update) => (
            <div className="flex items-center gap-1.5">
              <Select
                value={String(row.vat_rate)}
                onValueChange={(v) => update({ vat_rate: Number(v), vat_rate_adjusted: false })}
              >
                <SelectTrigger className={cn('h-8', row.vat_rate_adjusted && 'border-border text-warning')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VAT_RATES.map((r) => (
                    <SelectItem key={r} value={String(r)}>
                      {r} %
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {row.vat_rate_adjusted && (
                <span className="text-warning shrink-0" title={t('vat_adjusted_title')}>
                  <ExclamationTriangleIcon className="h-3.5 w-3.5" />
                </span>
              )}
            </div>
          ),
        },
      ],
      // A VAT-inclusive price column or reinterpreted rates: one sentence for
      // the rows, which replaces the parser's rounding notice.
      rowNotices: (rows, parserNotices) => {
        const adjusted = rows.filter((r) => r.vat_rate_adjusted).length
        return [
          ...(adjusted > 0 ? [makeNotice('vat_reinterpreted', 'action', { count: adjusted })] : []),
          ...parserNotices.filter((n) => n.code !== 'articles_vat_rounded' || adjusted === 0),
        ]
      },
    }
    return config as unknown as RegisterImportConfig
  }, [entity, t, tColumn, tCustomers, tSuppliers, tArticles, tCustomerForm, tEmployees, kommunYear, customerFields, supplierFields, articleFields, employeeFields])
}
