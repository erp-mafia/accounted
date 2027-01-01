import type { PendingOperation } from '@/types'

/**
 * The account an employee's salary is paid to. Read on the card the proposal
 * is approved on, and nowhere a proposal is only shown.
 */
export const ACCOUNT_FIELDS: readonly string[] = ['clearing_number', 'bank_account_number']

/**
 * The preview of a proposal that is only shown: without the account a changed
 * employee's salary is paid to. bank_details_changed says that it changes.
 */
export function previewWithoutAccount({ operation_type, preview_data }: Pick<PendingOperation, 'operation_type' | 'preview_data'>): Record<string, unknown> {
  if (operation_type !== 'update_employee' || !Array.isArray(preview_data.changes)) return preview_data
  return { ...preview_data, changes: (preview_data.changes as Array<{ field: string }>).filter(({ field }) => !ACCOUNT_FIELDS.includes(field)) }
}
