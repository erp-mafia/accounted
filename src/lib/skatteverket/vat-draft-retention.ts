/**
 * How long Skatteverket keeps a momsdeklaration draft in Eget utrymme.
 *
 * Tjänstebeskrivning API för Momsdeklaration, dokumentversion 1.6, 2.2: "När
 * ett deklarationsutkast har lästs in till Eget utrymme kommer det att tas
 * bort efter 30 dagar från den tidpunkt då det lästes in om ingen under den
 * tiden arbetat med deklarationsutkastet eller skrivit under det." (It was 60
 * days until dokumentversion 1.3: "Ändrat antal dagar utkast sparas från 60
 * till 30".)
 *
 * Past the limit a draft may be gone, not must: someone may have worked on it
 * in the e-tjänst. Only Skatteverket's own answer (GET /utkast, 404) says it
 * is gone, so this only says when to ask, and which day to name to whoever
 * still has it to sign.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'

export const VAT_DRAFT_RETENTION_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * True when a draft locked at `lockedAt` (ISO 8601) has waited longer than
 * Skatteverket keeps a draft nobody works on. False for a missing or
 * unreadable time.
 */
export function vatDraftPastRetention(lockedAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!lockedAt) return false
  const at = Date.parse(lockedAt)
  if (Number.isNaN(at)) return false
  return now.getTime() - at > VAT_DRAFT_RETENTION_DAYS * DAY_MS
}

/**
 * The Swedish calendar day (YYYY-MM-DD) Skatteverket deletes a draft locked at
 * `lockedAt` (ISO 8601) when nobody signs it. Null for a missing or
 * unreadable time.
 */
export function vatDraftDeletionDay(lockedAt: string | null | undefined): string | null {
  const at = lockedAt ? Date.parse(lockedAt) : Number.NaN
  return Number.isNaN(at) ? null : todayIsoStockholm(new Date(at + VAT_DRAFT_RETENTION_DAYS * DAY_MS))
}
