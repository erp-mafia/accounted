'use client'

import { useMemo } from 'react'
import { useTranslations } from 'next-intl'
import { formatAmount } from '@/lib/utils'
import type { DetectedCustomerColumns, ParsedCustomerRow } from '@/lib/import/customers/types'
import type { DetectedSupplierColumns, ParsedSupplierRow } from '@/lib/import/suppliers/types'
import type { DetectedArticleColumns, ParsedArticleRow } from '@/lib/import/articles/types'
import type { DetectedEmployeeColumns, ParsedEmployeeRow } from '@/lib/import/employees/types'

/** One imported field, as the register review step shows it. */
export interface ReviewField<R> {
  label: string
  /** What the import writes for this row, ready to show; null when it writes nothing. */
  value: (row: R) => string | null
}

/**
 * The review fields of one register import, keyed by the detected-column key
 * each field is read from. Every column the detector knows (bar its confidence
 * score) must have an entry, so a column added to the import without one is a
 * type error rather than a field the review step silently hides. Key order is
 * display order.
 */
export type ReviewFields<C, R> = {
  readonly [K in Exclude<keyof C, 'confidence'> & string]: ReviewField<R>
}

export function useCustomerReviewFields(): ReviewFields<DetectedCustomerColumns, ParsedCustomerRow> {
  const t = useTranslations('import_review')
  const tType = useTranslations('customers')
  return useMemo(
    () => ({
      name_col: { label: t('field_name'), value: (r) => r.name },
      customer_number_col: { label: t('field_customer_number'), value: (r) => r.customer_number },
      org_number_col: { label: t('field_org_number'), value: (r) => r.org_number },
      customer_type_col: { label: t('field_customer_type'), value: (r) => tType(`type_${r.customer_type}`) },
      email_col: { label: t('field_email'), value: (r) => r.email },
      phone_col: { label: t('field_phone'), value: (r) => r.phone },
      address_line1_col: { label: t('field_address_line1'), value: (r) => r.address_line1 },
      address_line2_col: { label: t('field_address_line2'), value: (r) => r.address_line2 },
      postal_code_col: { label: t('field_postal_code'), value: (r) => r.postal_code },
      city_col: { label: t('field_city'), value: (r) => r.city },
      country_col: { label: t('field_country'), value: (r) => r.country },
      vat_number_col: { label: t('field_vat_number'), value: (r) => r.vat_number },
      payment_terms_col: {
        label: t('field_payment_terms'),
        value: (r) => (r.default_payment_terms === null ? null : t('days', { count: r.default_payment_terms })),
      },
      notes_col: { label: t('field_notes'), value: (r) => r.notes },
    }),
    [t, tType],
  )
}

export function useSupplierReviewFields(): ReviewFields<DetectedSupplierColumns, ParsedSupplierRow> {
  const t = useTranslations('import_review')
  const tType = useTranslations('suppliers')
  return useMemo(
    () => ({
      name_col: { label: t('field_name'), value: (r) => r.name },
      org_number_col: { label: t('field_org_number'), value: (r) => r.org_number },
      supplier_type_col: { label: t('field_supplier_type'), value: (r) => tType(`type_${r.supplier_type}`) },
      email_col: { label: t('field_email'), value: (r) => r.email },
      phone_col: { label: t('field_phone'), value: (r) => r.phone },
      address_line1_col: { label: t('field_address_line1'), value: (r) => r.address_line1 },
      address_line2_col: { label: t('field_address_line2'), value: (r) => r.address_line2 },
      postal_code_col: { label: t('field_postal_code'), value: (r) => r.postal_code },
      city_col: { label: t('field_city'), value: (r) => r.city },
      country_col: { label: t('field_country'), value: (r) => r.country },
      vat_number_col: { label: t('field_vat_number'), value: (r) => r.vat_number },
      bankgiro_col: { label: t('field_bankgiro'), value: (r) => r.bankgiro },
      plusgiro_col: { label: t('field_plusgiro'), value: (r) => r.plusgiro },
      clearing_number_col: { label: t('field_clearing_number'), value: (r) => r.clearing_number },
      bank_account_col: { label: t('field_bank_account'), value: (r) => r.account_number },
      iban_col: { label: t('field_iban'), value: (r) => r.iban },
      bic_col: { label: t('field_bic'), value: (r) => r.bic },
      payment_terms_col: {
        label: t('field_payment_terms'),
        value: (r) => (r.default_payment_terms === null ? null : t('days', { count: r.default_payment_terms })),
      },
      default_currency_col: { label: t('field_currency'), value: (r) => r.default_currency },
      notes_col: { label: t('field_notes'), value: (r) => r.notes },
    }),
    [t, tType],
  )
}

