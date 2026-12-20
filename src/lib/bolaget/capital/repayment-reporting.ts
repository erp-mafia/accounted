/**
 * A minskning av aktiekapitalet för återbetalning (ABL 20 kap. 1 §) pays the
 * holders, and Skatteverket wants the payment reported. Accounted makes
 * neither kontrolluppgift for it yet, nor the owners' K10 lines (Skatteverket
 * audit 2026-12-09, OWNER-08), so each place that would hold them says so:
 * the decision, the registration, the KU31 status and the K10 underlag of
 * the year it was registered.
 *
 *   - Without indragning of shares the payment is utdelning (IL 42 kap.
 *     17 §), reported on KU31. Skatteverket, Kontrolluppgift om utdelning
 *     m.m. på delägarrätt (KU31): "Utdelning inkluderar även utbetalning
 *     till aktieägarna vid minskning av aktiekapitalet, den bundna
 *     överkursfonden eller reservfonden, om minskningen genomförs utan
 *     indragning av aktier."
 *   - With indragning the shares are redeemed, an avyttring reported on
 *     KU32 for each natural person. Skatteverket, Kontrolluppgift om
 *     avyttring (KU32, KU34 och KU35): "Till avyttring räknas även inlösen
 *     av delägarrätter och fordringsrätter." and "I stället är det den som
 *     betalar ut inlösenbeloppet som ska lämna kontrolluppgift." For
 *     kvalificerade andelar the gain is treated as utdelning (IL 57 kap.
 *     2 §: "Som utdelning behandlas även vinst vid minskning av
 *     aktiekapital med indragning av aktier").
 *
 * Warnings only: how the payment goes on K10 is not computed here. A
 * minskning that cancels shares has share_count above 0; one that only
 * lowers the kvotvärde has 0 (capital-changes.ts).
 */
import type { OperationContext, OperationWarning } from '@/lib/operations/types'
import { unpostedEntries } from './steps'

const KU31_RULE_SV =
  'Skatteverket: "Utdelning inkluderar även utbetalning till aktieägarna vid minskning av aktiekapitalet, den bundna överkursfonden eller reservfonden, om minskningen genomförs utan indragning av aktier."'
const KU32_RULE_SV =
  'Skatteverket: "Till avyttring räknas även inlösen av delägarrätter och fordringsrätter." och "I stället är det den som betalar ut inlösenbeloppet som ska lämna kontrolluppgift."'

/** What the payment is and where it is reported, with Skatteverket's rule, in Swedish. */
export function repaymentReportingSv(shareCount: number): string {
  return shareCount > 0
    ? `Aktier som dras in mot återbetalning löses in. ${KU32_RULE_SV} Bolaget lämnar alltså KU32 för varje fysisk person som får betalt, och för kvalificerade andelar behandlas vinsten som utdelning (57 kap. 2 § IL). Accounted gör ännu ingen KU32 och inga K10-rader för det: lämna dem själv.`
    : `Återbetalning utan indragning av aktier är utdelning. ${KU31_RULE_SV} Den hör alltså till KU31 och till ägarnas K10, men Accounted tar ännu inte med den där: lämna den själv.`
}

function repaymentReportingEn(shareCount: number): string {
  return shareCount > 0
    ? 'Shares cancelled against a repayment are redeemed. Skatteverket: a redemption counts as a disposal, and the one who pays out the redemption amount files the information return. The company therefore files KU32 for each individual who is paid, and for qualifying shares the gain is treated as a dividend (IL 57:2). Accounted does not make KU32 or K10 lines for it yet: report them yourself.'
    : 'A repayment without cancelling shares is a dividend. Skatteverket: a dividend also includes a payment to the shareholders when the share capital, the restricted share premium reserve or the statutory reserve is reduced without cancelling shares. It belongs in KU31 and in the owners\' K10, but Accounted does not include it there yet: report it yourself.'
}

/** The warning a minskning för återbetalning carries when it is decided and when it is registered. */
export function repaymentReportingWarning(shareCount: number): OperationWarning {
  return { code: 'CAPITAL_REPAYMENT_NOT_REPORTED', message_sv: repaymentReportingSv(shareCount), message_en: repaymentReportingEn(shareCount) }
}

export interface RegisteredRepayment {
  capital_change_id: string
  registered_on: string
  share_count: number
  /** The aktiekapital paid back. */
  share_capital_amount: number
}

/** The minskningar för återbetalning Bolagsverket registered in a calendar year. */
export async function loadRegisteredRepayments(ctx: OperationContext, year: number): Promise<RegisteredRepayment[]> {
  const { data, error } = await ctx.supabase
    .from('capital_changes')
    .select('id, registered_on, share_count, share_capital_amount, registration_entry_id')
    .eq('company_id', ctx.companyId)
    .eq('kind', 'minskning')
    .eq('purpose', 'aterbetalning')
    .eq('status', 'registered')
    .gte('registered_on', `${year}-01-01`)
    .lte('registered_on', `${year}-12-31`)
    .order('registered_on')
  if (error) throw new Error(`capital_changes read failed: ${error.message}`)
  const rows = (data ?? []) as Array<Record<string, unknown> & { registration_entry_id: string | null }>
  // A registration whose verifikat was never posted is not done (capital-changes.ts shows it as decided).
  const unposted = await unpostedEntries(ctx.supabase, ctx.companyId, rows.map((r) => r.registration_entry_id))
  return rows.filter((r) => !(r.registration_entry_id && unposted.has(r.registration_entry_id))).map((r) => ({
    capital_change_id: r.id as string,
    registered_on: r.registered_on as string,
    share_count: Number(r.share_count ?? 0),
    share_capital_amount: Number(r.share_capital_amount ?? 0),
  }))
}

/** A registered repayment as one sentence for the year's KU31 status and K10 underlag, in Swedish. */
export function registeredRepaymentSv(r: RegisteredRepayment): string {
  const amount = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 }).format(r.share_capital_amount).replace(/ /g, ' ')
  return `Bolaget registrerade ${r.registered_on} en minskning av aktiekapitalet för återbetalning med ${amount} kr. ${repaymentReportingSv(r.share_count)}`
}
