/**
 * Leverantörsfakturor: the columns a person can add to the list.
 *
 * The list keeps its six columns (Leverantör, Fakturanr, Förfaller, Belopp,
 * Kvar, Status) for everyone. Fakturadatum, OCR and Moms are extra columns a
 * person switches on, off by default, and the choice persists per person in
 * user_preferences.ui_state.si_columns, so it follows an accountant across
 * every company they work in. Only the shown ones are stored: a column added
 * later starts off for everyone, as the three do now.
 */

export const SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS = ['ocr', 'invoice_date', 'vat'] as const

export type SupplierInvoiceOptionalColumnId = (typeof SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS)[number]

export interface SupplierInvoiceOptionalColumnDef {
  id: SupplierInvoiceOptionalColumnId
  /** Key in the `supplier_invoices` i18n namespace. */
  labelKey: string
}

/**
 * In the order the table draws them, which the chooser follows: OCR beside
 * Fakturanr, Fakturadatum before Förfaller, Moms after Belopp.
 */
export const SUPPLIER_INVOICE_OPTIONAL_COLUMNS: readonly SupplierInvoiceOptionalColumnDef[] = [
  { id: 'ocr', labelKey: 'th_ocr' },
  { id: 'invoice_date', labelKey: 'th_invoice_date' },
  { id: 'vat', labelKey: 'th_vat' },
]

export function isSupplierInvoiceOptionalColumnId(value: string): value is SupplierInvoiceOptionalColumnId {
  return (SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS as readonly string[]).includes(value)
}

/**
 * The extra columns a preference bag shows. Unknown ids are ignored, so a
 * renamed or removed column never shows something by accident.
 */
export function resolveSupplierInvoiceColumns(
  prefs?: { shown?: readonly string[] } | null,
): ReadonlySet<SupplierInvoiceOptionalColumnId> {
  return new Set((prefs?.shown ?? []).filter(isSupplierInvoiceOptionalColumnId))
}

/** The shown list after one column is switched, in the table's order. */
export function toggleSupplierInvoiceColumn(
  shown: ReadonlySet<SupplierInvoiceOptionalColumnId>,
  id: SupplierInvoiceOptionalColumnId,
): SupplierInvoiceOptionalColumnId[] {
  const next = new Set(shown)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return SUPPLIER_INVOICE_OPTIONAL_COLUMN_IDS.filter((c) => next.has(c))
}
