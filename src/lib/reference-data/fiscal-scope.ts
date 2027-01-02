/**
 * Initial fiscal-year scope resolution shared by FyPicker and
 * FiscalYearSelector. Pure so the restore rules (persisted choice, "all
 * years", newest started period, most recently ended period) can be tested
 * without React, and so both pickers cannot drift apart again.
 */

import type { FiscalPeriod } from '@/types'
import { ALL_YEARS_VALUE } from '@/components/common/fiscal-year-storage'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'

/** Newest first; optionally drops periods that have not started yet. */
export function prepareFiscalPeriods(
  periods: readonly FiscalPeriod[],
  hideFuturePeriods: boolean,
  today: string = todayIsoStockholm(),
): FiscalPeriod[] {
  return periods
    .filter((p) => !hideFuturePeriods || p.period_start <= today)
    .sort((a, b) => b.period_start.localeCompare(a.period_start))
}

/**
 * The periods a year-end flow can close: ended (hasEnded: the last day has
 * passed), not closed, no closing entry yet. Oldest first, since accountants
 * close in order.
 */
export function closableFiscalPeriods(periods: FiscalPeriod[], today = todayIsoStockholm()): FiscalPeriod[] {
  return periods
    .filter((p) => !p.is_closed && !p.closing_entry_id && hasEnded(p.period_end, today))
    .sort((a, b) => a.period_start.localeCompare(b.period_start))
}

/**
 * The year the Bokslut page opens on when none is named: the latest ended
 * year still open, the one whose bokslut is due. Older open years (often
 * imported ones, closed in another program) are one pick away. Null when
 * nothing can be closed.
 */
export function yearEndPeriodToOpen(periods: FiscalPeriod[], today = todayIsoStockholm()): FiscalPeriod | null {
  return closableFiscalPeriods(periods, today).at(-1) ?? null
}

/**
 * The periods whose bokslut is done, the ones closableFiscalPeriods leaves
 * out for that reason: closed (here, or klarmarkerad as closed in a previous
 * program) or holding a closing entry. Newest first: the year a company
 * reaches for is usually the last one it closed.
 */
export function closedFiscalPeriods(periods: readonly FiscalPeriod[]): FiscalPeriod[] {
  return periods
    .filter((p) => p.is_closed || Boolean(p.closing_entry_id))
    .sort((a, b) => b.period_start.localeCompare(a.period_start))
}

export interface FiscalScopeOptions {
  /** Whether "all years" (null) is a valid selection on this surface. */
  includeAllOption: boolean
  /**
   * Filing surfaces: ignore the persisted choice and open on the most
   * recently ended period (only an ended year can be declared).
   */
  preferLatestEnded?: boolean
  today?: string
}

export interface FiscalScopePick {
  periodId: string | null
  period: FiscalPeriod | null
}

/**
 * What the picker should select on load, or null when nothing should be
 * auto-selected. `periods` must already be prepared (newest first);
 * `stored` is the raw persisted value for this company (or null).
 */
export function resolveInitialFiscalScope(
  periods: readonly FiscalPeriod[],
  stored: string | null,
  options: FiscalScopeOptions,
): FiscalScopePick | null {
  const newest = periods[0] ?? null

  if (options.preferLatestEnded) {
    const today = options.today ?? todayIsoStockholm()
    const pick = periods.find((p) => hasEnded(p.period_end, today)) ?? newest
    return pick ? { periodId: pick.id, period: pick } : null
  }

  if (stored === ALL_YEARS_VALUE) {
    if (options.includeAllOption) return { periodId: null, period: null }
    return newest ? { periodId: newest.id, period: newest } : null
  }

  if (stored) {
    const match = periods.find((p) => p.id === stored)
    if (match) return { periodId: match.id, period: match }
  }

  if (!options.includeAllOption && newest) {
    return { periodId: newest.id, period: newest }
  }

  return null
}

/**
 * The app-wide fiscal-year choice (Stil v3: the year is context beside the
 * company name, not a per-page picker). A persisted "all years" or period id
 * wins; otherwise the newest period that has started, so the sidebar opens
 * on the current year. Resolved again whenever the periods change, so a year
 * recorded during the visit becomes the default without a reload. `periods`
 * newest first.
 */
