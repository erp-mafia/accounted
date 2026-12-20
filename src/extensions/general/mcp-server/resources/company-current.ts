import { filterOwedInvoices } from '@/lib/invoices/overdue'
import type { McpResource } from './types'
import { sumUsage, usageSince, USAGE_WINDOW_DAYS } from '@/lib/arkiv/usage'
import { createLogger } from '@/lib/logger'
import { countUnbookedBankTransactions } from '@/lib/transactions/unbooked'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { filterOpenDeadlines } from '@/lib/deadlines/open'
import { resolveInboxAddress } from '@/lib/documents/inbox-address'
import { dbError } from '@/lib/errors/db-error'
import { codedRefusal } from '@/lib/errors/refusal'

const log = createLogger('mcp-company-current')

/**
 * Per-company working memory for agents. Read at session start so Claude
 * knows what exists in the tenant before composing tool calls: counts,
 * active fiscal period, lock dates, voucher-series state, recent activity,
 * approaching deadlines. Mirrors the `context.md` pattern from
 * Shipper+Claude's "Agent-native Architectures" guidance.
 *
 * Read-only and per-request; no caching. Target payload <8 KB.
 */
export const companyCurrentResource: McpResource = {
  uri: 'Accounted://company/current',
  name: 'Active Company',
  description: 'Working memory for the API key default company: identity, active fiscal period, lock dates, entity counts, voucher series state, recent activity, and filing deadlines. A null count could not be read: it is not zero. For another company, call gnubok_get_agent_briefing with company_id.',
  mimeType: 'application/json',
  tools: [
    // identity, settings, the lock date and the intake address
    'gnubok_get_company_settings',
    // the active and open periods
    'gnubok_list_fiscal_periods',
    // voucher series state and the last categorization
    'gnubok_query_journal',
    'gnubok_list_deadlines',
    // the counts and the last invoice sent and bank sync
    'gnubok_list_customers',
    'gnubok_list_suppliers',
    'gnubok_list_supplier_invoices',
    'gnubok_list_invoices',
    'gnubok_list_uncategorized_transactions',
    'gnubok_list_feed_connections',
  ],
  read: async ({ supabase, companyId }) => {
    const today = todayIsoStockholm()

    const [
      companyRes,
      settingsRes,
      activePeriodRes,
      openPeriodsRes,
      customerCountRes,
      supplierCountRes,
      openInvoiceCountRes,
      openSupplierInvoiceCountRes,
      unbookedTx,
      voucherSequencesRes,
      lastCategorizationRes,
      lastInvoiceSentRes,
      lastBankSyncRes,
      upcomingDeadlinesRes,
      inboxAddress,
      // read-error-ignored: the Arkiv usage meter (read last below); nothing is booked, filed or skipped on it
      usageRes,
    ] = await Promise.all([
      supabase
        .from('companies')
        .select('id, name, org_number, entity_type, archived_at, created_at')
        .eq('id', companyId)
        .single(),

      supabase
        .from('company_settings')
        .select('pays_salaries, f_skatt, vat_registered, vat_number, moms_period, fiscal_year_start_month, accounting_method, default_voucher_series, bookkeeping_locked_through, auto_lock_period_days, invoice_prefix, next_invoice_number, invoice_default_days, is_sandbox')
        .eq('company_id', companyId)
        .maybeSingle(),

      // The fiscal period covering today: the "active" one for new entries.
      supabase
        .from('fiscal_periods')
        .select('id, name, period_start, period_end, is_closed, locked_at, closing_entry_id')
        .eq('company_id', companyId)
        .lte('period_start', today)
        .gte('period_end', today)
        .maybeSingle(),

      // All open (un-closed) periods so an agent can post into a prior open year.
      supabase
        .from('fiscal_periods')
        .select('id, name, period_start, period_end, locked_at')
        .eq('company_id', companyId)
        .eq('is_closed', false)
        .order('period_start', { ascending: false })
        .limit(5),

      supabase
        .from('customers')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId),

      supabase
        .from('suppliers')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId),

      // Open AR: what customers still owe (filterOwedInvoices). A draft is no
      // receivable yet; a part paid invoice still is.
      filterOwedInvoices(
        supabase.from('invoices').select('id', { count: 'exact', head: true }).eq('company_id', companyId),
      ),

      // Open AP: anything still pending payment.
      supabase
        .from('supplier_invoices')
        .select('id', { count: 'exact', head: true })
        .eq('company_id', companyId)
        .in('status', ['registered', 'approved', 'overdue', 'partially_paid']),

      // Bank transactions with no verifikat: the shared count
      // (lib/transactions/unbooked.ts) Accounted://attention, the period-lock
      // guard and the report data_status use. journal_entry_id IS NULL alone
      // also counted ignored, private and bulk-booked rows. A failed count is
      // null, never a made-up zero.
      countUnbookedBankTransactions(supabase, companyId).catch((err: unknown) => {
        log.warn('unbooked transaction count unavailable', {
          companyId,
          reason: err instanceof Error ? err.message : String(err),
        })
        return null
      }),

      // Voucher-series state across open fiscal periods. Scoped by company_id:
      // the table also carries user_id, but a multi-company user would otherwise
      // pull series belonging to their other tenants into this company's context
      // (cross-tenant leak flagged by PR #505 review).
      supabase
        .from('voucher_sequences')
        .select('voucher_series, last_number, fiscal_period_id, fiscal_periods!inner(name, period_start, period_end)')
        .eq('company_id', companyId)
        .order('voucher_series', { ascending: true }),

      // Recency signals: when did each surface last move?
      // 'bank_transaction' is the source_type the engine writes when a bank
      // transaction is categorized (journal_entries_source_type_check); there
      // is no 'transaction' value, so filtering on it matched nothing.
      supabase
        .from('journal_entries')
        .select('created_at')
        .eq('company_id', companyId)
        .eq('source_type', 'bank_transaction')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),

      // "Sent" lives in the delivery log, not on invoices: that table has no
      // sent timestamp at all. Both send paths write invoice_deliveries.sent_at
      // (email -> status 'sent', manual mark-as-sent -> 'marked_sent'), and the
      // invoice detail view reads the same rows for its "Skickad" date, so the
      // agent and the UI now agree. Only sent_at is selected: the rest of the
      // delivery row is recipient/message PII this resource has no use for.
      supabase
        .from('invoice_deliveries')
        .select('sent_at')
        .eq('company_id', companyId)
        .not('sent_at', 'is', null)
        .order('sent_at', { ascending: false })
        .limit(1)
        .maybeSingle(),

      supabase
        .from('bank_connections')
        .select('last_synced_at')
        .eq('company_id', companyId)
        .not('last_synced_at', 'is', null)
        .order('last_synced_at', { ascending: false })
        .limit(1)
        .maybeSingle(),

      // Scoped by company_id: the table also carries user_id (legacy single-tenant
      // design), but RLS + multi-tenant refactor added company_id and the column is
      // indexed. Multi-company users would otherwise see deadlines from all their
      // companies mixed into one company's context (cross-tenant leak flagged by
      // PR #505 review).
      // Open deadlines only (lib/deadlines/open.ts): completed and dismissed
      // rows are left out, as on /deadlines.
      filterOpenDeadlines(
        supabase
          .from('deadlines')
          .select('id, title, due_date, deadline_type, priority, status')
          .eq('company_id', companyId),
      )
        .gte('due_date', today)
        .order('due_date', { ascending: true })
        .limit(5),

      // The forwarding address: a document mailed here walks the same pipe as an upload.
      resolveInboxAddress(supabase, companyId),

      // Arkiv phase 9e: the meter, read in the same batch; shown only inside the rollout.
      // read-error-ignored: a usage meter shown to the user; nothing is booked, filed or skipped on it
      supabase.from('arkiv_usage_daily').select('activity, units').eq('company_id', companyId).gte('day', usageSince(USAGE_WINDOW_DAYS)),
    ])

    if (companyRes.error) throw dbError(companyRes.error, 'Company not found')
    if (!companyRes.data) throw codedRefusal('NOT_FOUND', 'Company not found: unknown')

    // A null recency signal is a factual claim ("this never happened") that the
    // agent acts on, so a failed read must surface as an error rather than
    // degrade into that claim. resources/read turns the throw into a JSON-RPC
    // error, same as period-active does for its period read. PGRST116 is the
    // legitimate no-rows case and stays null.
    // The same holds for the settings, the periods, the voucher series and
    // the deadlines: null or an empty list there reads as "not VAT
    // registered", "no open period", "no deadline coming", which an agent acts
    // on.
    const factReads = [
      { label: 'last categorization', error: lastCategorizationRes.error },
      { label: 'last invoice delivery', error: lastInvoiceSentRes.error },
      { label: 'last bank sync', error: lastBankSyncRes.error },
      { label: 'company settings', error: settingsRes.error },
      { label: 'active fiscal period', error: activePeriodRes.error },
      { label: 'open fiscal periods', error: openPeriodsRes.error },
      { label: 'voucher series', error: voucherSequencesRes.error },
      { label: 'upcoming deadlines', error: upcomingDeadlinesRes.error },
    ]
    for (const read of factReads) {
      if (read.error && read.error.code !== 'PGRST116') {
        throw dbError(read.error, `Failed to read ${read.label}`)
      }
    }
    // A count that could not be read is null, never a made-up zero, as the
    // unbooked count already is: "0 customers" invites a duplicate card.
    const countOrNull = (res: { count: number | null; error: { message: string } | null }, label: string): number | null => {
      if (res.error) {
        log.warn('count unavailable', { companyId, count: label, reason: res.error.message })
        return null
      }
      return res.count ?? 0
    }

    const settings = settingsRes.data
    const activePeriod = activePeriodRes.data
    const periodStatus: 'open' | 'locked' | 'closed' = activePeriod?.is_closed
      ? 'closed'
      : activePeriod?.locked_at
        ? 'locked'
        : 'open'

    type VoucherSequenceRow = {
      voucher_series: string
      last_number: number
      fiscal_period_id: string
      fiscal_periods:
        | { name?: string; period_start?: string; period_end?: string }
        | { name?: string; period_start?: string; period_end?: string }[]
        | null
    }
    const voucherSeries = (voucherSequencesRes.data ?? []).map((row: VoucherSequenceRow) => {
      const fp = Array.isArray(row.fiscal_periods) ? row.fiscal_periods[0] : row.fiscal_periods
      return {
        series: row.voucher_series,
        next_number: row.last_number + 1,
        fiscal_period_id: row.fiscal_period_id,
        fiscal_period_name: fp?.name ?? null,
        period_start: fp?.period_start ?? null,
        period_end: fp?.period_end ?? null,
      }
    })

    return {
      company: companyRes.data,
      settings: settings ?? null,
      base_currency: 'SEK',
      fiscal: {
        active_period: activePeriod
          ? {
              id: activePeriod.id,
              name: activePeriod.name,
              period_start: activePeriod.period_start,
              period_end: activePeriod.period_end,
              status: periodStatus,
              locked_at: activePeriod.locked_at,
              has_closing_entry: !!activePeriod.closing_entry_id,
            }
          : null,
        company_lock_date: settings?.bookkeeping_locked_through ?? null,
        open_periods: openPeriodsRes.data ?? [],
      },
      counts: {
        customers: countOrNull(customerCountRes, 'customers'),
        suppliers: countOrNull(supplierCountRes, 'suppliers'),
        open_invoices: countOrNull(openInvoiceCountRes, 'open_invoices'),
        open_supplier_invoices: countOrNull(openSupplierInvoiceCountRes, 'open_supplier_invoices'),
        uncategorized_transactions: unbookedTx?.total ?? null,
      },
      voucher_series: voucherSeries,
      recent: {
        last_categorization_at: lastCategorizationRes.data?.created_at ?? null,
        last_invoice_sent_at: lastInvoiceSentRes.data?.sent_at ?? null,
        last_bank_sync_at: lastBankSyncRes.data?.last_synced_at ?? null,
      },
      upcoming_deadlines: upcomingDeadlinesRes.data ?? [],
      intake: { email: inboxAddress },
      arkiv_usage_365d: sumUsage((usageRes.data ?? []) as Array<{ activity: string; units: number }>, usageSince(USAGE_WINDOW_DAYS), USAGE_WINDOW_DAYS),
    }
  },
}
