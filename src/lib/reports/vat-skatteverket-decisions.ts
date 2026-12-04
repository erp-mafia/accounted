/**
 * Skatteverket's beslut on momsdeklarationer, as the Skatteverket connection
 * read them (vat_skatteverket_decisions), and what they say about where a
 * helårsmoms period starts.
 *
 * A redovisningsperiod is Skatteverket's name for a period: its last month,
 * YYYYMM. A month, a quarter and a helårsmoms period share the format, so a
 * stored decision says that the period ending in that month was declared and
 * decided on its own, not how long that period was.
 *
 * Why the decisions are kept. A change of redovisningsperiod to a
 * beskattningsår applies after the end of the beskattningsår in which
 * Skatteverket was told (SFL 26 kap. 16 §), so a company that moves from
 * kvartalsmoms to helårsmoms declares that räkenskapsår in quarters, and the
 * period that ends with it covers only the months after the last quarter. The
 * books cannot tell such a year from a helårsmoms year; Skatteverket's
 * decisions can. Placed over the whole räkenskapsår, the period counted the
 * quarters already declared a second time.
 *
 * Only the server writes a decision, with the service role, after a read of
 * Skatteverket's /beslutat (extensions/general/skatteverket/lib/
 * declaration-status.ts). A browser session reads its company's decisions and
 * has no INSERT, so no row can claim a beslut Skatteverket did not give. Only
 * the decided net and the time of the beslut are kept, never the body: for an
 * enskild firma its redovisare is the owner's personnummer.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { HelarsmomsDecisions } from '@/types'
import { createLogger } from '@/lib/logger'

const log = createLogger('reports/vat-skatteverket-decisions')

/** One stored beslut: the period it decided and the net decided for it. */
export interface VatDecision {
  /** YYYYMM: the last month of the decided period. */
  redovisningsperiod: string
  /**
   * Ruta 49 as decided (momsuppgift.summaMoms), whole kronor, positive att
   * betala and negative att återfå; null when the beslut carried none.
   */
  summaMoms: number | null
}

/** YYYYMM, the only shape Skatteverket names a redovisningsperiod in. */
const REDOVISNINGSPERIOD = /^(19|20)\d{2}(0[1-9]|1[0-2])$/

/**
 * What a /beslutat body says, read without trusting its shape: Skatteverket's
 * answer is passed on as it came everywhere else. The net is momsuppgift
 * .summaMoms, the field the declaration files ruta 49 in; anything but a whole
 * number of kronor reads as no amount, and a decision without one never moves
 * a period. The time is beslutadTidpunkt.
 */