export function resolveAppFiscalChoice(
  periods: readonly FiscalPeriod[],
  stored: string | null,
  today: string = todayIsoStockholm(),
): string | null {
  if (stored === ALL_YEARS_VALUE) return null
  if (stored && periods.some((p) => p.id === stored)) return stored
  const started = periods.find((p) => p.period_start <= today) ?? periods[0] ?? null
  return started?.id ?? null
}

/**
 * No recorded year holds today: the calendar has passed the latest one, and
 * the first booking dated in the next year opens it
 * (lib/bookkeeping/next-fiscal-year.ts). Any door can do that, and no door
 * tells the browser, so the list of years it holds goes stale with a booking.
 */
export function currentYearNotRecorded(
  periods: readonly Pick<FiscalPeriod, 'period_start' | 'period_end'>[],
  today: string = todayIsoStockholm(),
): boolean {
  return !periods.some((p) => p.period_start <= today && today <= p.period_end)
}

/**
 * What a person's pick of the app-wide year persists: nothing (null) when
 * the pick is the current year, the one a person without a pick opens on,
 * so the default keeps following the calendar into the next year instead of
 * pinning this one; otherwise the period id, or ALL_YEARS_VALUE for "all
 * years". `periods` newest first; `periodId` null means "all years".
 */
export function storedAppFiscalChoice(
  periods: readonly FiscalPeriod[],
  periodId: string | null,
  today: string = todayIsoStockholm(),
): string | null {
  if (periodId === null) return ALL_YEARS_VALUE
  return periodId === resolveAppFiscalChoice(periods, null, today) ? null : periodId
}

/**
 * The raw value the app-wide choice resolves from: a year followed for this
 * visit only (a deep link to another year's bokslut or report, an empty
 * list's "all years") over the person's persisted pick. `followed` is
 * undefined when nothing is followed; its periodId null means "all years".
 */
export function appFiscalChoiceSource(
  stored: string | null,
  followed: { periodId: string | null } | undefined,
): string | null {
  if (!followed) return stored
  return followed.periodId ?? ALL_YEARS_VALUE
}

export interface EmptyYearOffer {
  /** The year the empty list shows. */
  shown: FiscalPeriod
  /** The current year, when the list shows another one; null when it already shows it. */
  current: FiscalPeriod | null
}

/**
 * What an empty list scoped to one year offers: the year it shows (for its
 * sentence) and the current year one click away when that is another year.
 * Null when the list shows every year: there is no year to name. `periods`
 * newest first.
 */
export function emptyYearOffer(
  periods: readonly FiscalPeriod[],
  shownPeriodId: string | null,
  today: string = todayIsoStockholm(),
): EmptyYearOffer | null {
  if (!shownPeriodId) return null
  const shown = periods.find((p) => p.id === shownPeriodId)
  if (!shown) return null
  const currentId = resolveAppFiscalChoice(periods, null, today)
  const current = currentId && currentId !== shown.id ? (periods.find((p) => p.id === currentId) ?? null) : null
  return { shown, current }
}

export interface EffectiveScopeOptions {
  /** Whether "all years" is a valid scope on this surface (a report needs one year). */
  allowAll?: boolean
  /** Surfaces that only make sense for a started year (reports): a future pick falls back. */
  hideFuture?: boolean
  today?: string
}

/**
 * The scope a page actually uses, derived from the app-wide choice and the
 * page's own constraints, so one sidebar choice serves every page without
 * any page being able to land on a scope it cannot show. Falls back to the
 * newest started period (or the newest at all) when the choice does not fit.
 * `periods` newest first; `choice` null means "all years".
 */
export function effectiveFiscalScope(
  periods: readonly FiscalPeriod[],
  choice: string | null,
  options: EffectiveScopeOptions = {},
): FiscalScopePick {
  const today = options.today ?? todayIsoStockholm()
  const allowAll = options.allowAll ?? true
  const usable = options.hideFuture ? periods.filter((p) => p.period_start <= today) : periods
  const fallback = usable.find((p) => p.period_start <= today) ?? usable[0] ?? null
  if (choice === null) {
    if (allowAll) return { periodId: null, period: null }
    return { periodId: fallback?.id ?? null, period: fallback }
  }
  const picked = usable.find((p) => p.id === choice)
  if (picked) return { periodId: picked.id, period: picked }
  return { periodId: fallback?.id ?? null, period: fallback }
}
