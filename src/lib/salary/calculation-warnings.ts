/**
 * A salary calculation's warnings in the reader's language.
 *
 * The calculate routes send them in Swedish (`warnings`) and, in the same
 * order, in English where a warning has an English text (`warnings_en`, the
 * others repeated in Swedish: run-calculation.ts warningsEn). An answer
 * without `warnings_en` gives the Swedish list in either language.
 *
 * Pure: the run page imports it into a client bundle.
 */
export function calculationWarningsIn(payload: unknown, locale: 'sv' | 'en'): string[] {
  const body = (payload ?? {}) as { warnings?: unknown; warnings_en?: unknown }
  const list = locale === 'en' && Array.isArray(body.warnings_en) ? body.warnings_en : body.warnings
  return Array.isArray(list) ? list.filter((warning): warning is string => typeof warning === 'string') : []
}
