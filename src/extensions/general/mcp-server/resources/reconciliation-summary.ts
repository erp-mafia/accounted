import type { McpResource } from './types'
import { readReconciliationAccounts } from '@/lib/reconciliation/service'
import { ISO_DATE_RE } from '@/lib/invariants'
import { badArgument } from '@/lib/errors/refusal'

/**
 * Accounted://reconciliation/summary
 *
 * Every account with an outside truth (bank accounts, the skattekonto) with
 * its reconciliation state, open counts and latest sign-off, in one read: the
 * rail of the Avstämning page as a resource. Optional ?date_from / ?date_to
 * scope the bank bridges (the skattekonto bridge is anchored at its saldo
 * snapshot). Same service function the page and the v1 API use, so the
 * agent sees exactly what the user sees. What could not be read is named in
 * failed_reads and is never answered as "not configured", as zero open rows
 * or as "everything is explained".
 */
export const reconciliationSummaryResource: McpResource = {
  uri: 'Accounted://reconciliation/summary',
  name: 'Reconciliation Summary',
  description:
    'Per-account reconciliation state for the active company: bank accounts (bank:<cash_account_id>) and the skattekonto, each with state (reconciled / open / stale / not_configured, or unavailable when it could not be read), unexplained_difference, open counts (proposed, unmatched_external, unmatched_ledger), last outside fetch, and the latest sign-off date. failed_reads names what could not be read, and is empty when everything was. When it is not empty the totals of open rows are null: read again before you say anything about all accounts. synced_at_unread: the time of the last fetch could not be read. Optional ?date_from=YYYY-MM-DD&date_to=YYYY-MM-DD scope the bank bridges. Read this before gnubok_get_reconciliation_status / gnubok_list_reconciliation_items to pick the account that needs work.',
  mimeType: 'application/json',
  // The account list with its bridge and open counts: GET
  // /api/v1/.../reconciliation/accounts reads it under the same scope.
  tools: ['gnubok_list_reconciliation_items'],
  read: async ({ supabase, companyId, query }) => {
    const dateFrom = query?.get('date_from') ?? undefined
    const dateTo = query?.get('date_to') ?? undefined
    if ((dateFrom && !ISO_DATE_RE.test(dateFrom)) || (dateTo && !ISO_DATE_RE.test(dateTo))) {
      throw badArgument(dateFrom && !ISO_DATE_RE.test(dateFrom) ? 'date_from' : 'date_to', 'date_from / date_to must be YYYY-MM-DD')
    }
    const { accounts, failed_reads } = await readReconciliationAccounts(supabase, companyId, {
      withStatus: true,
      windowFrom: dateFrom,
      windowTo: dateTo,
    })

    const rows = accounts.map((a) => ({
      account_key: a.account_key,
      kind: a.kind,
      name: a.name,
      account_number: a.account_number,
      currency: a.currency,
      // The status is asked for, so null is one that could not be read: how
      // many rows are open is then not known, and never zero.
      state: a.status?.state ?? 'unavailable',
      unexplained_difference: a.status?.unexplained_difference ?? null,
      open_counts: a.status?.open_counts ?? null,
      as_of: a.status?.as_of ?? null,
      synced_at: a.source.synced_at,
      ...(a.source.synced_at_unread ? { synced_at_unread: true } : {}),
      stale: a.source.stale,
      // Left out when the sign-offs could not be read: null says never signed.
      signed_off_through: a.signed_off_through,
      superseded_by: a.superseded_by,
    }))

    const live = rows.filter((r) => !r.superseded_by)
    // The list is whole only when nothing failed. The open rows of the
    // accounts that were read are then not the company's, so no sum is given.
    const whole = failed_reads.length === 0
    const openRows = (bucket: 'proposed' | 'unmatched_external' | 'unmatched_ledger') =>
      whole ? live.reduce((sum, r) => sum + (r.open_counts?.[bucket] ?? 0), 0) : null
    const totals = {
      accounts: live.length,
      reconciled: live.filter((r) => r.state === 'reconciled').length,
      open: live.filter((r) => r.state === 'open' || r.state === 'stale').length,
      not_configured: live.filter((r) => r.state === 'not_configured').length,
      unavailable: live.filter((r) => r.state === 'unavailable').length,
      proposed: openRows('proposed'),
      unmatched_external: openRows('unmatched_external'),
      unmatched_ledger: openRows('unmatched_ledger'),
    }

    // Point at the account with the most open work; proposals first since
    // they are one staged call away from done.
    const target =
      live
        .flatMap((r) => (r.open_counts && (r.state === 'open' || r.state === 'stale') ? [{ ...r, open_counts: r.open_counts }] : []))
        .sort(
          (x, y) =>
            y.open_counts.proposed - x.open_counts.proposed ||
            y.open_counts.unmatched_external +
              y.open_counts.unmatched_ledger -
              (x.open_counts.unmatched_external + x.open_counts.unmatched_ledger),
        )[0] ?? null

    return {
      generated_at: new Date().toISOString(),
      window: { from: dateFrom ?? null, to: dateTo ?? null },
      totals,
      failed_reads,
      accounts: rows,
      next: target
        ? target.open_counts.proposed > 0
          ? {
              description: `${target.name}: ${target.open_counts.proposed} föreslagna par väntar. Koppla dem, sedan bokför det som saknas.`,
              tool: 'gnubok_reconcile_match',
              args: { account_key: target.account_key, use_proposals: true, dry_run: true },
            }
          : {
              description: `${target.name}: läs raderna bakom bryggan och bokför eller koppla dem.`,
              tool: 'gnubok_list_reconciliation_items',
              args: { account_key: target.account_key },
            }
        : !whole
          ? {
              description:
                'Alla konton kunde inte läsas just nu (se failed_reads), så det går inte att säga att de är förklarade. Läs resursen igen innan du signerar.',
            }
          : {
              description:
                totals.accounts === 0
                  ? 'Inga konton med en sanning utanför bokföringen (koppla bank eller Skatteverket).'
                  : 'Alla konton är förklarade. Signera månaden med gnubok_reconcile_signoff per konto.',
              tool: totals.accounts === 0 ? undefined : 'gnubok_reconcile_signoff',
            },
    }
  },
}
