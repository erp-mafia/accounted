/**
 * When the migration wizard may go straight from the preview to the options
 * step without showing its account mapping page.
 */

import type { VatRegistration } from '@/lib/bookkeeping/vat-registration'
import { obsAccountsOf } from '@/lib/import/sie-preview-mappings'

/** The fields of a /sie-data mapping row, after the wizard's VAT enrichment, that this reads. */
export interface MappingStepRow {
  sourceAccount: string
  targetAccount: string
  matchType: string
  requiresVatTreatmentReview?: boolean
  vatTreatmentReviewed?: boolean
}

/**
 * The page is skipped only when it has nothing to ask: no blank target, no
 * VAT treatment waiting for confirmation, and no class 9 account the server
 * sent to 2999 OBS-konto. That last one is a suggestion made from the file's
 * usage (sie-preview-mappings.ts) and is posted as is once the import runs,
 * so the page shows it for review instead of applying it unseen (#3312).
 * A run with complete comparisons and no new vouchers has nothing to map,
 * even when source metadata or existing-voucher reviews changed.
 */
export function canSkipMappingStep(
  rows: readonly MappingStepRow[],
  { unmapped, allImported = false, fileStatuses }: {
    unmapped: number
    allImported?: boolean
    fileStatuses?: readonly {delta?: {added:number} | null}[]
  },
): boolean {
  if (allImported) return true
  // Missing comparisons or a new fiscal year still require the normal gate.
  // This only skips UI; admission and the worker re-derive the source delta.
  if (unmapped === 0 && fileStatuses?.length && fileStatuses.every(file => file.delta?.added === 0)) return true
  if (unmapped > 0) return false
  if (rows.some((row) => row.requiresVatTreatmentReview && !row.vatTreatmentReviewed)) return false
  return obsAccountsOf(rows).length === 0
}

/**
 * The VAT registration the mapping page may trust: the company's setting,
 * unless the run can still change it. The run stores a VAT number the source
 * system states and registers the company with it (migration-orchestrator), so
 * a stated number leaves the registration unknown here. So does company
 * information the preview could not read, because the run reads it again.
 */
export function registrationDuringMigration(
  companyInfo: { vat_number: string | null } | null | undefined,
  vatRegistered: VatRegistration,
): VatRegistration {
  return companyInfo && !companyInfo.vat_number ? vatRegistered : undefined
}
