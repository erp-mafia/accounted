/**
 * Providers whose underlag (the files behind each verifikat) Accounted imports
 * from the provider's API: Fortnox archive files and Bokio uploads, and the
 * customer invoices' own PDFs from Fortnox, Visma and Bokio. From Visma only
 * those PDFs are read.
 *
 * The one definition for both sides: the migration UI offers the import only
 * for these providers, and the import itself is a no-op for any other. Keeping
 * it in core lets the extension and the UI share it (core must not import from
 * @/extensions/, but extensions may import from core).
 */
export const UNDERLAG_IMPORT_PROVIDERS = ['fortnox', 'bokio', 'visma'] as const

export type UnderlagImportProvider = (typeof UNDERLAG_IMPORT_PROVIDERS)[number]

export function supportsUnderlagImport(
  provider: string | null | undefined,
): provider is UnderlagImportProvider {
  return (UNDERLAG_IMPORT_PROVIDERS as readonly string[]).includes(provider ?? '')
}

/** What a kept underlag run (document_import_run) says about where it ended. */
export interface UnderlagRunOutcome {
  complete: boolean
  unreachableSources: readonly { source: string; reason: string }[]
}

/** A run that stopped because the provider refused the connection: only a reconnect moves it on. */
export function underlagRunAwaitsReconnect(run: { complete: boolean; needsReconnect?: boolean }): boolean {
  return !run.complete && run.needsReconnect === true
}

/**
 * A finished run that came back without the files on the verifikat because
 * the connection was not given access to them: an ordinary Fortnox connect
 * does not ask for Arkiv and Koppla fil, only the underlag reconnect does. It
 * brings the customer invoice copies and ends complete, so nothing but this
 * says the verifikat still lack their files. Another fetch meets the same
 * refusal; the reconnect is what brings them. A missing licence is not one of
 * these: no reconnect changes that.
 */
export function underlagRunLacksVoucherFiles(run: UnderlagRunOutcome): boolean {
  return run.complete
    && run.unreachableSources.some((entry) => entry.source === 'voucher_files' && entry.reason === 'permission')
}
