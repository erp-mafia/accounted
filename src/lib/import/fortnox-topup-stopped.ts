/**
 * Whether the nightly Fortnox top-up has stopped by itself: it is turned on,
 * and the latest run under that very choice stopped it. A run under an
 * earlier setting belongs to an earlier choice. The rows are the migration
 * extension's (its lib/fortnox-topup.ts); the notice in lib/notices asks the
 * same question, and core never imports from an extension.
 */
export function isFortnoxTopupStopped(
  setting: { enabled: boolean; changedAt: string } | null | undefined,
  run: { outcome: string; settingChangedAt: string } | null | undefined,
): boolean {
  return !!setting?.enabled && run?.outcome === 'stopped' && run.settingChangedAt === setting.changedAt
}
