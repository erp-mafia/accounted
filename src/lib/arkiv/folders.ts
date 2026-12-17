/**
 * The archive as folders (2026-09-24): every document
 * type has one shelf, in a fixed order that reads from the rare and
 * long-lived (agreements, authority letters, corporate records) to the many
 * and routine (receipts, invoices, statements), then the booked documents
 * with no type (a verifikat's underlag: the verifikat says what they are,
 * and nothing types them in the background), with the documents nobody
 * has typed yet last, where their question is visible.
 */
import { CORPORATE_DOC_TYPES, DOC_TYPES } from '@/lib/documents/classify/taxonomy'
import { todayIsoStockholm } from '@/lib/dates/iso'

export type FolderKey =
  | 'agreements'
  | 'authority'
  | 'corporate'
  | 'receipts'
  | 'supplier_invoices'
  | 'customer_invoices'
  | 'bank_statements'
  | 'payroll'
  | 'other'
  | 'booked'
  | 'untyped'

export const FOLDER_ORDER: readonly FolderKey[] = [
  'agreements',
  'authority',
  'corporate',
  'receipts',
  'supplier_invoices',
  'customer_invoices',
  'bank_statements',
  'payroll',
  'other',
  'booked',
  'untyped',
]

/** Which shelf a document sits on: a booked one with no type is a verifikat's underlag, not a question. */
export function folderFor(docType: string | null | undefined, booked = false): FolderKey {
  if (!docType) return booked ? 'booked' : 'untyped'
  if (docType.startsWith('agreement.')) return 'agreements'
  if (docType.startsWith('registration.') || docType.startsWith('filing.') || docType.startsWith('decision.')) return 'authority'
  if (docType.startsWith('minutes.') || (CORPORATE_DOC_TYPES as readonly string[]).includes(docType)) return 'corporate'
  if (docType === 'receipt') return 'receipts'
  if (docType === 'supplier_invoice' || docType === 'credit_note') return 'supplier_invoices'
  if (docType === 'customer_invoice') return 'customer_invoices'
  if (docType === 'bank_statement' || docType === 'tax_account_statement') return 'bank_statements'
  if (docType === 'payslip') return 'payroll'
  return 'other'
}

export const isFolderKey = (value: string): value is FolderKey => (FOLDER_ORDER as readonly string[]).includes(value)

/** Where a folder stands open. */
export const folderHref = (key: FolderKey): string => `/arkiv?folder=${key}`

/** A folder's count and type mix over the whole archive (arkiv_document_type_counts), not over a loaded page. */
export interface FolderCount {
  key: FolderKey
  count: number
  types: Array<{ doc_type: string; count: number }>
}

/** Type counts from the database sorted into folders, in FOLDER_ORDER, empty folders left out. */
export function foldersFromCounts(counts: ReadonlyArray<{ doc_type: string | null; booked?: boolean; n: number }>): FolderCount[] {
  const byKey = new Map<FolderKey, Map<string, number>>()
  for (const { doc_type, booked, n } of counts) {
    if (!(n > 0)) continue
    const key = folderFor(doc_type, booked ?? false)
    const types = byKey.get(key) ?? new Map<string, number>()
    types.set(doc_type ?? '', (types.get(doc_type ?? '') ?? 0) + n)
    byKey.set(key, types)
  }
  return FOLDER_ORDER.filter((key) => byKey.has(key)).map((key) => {
    const types = byKey.get(key) as Map<string, number>
    return {
      key,
      count: [...types.values()].reduce((a, b) => a + b, 0),
      types: [...types.entries()]
        .filter(([doc_type]) => doc_type !== '')
        .map(([doc_type, count]) => ({ doc_type, count }))
        .sort((a, b) => b.count - a.count || a.doc_type.localeCompare(b.doc_type)),
    }
  })
}

/**
 * Which rows a folder holds, as arkiv_document_page takes it: the untyped folder the loose rows with no type,
 * the booked folder the booked rows with no type, the
 * other folder every typed row no other folder names (so a type the taxonomy has since dropped is never lost),
 * every other folder its own types.
 */
export function folderQuery(key: FolderKey): { mode: 'in' | 'not_in' | 'untyped' | 'booked'; types: string[] | null } {
  if (key === 'untyped') return { mode: 'untyped', types: null }
  if (key === 'booked') return { mode: 'booked', types: null }
  if (key === 'other') return { mode: 'not_in', types: DOC_TYPES.filter((t) => folderFor(t) !== 'other') }
  return { mode: 'in', types: DOC_TYPES.filter((t) => folderFor(t) === key) }
}

/**
 * An open folder's rows under the day each was added, on the Swedish calendar:
 * the folder lists newest added first (arkiv_document_page), so the days come
 * newest first. Each day is one group however many pages its rows arrived in,
 * so a day that runs on into the next page gets no second heading.
 */
export function byAddedDay<R extends { created_at: string }>(rows: readonly R[]): Array<{ day: string; rows: R[] }> {
  const days = new Map<string, R[]>()
  for (const row of rows) {
    const day = todayIsoStockholm(new Date(row.created_at))
    const group = days.get(day)
    if (group) group.push(row)
    else days.set(day, [row])
  }
  return [...days].map(([day, dayRows]) => ({ day, rows: dayRows }))
}
