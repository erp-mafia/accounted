import type { SupabaseClient } from '@supabase/supabase-js'
import { OPEN_EXPENSE_REPORT_STATUSES } from '@/lib/documents/expense-report-hold'

export interface DashboardNavFlags {
  /** An active WooCommerce/Shopify/Nyehandel/Zettle connection or already-imported webshop orders. */
  hasWebshop: boolean
  /** Existing mileage trips (created via UI, API or MCP). */
  hasMileageTrips: boolean
  /**
   * Existing expense claims (utlägg). Gates the Utlägg nav row the same way
   * trips gate Körjournal: the entry point for a new utlägg is the Underlag
   * pane ("Vem betalade?"), so the page only earns a rail row once there is
   * something on it (a person to pay out).
   */
  hasExpenseClaims: boolean
  /**
   * A POS connection, live or ended (lib/pos-sales). Gates the Kassarapporter
   * row: days fetched from a since-disconnected venue stay reachable.
   */
  hasPosSales: boolean
  /**
   * A spend connection, live or ended (lib/spend). Gates the Kortköp row:
   * expenses received from a since-disconnected platform stay reachable. A
   * connection still at the provider's consent page does not count.
   */
  hasSpend: boolean
}

const FALLBACK_CODES = new Set(['PGRST202', '42883', '42501'])

/**
 * The two booleans that gate the Webshop and Körjournal nav rows, in one
 * round trip via get_dashboard_nav_flags() (migration 20260826120000).
 *
 * Fallback to the four limit-1 probes the layout ran before the RPC when
 * the function is not deployed yet (self-hosted instance not migrated, or
 * the deploy-ordering window before the branching merge applies the
 * migration) or EXECUTE is not granted: mirrors the load-bearing fallback
 * in lib/company/context.ts. Any other error degrades to (false, false):
 * these flags only hide nav rows, they are never load-bearing.
 */
export async function getDashboardNavFlags(
  supabase: SupabaseClient,
  companyId: string,
): Promise<DashboardNavFlags> {
  // The expense probe runs beside the RPC rather than inside it: extending
  // get_dashboard_nav_flags would need a migration for one limit-1 read, and
  // the two waves overlap so the layout pays no extra round trip.
  const [rpc, expenseClaims, posSales, spend] = await Promise.all([
    supabase.rpc('get_dashboard_nav_flags', { p_company_id: companyId }),
    probeExpenseClaims(supabase, companyId),
    probePosConnections(supabase, companyId),
    probeSpendConnections(supabase, companyId),
  ])
  if (!rpc.error) {
    const row = (Array.isArray(rpc.data) ? rpc.data[0] : rpc.data) as
      | { has_webshop?: boolean | null; has_mileage_trips?: boolean | null }
      | null
      | undefined
    return {
      hasWebshop: row?.has_webshop === true,
      hasMileageTrips: row?.has_mileage_trips === true,
      hasExpenseClaims: expenseClaims,
      hasPosSales: posSales,
      hasSpend: spend,
    }
  }
  if (!FALLBACK_CODES.has(rpc.error.code ?? '')) {
    return { hasWebshop: false, hasMileageTrips: false, hasExpenseClaims: expenseClaims, hasPosSales: posSales, hasSpend: spend }
  }
  return { ...(await getDashboardNavFlagsViaProbes(supabase, companyId)), hasExpenseClaims: expenseClaims, hasPosSales: posSales, hasSpend: spend }
}

async function probePosConnections(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('pos_connections')
    .select('id')
    .eq('company_id', companyId)
    .limit(1)
  // A failed probe (or a database without the table yet) hides the row; the page works regardless.
  return !error && (data?.length ?? 0) > 0
}

async function probeSpendConnections(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('spend_connections')
    .select('id')
    .eq('company_id', companyId)
    .neq('status', 'connecting')
    .limit(1)
  // A failed probe (or a database without the table yet) hides the row; the page works regardless.
  return !error && (data?.length ?? 0) > 0
}

/**
 * Whether the company has anything on the Utlägg page: a registered claim,
 * or an expense an employee reported through their own login that waits for
 * a decision there (the first utlägg of a company can arrive that way).
 */
async function probeExpenseClaims(supabase: SupabaseClient, companyId: string): Promise<boolean> {
  const [claims, reports] = await Promise.all([
    supabase.from('expense_claims').select('id').eq('company_id', companyId).limit(1),
    supabase
      .from('employee_expense_reports')
      .select('id')
      .eq('company_id', companyId)
      .in('status', [...OPEN_EXPENSE_REPORT_STATUSES])
      .limit(1),
  ])
  // A failed probe (or a database without the table yet) counts for nothing; the page and API work regardless.
  const found = (probe: { data: unknown[] | null; error: unknown }) => !probe.error && (probe.data?.length ?? 0) > 0
  return found(claims) || found(reports)
}

/** The pre-RPC implementation, kept verbatim as the fallback. */
export async function getDashboardNavFlagsViaProbes(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Omit<DashboardNavFlags, 'hasExpenseClaims' | 'hasPosSales' | 'hasSpend'>> {
  const [woo, shopify, nyehandel, zettle, orders, trips] = await Promise.all([
    supabase.from('woocommerce_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1),
    supabase.from('shopify_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1),
    supabase.from('nyehandel_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1),
    supabase.from('zettle_connections').select('id').eq('company_id', companyId).eq('status', 'active').limit(1),
    supabase.from('webshop_orders').select('id').eq('company_id', companyId).limit(1),
    supabase.from('mileage_trips').select('id').eq('company_id', companyId).limit(1),
  ])
  return {
    hasWebshop:
      (woo.data?.length ?? 0) > 0 ||
      (shopify.data?.length ?? 0) > 0 ||
      (nyehandel.data?.length ?? 0) > 0 ||
      (zettle.data?.length ?? 0) > 0 ||
      (orders.data?.length ?? 0) > 0,
    hasMileageTrips: (trips.data?.length ?? 0) > 0,
  }
}
