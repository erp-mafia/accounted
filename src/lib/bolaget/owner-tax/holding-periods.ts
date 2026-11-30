/**
 * When in the year before the inkomstår the owner held each share they hold
 * at its end, from the aktiebok: IL 57:16 a counts only the pay paid while
 * a share was owned toward the lönebaserat utrymme of that share.
 *
 * Each share number held on 31 December is traced back through the year's
 * entries to the one that gave it to the owner:
 *
 *   - bildande, nyemission or a transfer (köp, byte, apport, annat): held
 *     from the day of the entry (its occurred_on when earlier);
 *   - a transfer by gåva, arv, testamente or bodelning: the receiver takes
 *     over the giver's situation in the computation of årets gränsbelopp
 *     (57:11 sista stycket), so the trace goes on with the giver;
 *   - an ingående innehav, a fondemission or an omvandling: no new holding,
 *     held all year;
 *   - no entry in the year: held all year.
 *
 * A split or sammanläggning in the year renumbers every share, so the trace
 * stops there: the shares not traced by then count as held all year, and
 * `renumbered` says so. Pure: no I/O.
 */
import { compareEvents, voidedEventIds } from '../register-state'
import type { HoldingRange, ShareEvent, TransferReason } from '../types'

/** Entries that start a new holding for the receiver. */
const ACQUIRING_KINDS = new Set(['bildande', 'nyemission', 'overlatelse'])
/** Entries that give the holder shares without a new holding. */
const CONTINUING_KINDS = new Set(['ingaende', 'fondemission', 'omvandling'])
/** Entries that renumber every share. */
const RENUMBER_KINDS = new Set(['split', 'sammanlaggning'])
/** Transfers where the receiver takes over the giver's situation (IL 57:11 sista stycket). */
const CONTINUITY_REASONS: readonly TransferReason[] = ['gava', 'arv', 'testamente', 'bodelning']

export interface HoldingPeriod {
  /** Shares held from `from` to the end of the year. */
  shares: number
  /** The first day of the year the shares were held: 1 January when held all year. */
  from: string
}

export interface HoldingPeriods {
  /** One period per first day, earliest first. */
  periods: HoldingPeriod[]
  /** A split or sammanläggning in the year stopped the trace. */
  renumbered: boolean
}

interface Piece {
  start: number
  end: number
  party: string
}

function overlap(p: Piece, start: number, end: number): number {
  return p.start <= end && start <= p.end ? Math.min(p.end, end) - Math.max(p.start, start) + 1 : 0
}

/** The piece without [start, end], and the part inside it. */
function cut(p: Piece, start: number, end: number): { outside: Piece[]; inside: Piece | null } {
  if (overlap(p, start, end) === 0) return { outside: [p], inside: null }
  const outside: Piece[] = []
  if (p.start < start) outside.push({ ...p, end: start - 1 })
  if (p.end > end) outside.push({ ...p, start: end + 1 })
  return { outside, inside: { ...p, start: Math.max(p.start, start), end: Math.min(p.end, end) } }
}

/**
 * The periods of the shares `held` by `partyId` at the end of `year`
 * (`held` is their ranges in the aktiebok replayed to 31 December).
 */
export function holdingPeriodsInYear(args: {
  partyId: string
  held: readonly Pick<HoldingRange, 'range_start' | 'range_end'>[]
  events: readonly ShareEvent[]
  year: number
}): HoldingPeriods {
  const yearStart = `${args.year}-01-01`
  const yearEnd = `${args.year}-12-31`
  const voided = voidedEventIds(args.events)
  const inYear = args.events
    .filter((e) => e.kind !== 'rattelse' && !voided.has(e.id) && e.event_date >= yearStart && e.event_date <= yearEnd)
    .sort(compareEvents)
    .reverse()

  const byFrom = new Map<string, number>()
  const add = (from: string, n: number) => byFrom.set(from, (byFrom.get(from) ?? 0) + n)
  let open: Piece[] = args.held.map((r) => ({ start: r.range_start, end: r.range_end, party: args.partyId }))
  let renumbered = false

  for (const e of inYear) {
    if (open.length === 0) break
    if (RENUMBER_KINDS.has(e.kind)) {
      renumbered = true
      break
    }
    if (e.range_start === null || e.range_end === null || !e.to_party_id) continue
    if (!ACQUIRING_KINDS.has(e.kind) && !CONTINUING_KINDS.has(e.kind)) continue
    const next: Piece[] = []
    for (const piece of open) {
      if (piece.party !== e.to_party_id) {
        next.push(piece)
        continue
      }
      const { outside, inside } = cut(piece, e.range_start, e.range_end)
      next.push(...outside)
      if (!inside) continue
      const n = inside.end - inside.start + 1
      if (CONTINUING_KINDS.has(e.kind)) {
        add(yearStart, n)
      } else if (e.kind === 'overlatelse' && e.from_party_id && e.transfer_reason && CONTINUITY_REASONS.includes(e.transfer_reason)) {
        next.push({ ...inside, party: e.from_party_id })
      } else {
        const day = e.occurred_on && e.occurred_on < e.event_date ? e.occurred_on : e.event_date
        add(day > yearStart ? day : yearStart, n)
      }
    }
    open = next
  }
  for (const piece of open) add(yearStart, piece.end - piece.start + 1)

  return {
    periods: [...byFrom.entries()].map(([from, shares]) => ({ shares, from })).sort((a, b) => a.from.localeCompare(b.from)),
    renumbered,
  }
}
