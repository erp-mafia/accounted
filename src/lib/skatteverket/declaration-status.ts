/**
 * Core <-> Skatteverket-extension read boundary for filed VAT declarations.
 *
 * `lib/` and `app/api/v1/` cannot import from `@/extensions/` (CI guard), so the v1 REST read endpoint reaches the Skatteverket
 * extension only through the registry-resolved `services` channel: same
 * pattern as lib/pending-operations/skatteverket-commit.ts. This module
 * defines the SHARED shapes so the extension (which may import core freely)
 * and the v1 route agree on the contract without core ever importing the
 * extension.
 */

import type { VatPeriodType } from '@/types'
import type { VatLock } from './inlamnat'

/** Which Skatteverket view(s) to fetch. */
export type SkvVatDeclarationState = 'submitted' | 'decided' | 'both'

export interface SkvVatDeclarationStatusInput {
  periodType: VatPeriodType
  year: number
  /** 1-12 for monthly, 1-4 for quarterly, 1 for yearly. */
  period: number
  /** Defaults to 'both'. */
  state?: SkvVatDeclarationState
}

/** Why a view could not be read, in the failure answer's own code and words. */
export interface SkvUnreadView {
  code: string
  error: string
}

/** Result returned by the extension's fetchVatDeclarationStatus. */
export type SkvVatDeclarationStatusResult =
  | {
      ok: true
      /** 12-digit Skatteverket redovisare identifier for the company. */
      redovisare: string
      /** Skatteverket period identifier (YYYYMM: the period's last month). */
      redovisningsperiod: string
      /**
       * Skatteverket's /inlamnat body: the list of every filing of the period
       * (lib/skatteverket/inlamnat.ts), or null when nothing has been submitted
       * for the period or state='decided'.
       */
      submitted: unknown
      /**
       * Skatteverket's /beslutat body (the beslut), or null when Skatteverket
       * has not decided the period yet or state='submitted'. Null with
       * `decidedUnread` set is neither: the beslut could not be read.
       */
      decided: unknown
      /**
       * Set when the filing is on file and the beslut read after it failed
       * (state='both'): `decided` is then unknown, never "not yet decided",
       * and a reader must say so.
       */
      decidedUnread?: SkvUnreadView
      /**
       * The declaration this app locked for signing for the period, read when
       * Skatteverket has something on file: only a filing in `submitted` made
       * after it is its signature (vatFilingAfterLock). Absent when the app
       * holds no declaration locked for signing for the period.
       */
      lock?: VatLock
    }
  | {
      ok: false
      /** Structured error code (see lib/errors/structured-errors.ts). */
      code: string
      http_status: number
      error: string
    }

/** Read services a fully-wired skatteverket extension exposes on `services`. */
export interface SkatteverketReadServices {
  fetchVatDeclarationStatus: (
    supabase: unknown,
    userId: string,
    companyId: string,
    input: SkvVatDeclarationStatusInput,
  ) => Promise<SkvVatDeclarationStatusResult>
}
