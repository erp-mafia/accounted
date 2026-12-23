/**
 * What Nyckeltal shows for the firm itself: what its clients give per hour
 * worked over a period that has ended, or why that cannot be shown yet.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { getByraMembership } from '@/lib/clients/fetch-client-overview'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { managesByra } from '../../access-model'
import { isTimeRegisterMissing } from '../load'
import { timeRefusal, type TimeRefusal } from '../write'
import { EARNED_PRESETS, endedPeriod, type EarnedPreset, type MonthPeriod } from './earned'
import { invoicingScope, readInvoicingSettings } from './load'
import { loadByraEarnings, type ByraEarnings } from './load-earned'

export interface ByraKeyFigures {
  preset: EarnedPreset
  /** The months of each choice, as of today. */
  periods: Record<EarnedPreset, MonthPeriod>
  /** Null before the firm has chosen the company it invoices from, or when `refusal` says why the person is not let in. */
  earnings: ByraEarnings | null
  firmRate: number | null
  refusal: TimeRefusal | null
}

/** Null when the person is no owner or admin of a byrå team. */
export async function loadByraKeyFigures(
  supabase: SupabaseClient,
  service: SupabaseClient,
  userId: string,
  options: { period?: string | null } = {},
): Promise<ByraKeyFigures | null> {
  const membership = await getByraMembership(supabase, userId)
  if (!membership || !managesByra(membership.role)) return null
  const today = todayIsoStockholm()
  const periods = Object.fromEntries(EARNED_PRESETS.map((preset) => [preset, endedPeriod(preset, today)])) as Record<EarnedPreset, MonthPeriod>
  const asked = EARNED_PRESETS.find((preset) => preset === options.period)
  const page = { preset: asked ?? 'quarter', periods, earnings: null, firmRate: null, refusal: null } satisfies ByraKeyFigures

  try {
    if (!(await readInvoicingSettings(service, membership.teamId))) return page
    const scope = await invoicingScope(service, { teamId: membership.teamId, userId, manages: true })
    if (!scope.ok) return { ...page, refusal: scope }
    const load = async (preset: EarnedPreset) => ({ ...page, preset, firmRate: scope.data.defaultHourlyRate, earnings: await loadByraEarnings(scope.data, periods[preset]) })
    const shown = await load(page.preset)
    // A firm that has just begun has a month to show before it has a quarter.
    return asked || shown.earnings.clients.length > 0 ? shown : await load('month')
  } catch (error) {
    if (!isTimeRegisterMissing(error)) throw error
    return { ...page, refusal: timeRefusal('TRANSIENT_ERROR', 'Tid är inte på plats ännu. Försök igen om en stund.', 'Time is not available yet. Try again in a moment.') }
  }
}
