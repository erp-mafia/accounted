/**
 * The booking-time warning for a typed verifikat that a momsdeklaration
 * already filed would read.
 *
 * Filing freezes nothing: while the period is open the verifikat posts, and
 * the declaration Skatteverket holds then differs from the books until a
 * corrected one is filed. Nothing said so at the booking; the Moms page says
 * it afterwards (./filed-period-changes.ts). This says it before, through the
 * confirm-before-posting guard every typed door already runs
 * (lib/bookkeeping/voucher-warnings-guard.ts), so the person confirms it or
 * picks another date, and a booking past it leaves a record on the verifikat.
 *
 * Only a booking that moves a ruta of a filed period is warned about: a bank
 * fee or a salary payment dated in a filed period changes nothing in the
 * declaration, and a warning on every such booking would teach people to
 * click past the one that matters. Whether the declaration reads a verifikat
 * and which rutor it moves is ./voucher-vat-impact.ts's decision, the one the
 * staged voucher preview shows. A base ruta counts like a moms ruta: a sale
 * booked without its moms line still changes ruta 05.
 *
 * The text says the declaration may need correcting, never that it does: a
 * period filed in another system and marked here afterwards already holds
 * the events whose history is typed in later, and only the person knows.
 *
 * A rättelse is judged as the pair it posts: the storno takes the original's
 * lines out on the original's date, and the new lines go in on the rättelse's
 * date. A rättelse that leaves the moms as it was (another cost account, a
 * new text) nets to nothing and is not warned about. A storno on its own
 * (`storno`) is read as the declaration reads one: a momsredovisning's storno
 * is a momsredovisning too.
 *
 * A booking on 242x is judged past its own date: a delivery already declared
 * reads otherwise once the advance it was paid by is booked or taken back, so
 * a later filed period can change where the booking's own is still open.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { VatDeclarationRutor } from '@/types'
import type { VoucherBlockWarningInput } from '@/lib/bookkeeping/voucher-block-warnings'
import type { VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { hasCustomerAdvanceLine } from '@/lib/reports/vat-declaration'
import { distinctFiledVatPeriods, filedVatPeriodsOfDates, type FiledVatPeriod } from './filed-period-for-date'
import {
  plainVouchersRutorChanges,
  previewVoucherVatDeclaration,
  vouchersAdvanceChanges,
  type KontoplanAfter,
  type VoucherImpactLine,
} from './voucher-vat-impact'

const log = createLogger('vat/voucher-filed-period-warning')

type RutaKey = keyof VatDeclarationRutor
type RutorChange = Partial<Record<RutaKey, number>>

export interface FiledPeriodChange extends FiledVatPeriod {
  /** Ruta -> signed change as filed, only the rutor that move. */
  rutor_change: RutorChange
}

/** "2026-Q2 (inlämnad 2026-08-17) och 2026-Q3 (inlämnad 2026-11-11)": every text that names filed periods. */
export function describeFiledPeriods(
  periods: readonly FiledVatPeriod[],
  locale: 'sv' | 'en',
): string {
  const filedWord = locale === 'sv' ? 'inlämnad' : 'filed'
  const and = locale === 'sv' ? 'och' : 'and'
  const named = periods.map((p) => `${p.tax_period} (${filedWord} ${p.filed_on})`)
  return named.length > 1 ? `${named.slice(0, -1).join(', ')} ${and} ${named[named.length - 1]}` : named[0]
}

/**
 * The warning, or null when no date lies in a filed period, the company files
 * no momsdeklaration, the declaration would not read the verifikat, or no
 * ruta of a filed period moves. Throws when a read fails; the guard decides
 * what a failed check means for the booking.
 *
 * `subject` is what the text speaks of: a verifikat whose date the person
 * chose (the default, with the way out of picking another date), a bank
 * row booked on the date the bank gave it, where there is no date to pick,
 * or a booking that is neither one row nor a typed verifikat (a
 * samlingsverifikat over several rows, an underlag booked from Inkorgen).
 */
export type FiledPeriodWarningSubject = 'voucher' | 'bank_row' | 'booking'

