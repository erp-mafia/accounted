import type { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/invariants/uuid'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/**
 * Which companies a scheduled job may start something new for: the live ones.
 *
 * Deleting a company archives it (companies.archived_at). Its members are told
 * it is gone and no page shows it, but its rows stay, and a job runs as the
 * service role, where RLS does not hide them. So a job that sends, books,
 * stages, fetches or asks the AI model for a company leaves the archived ones
 * out of its work list. Nothing is marked: a company taken back from the
 * archive is in the list again at the next run.
 *
 * Not every job asks. One that follows what is already under way goes on: a
 * payment at the bank, a filing that waits for its receipt, a consent to end,
 * a retention or integrity duty, the clean-up of a job's own leftovers.
 *
 * Work lists chosen inside the database hold the same rule in SQL (reading
 * documents, the document job queue and the completion of imported invoice
 * rows, migration 20261220190500): keep them alike. The functions are listed
 * in scripts/checks/one-definition/sweep-live-companies.mjs.
 */

/**
 * The rows of live companies only. The read embeds the company with
 * `companies!inner(archived_at)`: without the inner join the filter would
 * empty the embedded company and keep the row. In the query rather than after
 * it, so archived companies never fill a limited batch.
 */
export function ofLiveCompanies<Query extends { is(column: string, value: null): unknown }>(query: Query): Query {
  return query.is('companies.archived_at', null) as Query
}

/**
 * The ids among `companyIds` whose company is live, for a work list that is
 * not one read of a table with a company (a rollout list, distinct ids), in
 * the order they were asked for: a job that rotates its list needs a fixed one.
 * Throws when the read fails: "could not check" is not "live".
 */
export async function liveCompanyIds(supabase: SupabaseClient, companyIds: readonly string[]): Promise<Set<string>> {
  const asked = [...new Set(companyIds.filter(isUuid))]
  const { data, error } = await readInSlices<{ id: string }>(asked, (slice) =>
    supabase.from('companies').select('id').in('id', slice).is('archived_at', null),
  )
  if (error) throw new Error(`live companies read failed: ${error.message}`)
  const live = new Set(data.map((row) => row.id))
  return new Set(asked.filter((id) => live.has(id)))
}
