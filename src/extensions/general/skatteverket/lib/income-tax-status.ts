import type { ExtensionContext } from '@/lib/extensions/types'
import { completeTaxDeadline } from '@/lib/deadlines/complete-tax-deadline'
import { incomeTaxApiEnvironment } from '@/lib/skatteverket/income-tax-api'
import { fiscalYearLabelOf } from '@/lib/bokslut/arsredovisning/flow/filing'
import { INCOME_RETURN_DEADLINE_TYPES } from '@/lib/tax/deadline-config'
import type { IncomeTaxStatusRow } from './income-tax-client'

/**
 * What Skatteverket last said about a räkenskapsår's income tax return, kept
 * per year in the extension's data (extension_data, key
 * income_tax_status_<fiscal_period_id>), so the INK2 page shows it without a
 * call: Skatteverket updates the status once a night ("Deklarationsperiod |
 * Låg", "Låg = inladdning varje natt", Tjänstebeskrivning Inkomstdeklaration
 * 2-4 v1.04 avsnitt 4.4), and reading it takes a person's live BankID session.
 */

/** "Deklaration inlämnad" (avsnitt 4.3): Skatteverket has the signed return. */
export const SKV_STATUS_FILED = 'Deklaration inlämnad'

/** "Slutlig skatt fastställd" (avsnitt 4.3): the year's tax is decided. */
export const SKV_STATUS_FINAL_TAX = 'Slutlig skatt fastställd'

export interface StoredIncomeTaxStatus {
  /** The räkenskapsår's last day, YYYY-MM-DD. */
  raTom: string
  form: 'INK2' | 'INK3'
  /** Skatteverket's row for the year; null when it listed none. */
  current: IncomeTaxStatusRow | null
  /** When Skatteverket was asked, ISO 8601. */
  checkedAt: string
}

export function incomeTaxStatusKey(fiscalPeriodId: string): string {
  return `income_tax_status_${fiscalPeriodId}`
}

/**
 * The stored state, read leniently: anything unreadable is no state, and
 * neither is one kept from the other of Skatteverket's services (test or
 * production) than the one asked here. The test service lists returns that
 * were never filed, and one taken for real would end the check of a real
 * underlag and show the year as filed.
 */
export function readStoredIncomeTaxStatus(raw: unknown): StoredIncomeTaxStatus | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      // Unreadable state only means no last status to show; the next check
      // writes a fresh one.
      return null
    }
  }
  if (value === null || typeof value !== 'object') return null
  const { raTom, form, current, checkedAt, environment } = value as Record<string, unknown>
  if (typeof raTom !== 'string' || typeof checkedAt !== 'string') return null
  if (form !== 'INK2' && form !== 'INK3') return null
  if (environment !== incomeTaxApiEnvironment()) return null
  return { raTom, form, current: statusRowOf(current), checkedAt }
}

function statusRowOf(value: unknown): IncomeTaxStatusRow | null {
  if (value === null || typeof value !== 'object') return null
  const { raTom, deklarationstyp, status, statusDatum } = value as Record<string, unknown>
  if (typeof raTom !== 'string' || typeof status !== 'string') return null
  return {
    raTom,
    deklarationstyp: typeof deklarationstyp === 'string' ? deklarationstyp : '',
    status,
    statusDatum: typeof statusDatum === 'string' ? statusDatum : null,
  }
}

/**
 * Keep what Skatteverket answered for the year, and which of its services
 * answered. When Skatteverket has the signed return ("Deklaration inlämnad"),
 * whatever way it was sent (this API, Filöverföring or the e-tjänst), tick
 * off the year's income return deadline. "Slutlig skatt fastställd" alone
 * does not: Skatteverket can decide the tax of a company that filed nothing.
 * The deadline is a courtesy that never throws (completeTaxDeadline).
 */
export async function recordIncomeTaxStatus(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'settings'>,
  fiscalPeriodId: string,
  state: StoredIncomeTaxStatus,
): Promise<void> {
  await ctx.settings.set(
    incomeTaxStatusKey(fiscalPeriodId),
    JSON.stringify({ ...state, environment: incomeTaxApiEnvironment() }),
  )
  if (state.current?.status !== SKV_STATUS_FILED) return
  const label = fiscalYearLabelOf(state.raTom)
  if (label === null) return
  await completeTaxDeadline(ctx.supabase, ctx.companyId, [...INCOME_RETURN_DEADLINE_TYPES[state.form]], label, 'submitted')
}
