import type { MigrationResource } from '@/lib/providers/migration-contract'

/** How much of each kind an import brought into Accounted. */
export interface InPlaceCounts {
  years?: number
  customers?: number
  suppliers?: number
  invoices?: number
}

type Translate = (key: string, values?: Record<string, string | number>) => string

/** "3 räkenskapsår", "412 kunder", "1 903 fakturor": one part per kind that came in. */
export function inPlaceParts(t: Translate, counts: InPlaceCounts): string[] {
  return (['years', 'customers', 'suppliers', 'invoices'] as const).flatMap((kind) => {
    const count = counts[kind] ?? 0
    return count > 0 ? [t(`ext_arcim_result_count_${kind}`, { count })] : []
  })
}

/**
 * The sentence a finished import opens with: what came in, before anything a
 * person may want to look at. "Allt" is said only when nothing was left out:
 * no record that did not come in, none the import skipped, no register or
 * year outside the run, and nothing of what leftOutSentences names. Null
 * when nothing came in.
 */
export function inPlaceSentence(t: Translate, counts: InPlaceCounts, everything: boolean): string | null {
  const parts = inPlaceParts(t, counts)
  if (parts.length === 0) return null
  return t(everything ? 'ext_arcim_result_all_in_place' : 'ext_arcim_result_in_place', { items: parts.join(', ') })
}

/** What an import did not bring on purpose, or had nothing to bring of. */
export interface LeftOut {
  /** Fortnox lists only booked, unpaid supplier invoices unless the member asked for the paid ones too. */
  unpaidSupplierInvoicesOnly: boolean
  /** Registers the provider answered with no records at all. */
  emptyRegisters: readonly MigrationResource[]
  /** Fiscal years outside this run's selection, as they are written out. */
  years?: readonly string[]
  /** The connection may not read the asset register. */
  assetRegister?: boolean
  /** Why some assets did not come along. */
  assets?: string
}

/**
 * Why "Allt" is not said, one plain sentence per cause. An empty supplier
 * invoice register is not called empty while the paid ones were left out:
 * they may be all there is.
 */
export function leftOutSentences(t: Translate, provider: string, leftOut: LeftOut): string[] {
  const empty = leftOut.emptyRegisters.filter((register) => register !== 'supplierInvoices' || !leftOut.unpaidSupplierInvoicesOnly)
  const years = leftOut.years ?? []
  return [
    leftOut.unpaidSupplierInvoicesOnly && t('ext_arcim_left_out_paid_supplier_invoices', { provider }),
    empty.length > 0 && t('ext_arcim_left_out_empty', {
      provider, what: empty.map((register) => t(`ext_arcim_job_resource_${register}`).toLowerCase()).join(', '),
    }),
    years.length > 0 && t('ext_arcim_left_out_years', { count: years.length, years: years.join(', ') }),
    leftOut.assetRegister && t('ext_arcim_left_out_asset_register', { provider }),
    leftOut.assets && t('ext_arcim_left_out_assets', { detail: leftOut.assets }),
  ].filter((sentence): sentence is string => !!sentence)
}
