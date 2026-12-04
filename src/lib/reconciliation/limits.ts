/**
 * Size limits shared by every door that settles ONE bank row against several
 * documents. Pure constants: the API schemas import them, and those reach
 * client bundles.
 */
import { MAX_ROWS_PER_REQUEST } from '@/lib/lists/collect-pages'

/**
 * Most verifikat one bank row can be split across (the reconciliation 1:N
 * link and the transactions-page link), and most invoices one bank row can
 * pay in a batch match. The largest such row is a ROT/RUT payout:
 * Skatteverket pays every beslut of the day in one transfer, one invoice per
 * buyer, and a begäran filed in another system is settled here invoice by
 * invoice on 1510. 200, sized to one payout of 138 verifikat (crm#1144),
 * refused three bundled begäran of up to 100 ärenden each (crm#1297).
 *
 * The cap is what one verifikat can carry and still be read whole. A batch
 * match books up to two lines per invoice (1510 or 2440, plus an öre or
 * kursdifferens line) and one bank line, and the rättelse preview and the
 * reconciliation read a verifikat's lines in one select, which PostgREST cuts
 * at MAX_ROWS_PER_REQUEST without an error. 499 invoices make at most 999
 * lines.
 *
 * The reconciliation view pages at MAX_ITEMS_LIMIT, below this, so it never
 * offers a selection the server refuses. The per-invoice events after the
 * RPC take about 70 ms each, so the routes that commit a batch export a
 * maxDuration above the 60 s platform default.
 */
export const MAX_BANK_ROW_SPLIT = Math.floor((MAX_ROWS_PER_REQUEST - 1) / 2)

/**
 * Most bank rows one confirm-suggestions request names (the matcher's
 * persisted verifikat proposals, confirmed in bulk): each is revalidated one
 * after the other, so the route's time budget bounds it. A caller with more
 * sends them in parts.
 */
export const MAX_CONFIRM_SUGGESTION_IDS = 500

/**
 * Most ROT/RUT begäran one bank row can carry beside the invoices of a batch
 * match: a Bankgirot deposit with the customers' payments and Skatteverket's
 * payout of the beslut it decided that day (MatchBatchSchema.rot_rut_payouts,
 * match_batch_allocate's p_payout_lines, which refuses more).
 */
export const MAX_BATCH_ROT_RUT_PAYOUTS = 10

/**
 * Most lines one begäran's payout books in a batch match's samlingsverifikat
 * (its 1513, öre and, under kontantmetoden, one försäljning and moms line per
 * invoice and rate): match_batch_allocate refuses more per begäran
 * (BATCH_ROT_RUT_TOO_MANY_LINES), and the planner refuses it on the dry run.
 */
export const MAX_BATCH_ROT_RUT_PAYOUT_LINES = 200

/**
 * Most pairs one links request names (the dashboard, v1 and MCP doors), and
 * most links one staged reconciliation_match built from the proposals holds
 * (lib/reconciliation/approval-batch.ts). An approval links its pairs one
 * after another inside one request, which the platform stops at the route's
 * maxDuration: an approval cut off there linked the first pairs and left the
 * rest, so a batch must be one the approval finishes.
 */
export const MAX_LINK_REQUEST_PAIRS = 200

/**
 * Most verifikat ids one links request may name across all its pairs: the
 * bound that 200 pairs of at most 50 verifikat gave before the split cap
 * rose, kept so a larger split does not make the whole request, and the
 * stage-time dry run of it, larger too.
 */
export const MAX_LINK_REQUEST_ENTRIES = 10_000

/**
 * Ids per PostgREST `.in()` read on these paths: a split of
 * MAX_BANK_ROW_SPLIT verifikat is read in slices of this size. Defined beside
 * the slice loop in lib/supabase/read-in-slices.ts, its one home.
 */
export { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