export async function filedPeriodVoucherWarning(
  supabase: SupabaseClient,
  companyId: string,
  input: VoucherBlockWarningInput & { storno?: boolean; reverses_id?: string },
  subject: FiledPeriodWarningSubject = 'voucher',
  options: { filed?: ReadonlyMap<string, FiledVatPeriod> } = {},
): Promise<VoucherWarning | null> {
  // What the booking posts: its own lines in, and for a rättelse the
  // original's lines out. A date not known yet (a rättelse sent without its
  // own date and without its original) asks nothing.
  const postings: Array<{ date: string; lines: readonly VoucherImpactLine[]; sign: 1 | -1; storno: boolean }> = []
  if (isSaneDateString(input.entry_date)) postings.push({ date: input.entry_date, lines: input.lines, sign: 1, storno: input.storno === true })
  if (input.replaces && isSaneDateString(input.replaces.entry_date)) {
    postings.push({ date: input.replaces.entry_date, lines: input.replaces.lines, sign: -1, storno: false })
  }
  if (postings.length === 0) return null

  // The cheap question first: most bookings are dated in no filed period. A
  // caller judging several verifikat hands in the filing record it read once
  // for all their dates (options.filed); a period no posting lies in moves nothing.
  const filedByDate = options.filed ?? (await filedVatPeriodsOfDates(supabase, companyId, postings.map((p) => p.date)))
  if (filedByDate.size === 0 && !postings.some((posting) => hasCustomerAdvanceLine(posting.lines))) return null

  const net = new Map<string, RutorChange>()
  for (const posting of postings) {
    const filed = filedByDate.get(posting.date)
    if (!filed) continue
    const impact = await previewVoucherVatDeclaration(supabase, companyId, {
      entryDate: posting.date,
      lines: posting.lines,
      // The declaration leaves an opening balance on the period's first day
      // out and decides one inside the period only at posting: neither is a
      // change this can name, so both end as "not counted" below.
      isOpeningBalance: input.opening_balance === true,
      ...(posting.storno ? { storno: true } : {}),
      // Added below, for the pair a rättelse posts and every period it reaches.
      ...(hasCustomerAdvanceLine(posting.lines) ? { withoutAdvances: true } : {}),
    })
    if (impact.status === 'unavailable') throw new Error('voucher VAT impact unavailable')
    if (impact.status !== 'ok' || impact.counted !== true) continue
    const change = net.get(filed.tax_period) ?? {}
    for (const [box, amount] of Object.entries(impact.rutor_change) as Array<[RutaKey, number]>) {
      change[box] = roundOre((change[box] ?? 0) + posting.sign * amount)
    }
    net.set(filed.tax_period, change)
  }
  // An ingående balans is no advance, and neither is the rättelse of one.
  const filed = input.opening_balance === true
    ? filedByDate
    : await addAdvanceChanges(supabase, companyId, net, filedByDate, postings.map(({ date, lines, sign, storno }) => (
        sign === 1
          ? { entryDate: date, lines, storno, reversesId: input.reverses_id }
          // What a rättelse posts of its original is the storno of it.
          : { entryDate: date, lines: lines.map((l) => ({ ...l, debit_amount: l.credit_amount, credit_amount: l.debit_amount })), storno: true, reversesId: input.replaces?.id }
      )))

  return filedPeriodWarning(changedPeriods(net, filed), { rattelse: !!input.replaces, subject, entryDate: input.entry_date })
}

/**
 * Adds to `net` what the vouchers change in ruta 05 as advances from
 * customers, in every filed period they reach, and answers with those periods.
 * When that read fails, a change the lines alone make in a filed period is
 * still warned about; with none known the check has failed, and it throws.
 */
async function addAdvanceChanges(
  supabase: SupabaseClient,
  companyId: string,
  net: Map<string, RutorChange>,
  filed: ReadonlyMap<string, FiledVatPeriod>,
  vouchers: Parameters<typeof vouchersAdvanceChanges>[2],
  options: { kontoplanAfter?: KontoplanAfter } = {},
): Promise<ReadonlyMap<string, FiledVatPeriod>> {
  if (!vouchers.some((voucher) => hasCustomerAdvanceLine(voucher.lines))) return filed
  let changes: Awaited<ReturnType<typeof vouchersAdvanceChanges>>
  let reached: ReadonlyMap<string, FiledVatPeriod>
  try {
    changes = await vouchersAdvanceChanges(supabase, companyId, vouchers, options)
    const others = changes.map(({ entry_date }) => entry_date).filter((date) => !filed.has(date))
    reached = new Map([...filed, ...(others.length > 0 ? await filedVatPeriodsOfDates(supabase, companyId, others) : [])])
  } catch (err) {
    if (changedPeriods(net, filed).length === 0) throw err
    log.warn('filed period warning without the advances from customers', { companyId, error: err instanceof Error ? err.message : String(err) })
    return filed
  }
  for (const { entry_date, ruta05 } of changes) {
    const period = reached.get(entry_date)?.tax_period
    if (!period) continue
    const change = net.get(period) ?? {}
    net.set(period, { ...change, ruta05: roundOre((change.ruta05 ?? 0) + ruta05) })
  }
  return reached
}

/**
 * The warning for the many verifikat one approval posts (an SIE file's
 * vouchers, the stornos of an import), each judged as
 * filedPeriodVoucherWarning judges one, with the company's VAT setup read
 * once for all of them (plainVouchersRutorChanges): a file of thousands of
 * vouchers asks the database no more than one verifikat does. Plain
 * verifikat only, never a rättelse or an ingående balans, neither of which
 * moves a ruta this can name. `filed` is the filing record read for their
 * dates; a verifikat dated in no filed period is read only for what it moves
 * in one as an advance from a customer.
 * `options.kontoplanAfter` reads the accounts as the approval leaves the
 * kontoplan (an SIE import's reviewed momskoder). Throws when a read fails.
 */
