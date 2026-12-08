/**
 * Persisted fiscal-year scope: the localStorage key prefix (companyId is
 * appended) and the sentinel for an explicit "all years" choice. Lives in
 * its own dependency-free module so lib/ code (the reference-data scope
 * resolver) can import it without pulling a React component along.
 * FiscalYearSelector re-exports both for existing importers.
 *
 * Only the person's own pick of the app-wide year (the sidebar chip) is
 * written here, and only when it differs from the current year
 * (FiscalScopeProvider). The key before it, LEGACY_STORAGE_KEY_PREFIX, was
 * also written by in-page pickers and deep links, so a value under it says
 * nothing about what the person chose: it is no longer read, and the
 * provider removes it.
 */
export const STORAGE_KEY_PREFIX = 'Accounted:fiscal-year-choice:'
export const LEGACY_STORAGE_KEY_PREFIX = 'Accounted:fiscal-year:'
export const ALL_YEARS_VALUE = '__all__'
