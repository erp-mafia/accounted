/**
 * Skatteverket's answer to "Hämta inlämnade uppgifter" (API Momsdeklaration,
 * GET /inlamnat/{redovisare}/{redovisningsperiod}), and whether it settles a
 * momsdeklaration this app locked for signing.
 *
 * The answer is a LIST of every filing for the period: "Returnerar alla
 * inlämnade uppgifter för angivna parametrar" (Tjänstebeskrivning API för
 * Momsdeklaration 1.6, 4.1.1), RAML 1.0.25 types/responses/200_inlamnatGET.raml
 * "type: array", each item with kvittensnummer, redovisningsperiod,
 * redovisare, inlamnadTidpunkt, inlamnadAv and momsuppgift. A period filed
 * and later corrected has two. Read as one object it gave no kvittensnummer
 * and no time, and any answer at all counted as the locked declaration's
 * signature: a correction locked over a period already on file was shown,
 * recorded and mailed as filed before anyone signed it, because the answer
 * carried the earlier filing.
 *
 * So a locked declaration counts as signed only by a filing made after the
 * lock (vatFilingAfterLock): one whose kvittensnummer ("Unik identifierare för
 * en underskriven momsdeklaration", 4.1.1.2) was not on file when the lock was
 * taken (the lock step reads the list then and stores it as
 * `kvittenserAtLock`), or, for a lock stored without that list, one filed after
 * the lock time. The kvittensnummer decides when it can: the time format is
 * documented as RFC 3339 with Z (4.1.1.2, "ÅÅÅÅ-MM-DDTHH:MM:SSZ") while the
 * RAML example has no zone ("2025-05-08T11:06:25.721357"). A time without a
 * zone is read as Swedish wall-clock time (skvInstant), the earlier of the two
 * readings, so an earlier filing is never taken for a later one.
 *
 * Pure and free of server-only imports: the kvittens cron, the Moms page's
 * /declaration/submitted route and SkatteverketPanel read the answer here, so
 * they cannot disagree about which filing it holds.
 */
import { stockholmWallTimeToUtc } from '@/lib/dates/iso'

/** One filing Skatteverket has on record for the period. */
export interface VatFiling {
  /** Skatteverket's kvittensnummer for the signed declaration; null when the answer carries none. */
  kvittensnummer: string | null
  /** When it was filed (signed), an ISO 8601 instant; null when the answer carries no readable time. */
  filedAt: string | null
}

/** What the lock step stored about a declaration it locked for signing. */
export interface VatLock {
  /** When the declaration was locked, an ISO 8601 instant; null when the state carries no time. */
  lockedAt: string | null
  /**
   * The kvittensnummer Skatteverket had on file for the period when the lock
   * was taken; null when they were not read (a lock stored before this was
   * recorded, or the read failed).
   */
  kvittenserAtLock: string[] | null
}

const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i
const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/

/**
 * A Skatteverket timestamp as an ISO 8601 instant, or null when unreadable. A
 * time with Z or an offset is the instant it names; a time without a zone is
 * Swedish wall-clock time (Europe/Stockholm).
 */
export function skvInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (ZONED.test(text)) {
    const ms = Date.parse(text)
    return Number.isNaN(ms) ? null : new Date(ms).toISOString()
  }
  const wall = WALL_CLOCK.exec(text)
  if (!wall) return null
  const [, year, month, day, hours, minutes, seconds = '0', fraction = ''] = wall
  const date = `${year}-${month}-${day}`
  // Date.UTC rolls an impossible date over (2026-02-30 is 2 March): refuse it.
  if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return null
  if (Number(hours) > 23 || Number(minutes) > 59 || Number(seconds) > 59) return null
  const base = stockholmWallTimeToUtc(date, `${hours}:${minutes}`).getTime()
  const millis = Number(seconds) * 1000 + Number(`${fraction}000`.slice(0, 3))
  return new Date(base + millis).toISOString()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readFiling(item: Record<string, unknown>): VatFiling {
  const kvittensnummer =
    typeof item.kvittensnummer === 'string' && item.kvittensnummer.trim() !== '' ? item.kvittensnummer.trim() : null
  // `tidpunkt` is the name this app once assumed for the time; Skatteverket's is inlamnadTidpunkt.
  return { kvittensnummer, filedAt: skvInstant(item.inlamnadTidpunkt) ?? skvInstant(item.tidpunkt) }
}