export function readVatDecisionBody(body: unknown): { summaMoms: number | null; decidedAt: string | null } {
  const record = isRecord(body) ? body : {}
  const momsuppgift = isRecord(record.momsuppgift) ? record.momsuppgift : {}
  const raw = momsuppgift.summaMoms
  const amount = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
  const decidedAt =
    typeof record.beslutadTidpunkt === 'string' && !Number.isNaN(Date.parse(record.beslutadTidpunkt))
      ? record.beslutadTidpunkt
      : null
  return { summaMoms: Number.isSafeInteger(amount) ? amount + 0 : null, decidedAt }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Keep Skatteverket's beslut for one period, as the connection read it. The
 * newest read replaces the stored one: an omprövning changes the decision.
 * `service` is a service-role client; the table has no write grant for a
 * browser session.
 */
export async function recordVatDecision(
  service: SupabaseClient,
  companyId: string,
  redovisningsperiod: string,
  body: unknown,
  fetchedAt: Date = new Date(),
): Promise<void> {
  if (!REDOVISNINGSPERIOD.test(redovisningsperiod)) {
    throw new Error(`Not a redovisningsperiod: "${redovisningsperiod}"`)
  }
  const { summaMoms, decidedAt } = readVatDecisionBody(body)
  const { error } = await service.from('vat_skatteverket_decisions').upsert(
    {
      company_id: companyId,
      redovisningsperiod,
      summa_moms: summaMoms,
      decided_at: decidedAt,
      fetched_at: fetchedAt.toISOString(),
    },
    { onConflict: 'company_id,redovisningsperiod' },
  )
  if (error) throw new Error(`vat_skatteverket_decisions write failed: ${error.message}`)
}

/**
 * The stored decisions for the periods ending from `from` through `to`
 * (YYYYMM), oldest first: at most the months of one räkenskapsår, so one
 * page. A database the migration has not reached yet (the app deploys on
 * merge, the migrations follow) has none to give.
 */
export async function readVatDecisions(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string,
): Promise<VatDecision[]> {
  const { data, error } = await supabase
    .from('vat_skatteverket_decisions')
    .select('redovisningsperiod, summa_moms')
    .eq('company_id', companyId)
    .gte('redovisningsperiod', from)
    .lte('redovisningsperiod', to)
    .order('redovisningsperiod', { ascending: true })
  if (error) {
    if (error.code === 'PGRST205' || error.code === '42P01') {
      log.warn('vat_skatteverket_decisions is not deployed yet: no decision is read', { companyId })
      return []
    }
    throw new Error(`vat_skatteverket_decisions read failed: ${error.message}`)
  }
  const rows = (data ?? []) as Array<{ redovisningsperiod?: unknown; summa_moms?: number | string | null }>
  return rows.flatMap((row) => {
    const period = row.redovisningsperiod
    if (typeof period !== 'string' || !REDOVISNINGSPERIOD.test(period)) return []
    const amount = row.summa_moms === null || row.summa_moms === undefined ? null : Number(row.summa_moms)
    return [{ redovisningsperiod: period, summaMoms: amount !== null && Number.isSafeInteger(amount) ? amount : null }]
  })
}

/** YYYYMM of an ISO date. */
export function redovisningsperiodOf(isoDate: string): string {
  return `${isoDate.slice(0, 4)}${isoDate.slice(5, 7)}`
}

/** The first day after the period ending in `redovisningsperiod`. */
function firstDayAfter(redovisningsperiod: string): string {
  const year = Number(redovisningsperiod.slice(0, 4))
  const month = Number(redovisningsperiod.slice(4, 6))
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`
}

/**
 * Where Skatteverket's decisions say a helårsmoms period of the räkenskapsår
 * `year` would start, before the amount check: after the last period decided
 * on its own inside the räkenskapsår, that is one ending in a month of it
 * other than its last. Null when there is none: the period is the whole
 * räkenskapsår, as for every year without a switch.
 *
 * The decision for the period ending with the räkenskapsår comes along, as
 * the amount to check: resolvePeriodDates starts the period on
 * `remainderStart` only when it equals the books' net from there.
 */
export function yearAfterDecidedPeriods(
  year: { period_start: string; period_end: string },
  decisions: readonly VatDecision[],
): Omit<HelarsmomsDecisions, 'applied' | 'fiscalYearStart' | 'remainderNet'> | null {
  const first = redovisningsperiodOf(year.period_start)
  const last = redovisningsperiodOf(year.period_end)
  let lastDecided: string | null = null
  for (const decision of decisions) {
    const period = decision.redovisningsperiod
    if (period < first || period >= last) continue
    if (lastDecided === null || period > lastDecided) lastDecided = period
  }
  if (lastDecided === null) return null
  const yearEnd = decisions.find((decision) => decision.redovisningsperiod === last)
  return {
    lastDecidedPeriod: lastDecided,
    remainderStart: firstDayAfter(lastDecided),
    yearEndPeriod: last,
    yearEndDecidedNet: yearEnd?.summaMoms ?? null,
  }
}

/**
 * The placement said in one Swedish sentence, for the agent VAT report's
 * warnings (lib/reports/vat-close-check.ts). The Moms page says the same
 * through its message catalogue (components/reports/VatHelarsmomsDecisionsLine.tsx).
 */
export function helarsmomsDecisionsNote(placed: HelarsmomsDecisions, periodEnd: string): string {
  const decidedThrough = `Skatteverket har beslutat räkenskapsårets perioder till och med ${placed.lastDecidedPeriod} var för sig`
  if (placed.applied) {
    return (
      `Helårsperioden börjar ${placed.remainderStart}, inte ${placed.fiscalYearStart}: ${decidedThrough}, och beslutet ` +
      `för ${placed.yearEndPeriod} (summaMoms ${placed.yearEndDecidedNet} kr) stämmer med bokföringen ` +
      `${placed.remainderStart}..${periodEnd}. Månaderna före ${placed.remainderStart} är redan deklarerade.`
    )
  }
  const whole = `Perioden omfattar hela räkenskapsåret ${placed.fiscalYearStart}..${periodEnd}, men ${decidedThrough}.`
  if (placed.yearEndDecidedNet === null || placed.remainderNet === null) {
    return (
      `${whole} Hämta beslutet för ${placed.yearEndPeriod} (gnubok_vat_declaration_status, state decided): stämmer ` +
      `summaMoms med bokföringen från ${placed.remainderStart} börjar perioden där.`
    )
  }
  return (
    `${whole} Beslutet för ${placed.yearEndPeriod} (summaMoms ${placed.yearEndDecidedNet} kr) stämmer inte med ` +
    `bokföringen ${placed.remainderStart}..${periodEnd} (${placed.remainderNet} kr), så perioden har inte kortats.`
  )
}
