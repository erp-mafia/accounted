import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

/**
 * The körjournal trips behind a milersättning verifikat (BFL 5 kap 7 §,
 * hänvisning till underlag): booking the körjournal (bookMileagePeriod) stamps
 * each trip it books with the verifikat's id, and the database keeps a booked
 * trip frozen while the verifikat stands
 * (enforce_booked_mileage_trip_immutability). A draft trip backs nothing, and
 * neither does another company's.
 *
 * Returns how many booked trips point at each of the given verifikat; one with
 * none is absent. The ids travel in the URL: pass at most one `.in()` slice.
 * Paged: a year's körjournal booked at once can pass the 1,000 rows one read
 * returns, and a capped read could hide another asked verifikat's trips.
 * Throws the first read error.
 *
 * The SQL mirror is the körjournal arm of verifikat_without_documents,
 * list_verifikat_missing_underlag and transactions_without_documents
 * (migration 20261224024500): every surface reaches the same verdict.
 */
export async function bookedTripCounts(
  supabase: SupabaseDataClient,
  companyId: string,
  journalEntryIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (journalEntryIds.length === 0) return counts
  const asked = new Set(journalEntryIds)
  const trips = await fetchAllRows<{ journal_entry_id: string | null }>(({ from, to }) =>
    supabase
      .from('mileage_trips')
      .select('id, journal_entry_id')
      .eq('company_id', companyId)
      .eq('status', 'booked')
      .in('journal_entry_id', [...asked])
      .order('id', { ascending: true })
      .range(from, to),
  )
  for (const { journal_entry_id: id } of trips) {
    if (id && asked.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}