/**
 * Every filing in an /inlamnat answer, newest first (a filing without a time
 * last). Takes the RAML list, and also one object (the shape this app once
 * read) or the multi-read envelope `{ content: [...] }`. Null and anything
 * unreadable give none.
 */
export function readVatFilings(body: unknown): VatFiling[] {
  const items = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.content)
      ? body.content
      : isRecord(body)
        ? [body]
        : []
  const filings = items.filter(isRecord).map(readFiling)
  return filings
    .map((filing, index) => ({ filing, index, at: filing.filedAt ? Date.parse(filing.filedAt) : null }))
    .sort((a, b) => {
      if (a.at === null || b.at === null) return a.at === b.at ? a.index - b.index : a.at === null ? 1 : -1
      return b.at - a.at || a.index - b.index
    })
    .map(({ filing }) => filing)
}

/**
 * A submission state as the skatteverket extension stores it in extension_data
 * (`submission_<YYYYMM>`, `agi_submission_<YYYYMM>`): an object, as JSON text.
 * Null when it cannot be read.
 */
export function readStoredSubmission(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw)
      return isRecord(parsed) ? parsed : null
    } catch {
      // Not JSON: a state that cannot be read holds no lock.
      return null
    }
  }
  return isRecord(raw) ? raw : null
}

/**
 * The lock a stored submission state (`submission_<YYYYMM>`) holds, or null
 * when the state is not a declaration locked for signing. A lock stored
 * without `lockedAt` (written before it was recorded) takes the state's
 * `updatedAt`, which the lock step set at the same moment.
 */
export function vatLockOf(raw: unknown): VatLock | null {
  const state = readStoredSubmission(raw)
  if (state?.status !== 'draft_locked') return null
  const lockedAt = skvInstant(state.lockedAt) ?? skvInstant(state.updatedAt)
  const kvittenser = state.kvittenserAtLock
  const kvittenserAtLock =
    Array.isArray(kvittenser) && kvittenser.every((k) => typeof k === 'string') ? (kvittenser as string[]) : null
  return { lockedAt, kvittenserAtLock }
}

/** Skatteverket had a filing of the period when it was locked: what waits for its signature corrects that one. */
export function vatLockCorrectsFiling(lock: VatLock): boolean {
  return (lock.kvittenserAtLock?.length ?? 0) > 0
}

/**
 * The newest filing that was made after the lock, or null when Skatteverket
 * only has filings it already had when the declaration was locked (the
 * locked declaration is not signed yet). A filing whose kvittensnummer was on
 * file at the lock never counts, whatever its time says. A lock with neither
 * a time nor the list cannot be told apart from an earlier filing, so any
 * filing counts for it, as every filing did before the lock was recorded.
 */
export function vatFilingAfterLock(filings: readonly VatFiling[], lock: VatLock): VatFiling | null {
  const known = lock.kvittenserAtLock ? new Set(lock.kvittenserAtLock) : null
  const lockedAt = lock.lockedAt ? Date.parse(lock.lockedAt) : Number.NaN
  if (!known && Number.isNaN(lockedAt)) return filings[0] ?? null
  for (const filing of filings) {
    if (known && filing.kvittensnummer !== null) {
      if (!known.has(filing.kvittensnummer)) return filing
      continue
    }
    if (filing.filedAt !== null && !Number.isNaN(lockedAt) && Date.parse(filing.filedAt) > lockedAt) return filing
  }
  return null
}