export async function filedPeriodVouchersWarning(
  supabase: SupabaseClient,
  companyId: string,
  postings: ReadonlyArray<{ entry_date: string; lines: readonly VoucherImpactLine[]; storno?: boolean; reverses_id?: string }>,
  filed: ReadonlyMap<string, FiledVatPeriod>,
  options: { kontoplanAfter?: KontoplanAfter } = {},
): Promise<VoucherWarning | null> {
  const inFiled = postings.filter((posting) => filed.has(posting.entry_date))
  if (inFiled.length === 0 && !postings.some((posting) => hasCustomerAdvanceLine(posting.lines))) return null
  const changes = inFiled.length === 0 ? [] : await plainVouchersRutorChanges(
    supabase,
    companyId,
    inFiled.map((posting) => ({ entryDate: posting.entry_date, lines: posting.lines, storno: posting.storno === true })),
    options,
  )
  if (!changes) return null
  const net = new Map<string, RutorChange>()
  inFiled.forEach((posting, index) => {
    const moved = changes[index]
    if (!moved) return
    const period = (filed.get(posting.entry_date) as FiledVatPeriod).tax_period
    const change = net.get(period) ?? {}
    for (const [box, amount] of Object.entries(moved) as Array<[RutaKey, number]>) {
      change[box] = roundOre((change[box] ?? 0) + amount)
    }
    net.set(period, change)
  })
  const reached = await addAdvanceChanges(supabase, companyId, net, filed, postings.map((posting) => (
    { entryDate: posting.entry_date, lines: posting.lines, storno: posting.storno, reversesId: posting.reverses_id }
  )), options)
  return filedPeriodWarning(changedPeriods(net, reached), { rattelse: false, subject: 'booking', entryDate: (inFiled[0] ?? postings[0]).entry_date })
}

/** The filed periods whose rutor move, each with only the rutor that move. */
function changedPeriods(net: ReadonlyMap<string, RutorChange>, filedByDate: ReadonlyMap<string, FiledVatPeriod>): FiledPeriodChange[] {
  const changed: FiledPeriodChange[] = []
  for (const period of distinctFiledVatPeriods(filedByDate)) {
    const moved: RutorChange = {}
    for (const [box, amount] of Object.entries(net.get(period.tax_period) ?? {}) as Array<[RutaKey, number]>) {
      if (amount !== 0) moved[box] = amount
    }
    if (Object.keys(moved).length > 0) changed.push({ ...period, rutor_change: moved })
  }
  return changed
}

/** The warning naming the filed periods that change, or null when none does. */
function filedPeriodWarning(
  changed: FiledPeriodChange[],
  { rattelse, subject, entryDate }: { rattelse: boolean; subject: FiledPeriodWarningSubject; entryDate: string },
): VoucherWarning | null {
  if (changed.length === 0) return null
  const several = changed.length > 1
  const namedSv = describeFiledPeriods(changed, 'sv')
  const namedEn = describeFiledPeriods(changed, 'en')
  // The books change, not the return Skatteverket holds: what moves is the
  // underlag for it.
  const filedSv = several
    ? 'underlaget för momsdeklarationer som redan är inlämnade'
    : 'underlaget för en momsdeklaration som redan är inlämnad'
  const filedEn = several ? 'the figures behind VAT returns already filed' : 'the figures behind a VAT return already filed'
  const maySv = several ? 'kan deklarationerna behöva rättas' : 'kan deklarationen behöva rättas'
  const mayEn = several ? 'the returns may need correcting' : 'the return may need correcting'
  return {
    code: 'VAT_PERIOD_ALREADY_FILED',
    message_sv: rattelse
      ? `Rättelsen ändrar ${filedSv}: ${namedSv}. Görs rättelsen ${maySv}.`
      : subject === 'bank_row'
        ? `Bokföringen ändrar ${filedSv}: ${namedSv}. Bokförs raden ${maySv}.`
        : subject === 'booking'
          ? `Bokföringen ändrar ${filedSv}: ${namedSv}. Bokför du ändå ${maySv}.`
          : `Verifikationen ändrar ${filedSv}: ${namedSv}. Bokförs den här ${maySv}. ` +
            'Hör affärshändelsen till en senare period, välj ett datum där i stället.',
    message_en: rattelse
      ? `The correction changes ${filedEn}: ${namedEn}. If it is made, ${mayEn}.`
      : subject === 'bank_row'
        ? `The booking changes ${filedEn}: ${namedEn}. If the row is booked, ${mayEn}.`
        : subject === 'booking'
          ? `The booking changes ${filedEn}: ${namedEn}. If it is made, ${mayEn}.`
          : `The voucher changes ${filedEn}: ${namedEn}. If it is booked here, ${mayEn}. ` +
            'If the business event belongs to a later period, pick a date there instead.',
    details: {
      entry_date: entryDate,
      filed_periods: changed,
    },
  }
}
