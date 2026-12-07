/**
 * The shapes core and the bolagsverket extension agree on for filing an
 * årsredovisning from a door other than the dashboard's form (the MCP door,
 * lib/bokslut/arsredovisning/bolagsverket-filing.ts). Core never imports the
 * extension (CI builds core with zero extensions): the extension implements
 * BolagsverketFilingServices on its `services` and core finds them through
 * the registry, the seam lib/skatteverket/extension-actions.ts uses. Types,
 * and the two answers the approvals page sends for the approver, so the page
 * (a client component) and the filing read one definition. No imports.
 */

/** The approver accepted the avtalstext Bolagsverket showed, dated by its avtalstextAndrad: `<prefix><andrad>`. */
export const AVTAL_ACCEPTED_PREFIX = 'BOLAGSVERKET_AVTAL_ACCEPTED:'
/** The approver read the warnings of Bolagsverket's kontroll and files anyway. Also the refusal's code. */
export const KONTROLL_WARNINGS_CONFIRMED = 'BOLAGSVERKET_KONTROLLERA_WARNINGS'

/** A refusal or failure, as the extension's route would answer it. */
export interface ArsredovisningFilingFailure {
  ok: false
  /** Structured error code (lib/errors/structured-errors.ts). */
  code: string
  http_status: number
  /** The registry's Swedish sentence for the code. */
  error: string
  details?: Record<string, unknown>
}

/** One finding of Bolagsverket's kontroll (API 2.1 kontrollera.utfall). */
export interface FilingKontrollUtfall {
  kod: string
  text: string
  /** error blocks the filing; anything else is a warning the filer may file past. */
  typ: string
}

/** What a filing attempt came to, as the extension's route answers it (idnummer left out). */
export type FilingSubmitResult =
  | { outcome: 'avtal_required'; avtalstext: string; avtalstextAndrad: string }
  | { outcome: 'preflight_failed'; issues: unknown[] }
  | { outcome: 'kontrollera_stopped'; submissionId: string; utfall: FilingKontrollUtfall[] }
  | {
      outcome: 'uploaded'
      submissionId: string
      handlingTyp: string
      sha256: string
      url: string
      utfall: FilingKontrollUtfall[]
    }
  | { outcome: 'state_unknown'; submissionId: string; url: string | null; message: string }

/** What a fully wired bolagsverket extension exposes on `services` for a filing. */
export interface BolagsverketFilingServices {
  /**
   * Every local check the filing makes (the release switch, the member's
   * write role, the install's URL, the environment, a signed and eligible
   * version with complete signature evidence, no filing already open), and
   * the environment it would go to. Never calls Bolagsverket.
   */
  previewArsredovisningFiling: (
    supabase: unknown,
    userId: string,
    companyId: string,
    input: { fiscal_period_id: string; annual_report_version_id: string },
  ) => Promise<{ ok: true; data: { environment: string } } | ArsredovisningFilingFailure>
  /**
   * File: the body of POST /api/extensions/ext/bolagsverket/submissions,
   * through the route's own gate and path.
   */
  fileArsredovisning: (
    supabase: unknown,
    userId: string,
    companyId: string,
    body: Record<string, unknown>,
  ) => Promise<{ ok: true; data: FilingSubmitResult } | ArsredovisningFilingFailure>
}