export function useArticleReviewFields(): ReviewFields<DetectedArticleColumns, ParsedArticleRow> {
  const t = useTranslations('import_review')
  const tType = useTranslations('articles')
  return useMemo(
    () => ({
      name_col: { label: t('field_article_name'), value: (r) => r.name },
      // No number in the file: the execute route numbers the article on create.
      article_number_col: {
        label: t('field_article_number'),
        value: (r) => r.article_number ?? t('assigned_automatically'),
      },
      type_col: { label: t('field_article_type'), value: (r) => tType(`type_${r.type}`) },
      unit_col: { label: t('field_unit'), value: (r) => r.unit },
      price_col: { label: t('field_price'), value: (r) => formatAmount(r.price_excl_vat) },
      // A file without a currency column imports as SEK.
      currency_col: { label: t('field_currency'), value: (r) => r.currency ?? 'SEK' },
      vat_rate_col: { label: t('field_vat_rate'), value: (r) => `${r.vat_rate} %` },
      revenue_account_col: { label: t('field_revenue_account'), value: (r) => r.revenue_account },
      cost_price_col: {
        label: t('field_cost_price'),
        value: (r) => (r.cost_price === null ? null : formatAmount(r.cost_price)),
      },
      ean_col: { label: t('field_ean'), value: (r) => r.ean },
      housework_type_col: { label: t('field_housework_type'), value: (r) => r.housework_type },
      name_en_col: { label: t('field_article_name_en'), value: (r) => r.name_en },
      notes_col: { label: t('field_notes'), value: (r) => r.notes },
    }),
    [t, tType],
  )
}

export function useEmployeeReviewFields(): ReviewFields<DetectedEmployeeColumns, ParsedEmployeeRow> {
  const tEmployee = useTranslations('import.register_employees')
  return useMemo(() => {
    const amount = (value: number | undefined) => (value === undefined ? null : formatAmount(value))
    const text = (value: string | number | undefined) => (value === undefined || value === '' ? null : String(value))
    return {
      first_name_col: { label: tEmployee('field_first_name'), value: (r) => text(r.employee.first_name) },
      last_name_col: { label: tEmployee('field_last_name'), value: (r) => text(r.employee.last_name) },
      full_name_col: { label: tEmployee('field_full_name'), value: (r) => text(r.name) },
      // Masked: the review shows the birth date, never the last four digits.
      personnummer_col: { label: tEmployee('field_personnummer'), value: (r) => text(r.personnummer_masked) },
      employee_number_col: { label: tEmployee('field_employee_number'), value: (r) => text(r.employee.employee_number) },
      employment_start_col: { label: tEmployee('field_employment_start'), value: (r) => text(r.employee.employment_start) },
      employment_end_col: { label: tEmployee('field_employment_end'), value: (r) => text(r.employee.employment_end) },
      employment_degree_col: { label: tEmployee('field_employment_degree'), value: (r) => `${r.employee.employment_degree} %` },
      personnel_category_col: {
        label: tEmployee('field_personnel_category'),
        value: (r) => tEmployee(`category_${r.employee.personnel_category}`),
      },
      salary_type_col: { label: tEmployee('field_salary_type'), value: (r) => tEmployee(`salary_type_${r.employee.salary_type}`) },
      monthly_salary_col: { label: tEmployee('field_monthly_salary'), value: (r) => amount(r.employee.monthly_salary) },
      hourly_rate_col: { label: tEmployee('field_hourly_rate'), value: (r) => amount(r.employee.hourly_rate) },
      tax_table_col: { label: tEmployee('field_tax_table'), value: (r) => text(r.employee.tax_table_number) },
      tax_column_col: { label: tEmployee('field_tax_column'), value: (r) => text(r.employee.tax_column) },
      municipality_col: { label: tEmployee('field_municipality'), value: (r) => text(r.employee.tax_municipality) },
      clearing_number_col: { label: tEmployee('field_clearing_number'), value: (r) => text(r.employee.clearing_number) },
      bank_account_col: { label: tEmployee('field_bank_account'), value: (r) => text(r.employee.bank_account_number) },
      email_col: { label: tEmployee('field_email'), value: (r) => text(r.employee.email) },
      phone_col: { label: tEmployee('field_phone'), value: (r) => text(r.employee.phone) },
      address_line1_col: { label: tEmployee('field_address'), value: (r) => text(r.employee.address_line1) },
      postal_code_col: { label: tEmployee('field_postal_code'), value: (r) => text(r.employee.postal_code) },
      city_col: { label: tEmployee('field_city'), value: (r) => text(r.employee.city) },
      vacation_days_col: { label: tEmployee('field_vacation_days'), value: (r) => text(r.employee.vacation_days_per_year) },
      hours_per_week_col: { label: tEmployee('field_hours_per_week'), value: (r) => text(r.employee.hours_per_week) },
      ytd_gross_col: { label: tEmployee('field_ytd_gross'), value: (r) => amount(r.opening_balances?.ytd_gross) },
      ytd_tax_col: { label: tEmployee('field_ytd_tax'), value: (r) => amount(r.opening_balances?.ytd_tax) },
      ytd_net_col: { label: tEmployee('field_ytd_net'), value: (r) => amount(r.opening_balances?.ytd_net) },
      vacation_paid_days_remaining_col: {
        label: tEmployee('field_vacation_remaining'),
        value: (r) => text(r.opening_balances?.vacation_paid_days_remaining),
      },
      cutover_date_col: { label: tEmployee('field_cutover_date'), value: (r) => text(r.opening_balances?.cutover_date) },
    }
  }, [tEmployee])
}
