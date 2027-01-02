import { addDaysIso, stockholmWallTimeToUtc } from '@/lib/dates/iso'

/**
 * The verifikat list's Skapad filter: the Swedish calendar days a verifikat
 * was created on (created_at, an instant), as the instants that bound them.
 * From is the first instant of its day in Stockholm; Till is the first
 * instant after its day, compared with less-than, so a verifikat created at
 * 23:59 on the Till day is in and one at 00:00 the next day is out, summer
 * and winter alike.
 */
export function createdAtBounds(
  createdFrom: string | null | undefined,
  createdTo: string | null | undefined,
): { from: string | null; before: string | null } {
  return {
    from: createdFrom ? stockholmWallTimeToUtc(createdFrom, '00:00').toISOString() : null,
    before: createdTo ? stockholmWallTimeToUtc(addDaysIso(createdTo, 1), '00:00').toISOString() : null,
  }
}
