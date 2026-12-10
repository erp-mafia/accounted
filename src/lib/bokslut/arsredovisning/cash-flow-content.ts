import { KASSAFLODESANALYS_LAYOUT, type KassaflodesanalysStatement } from '@/lib/reports/kassaflodesanalys-layout'
import { k3CashFlowInput } from '@/lib/bokslut/ixbrl/k3-adapters'
import { k3CashFlowOpeningGap } from '@/lib/bokslut/ixbrl/validate/k3-cash-flow-rules'
import { roundOre } from '@/lib/money'
import type { AnnualReportComplianceIssue } from './compliance-types'
import type { ArsredovisningData, NoteConceptText } from './types'

/**
 * The K3 kassaflödesanalys in the årsredovisning beyond its figures: the
 * principle that says what it shows, and what keeps the document from being
 * locked with it as it stands. Only for a statement the document includes:
 * one left out by choice (cash-flow-omission.ts) is not checked.
 */

/**
 * The redovisningsprinciper paragraph for the kassaflödesanalys: the method
 * (K3 7.8, indirect, from rörelseresultat), what a cash flow is (K3 7.3,
 * and the kommentar that transactions without a payment are left out) and
 * what likvida medel are (K3 7.4 a-c), with the koncernkonto when the
 * statement counts one (K3 7.4 second paragraph, BFNAR 2025:3).
 */
function cashFlowPrinciple(statement: KassaflodesanalysStatement): string {
  const years = [statement.current, statement.previous].filter((year) => year !== null)
  const koncernkonto = years.some(
    (year) =>
      year.likvida_medel.definition.koncernkonto_included &&
      (roundOre(year.likvida_medel.ib.koncernkonto) !== 0 || roundOre(year.likvida_medel.ub.koncernkonto) !== 0),
  )
  return (
    'Kassaflödesanalys: Kassaflödesanalysen är upprättad enligt indirekt metod. Det redovisade kassaflödet omfattar endast transaktioner som medfört in- eller utbetalningar. ' +
    'Som likvida medel redovisas kassamedel, disponibla tillgodohavanden hos banker och andra kreditinstitut samt kortfristiga, likvida placeringar som lätt kan omvandlas till ett känt belopp och som är utsatta för en obetydlig risk för värdefluktuationer.' +
    (koncernkonto ? ' Bolagets andel av medel på koncernkonto redovisas som likvida medel.' : '')
  )
}

/**
 * The principles the kassaflödesanalys adds to note 1 (model.ts
 * applyK3Disclosures): one, while the document keeps a chapter 7 statement,
 * tagged RedovisningsprinciperKassaflodesanalys (K3 taxonomy, a text for the
 * year), as Bolagsverket's K3 example 1 tags it. None for a statement left
 * out, and none for a version stored with the earlier summary, which printed
 * none.
 */
export function cashFlowPrinciples(report: Pick<ArsredovisningData, 'kassaflodesanalys'>): NoteConceptText[] {
  const statement = report.kassaflodesanalys?.statement
  return statement?.current?.likvida_medel
    ? [{ concept: 'RedovisningsprinciperKassaflodesanalys', text: cashFlowPrinciple(statement) }]
    : []
}

const kr = (amount: number) => `${amount.toLocaleString('sv-SE', { maximumFractionDigits: 2 })} kr`

/**
 * Likvida medel accounts whose place in likvida medel depends on facts the
 * books do not hold: bankcertifikat (a placement only with a short term and
 * an insignificant risk, K3 7.4 c and its kommentar), and the särskilda
 * bankkonton and redovisningsmedel held for others (whether the funds are
 * disponibla, K3 7.4 b).
 */
const LIKVIDA_MEDEL_TO_CHECK = /^(195|197|199)/

/**
 * Completeness issues for an included K3 kassaflödesanalys: errors for a
 * statement that does not add up, or whose comparison year ends on other
 * likvida medel than the year starts with (they block the lock, as
 * preflight blocks the filing, k3-rules.ts), and warnings for rows printed
 * without a taxonomy concept and for likvida medel accounts to check
 * against K3 7.4.
 */
export function cashFlowContentIssues(
  report: Pick<ArsredovisningData, 'kassaflodesanalys' | 'kassaflodesanalys_omission'>,
): AnnualReportComplianceIssue[] {
  const statement = report.kassaflodesanalys?.statement
  // A report built before the statement reached the årsredovisning has none.
  if (!statement?.current?.amounts) return []
  const issues: AnnualReportComplianceIssue[] = []
  // A större företag or a bostadsrättsförening cannot leave the statement out.
  const canOmit = report.kassaflodesanalys_omission?.rule !== 'forbidden'
  const remedy = (fix: string) =>
    canOmit ? `${fix} Kassaflödesanalysen är frivillig för ett mindre företag och kan utelämnas.` : fix
  const error = (code: string, message: string, fix: string) =>
    issues.push({ code, severity: 'error', section: 'statements', message, remediation: remedy(fix) })
  const warning = (code: string, message: string, remediation: string) =>
    issues.push({ code, severity: 'warning', section: 'statements', message, remediation })
  const kronor = report.kassaflodesanalys?.kronor
  const years = [
    { year: statement.current, printed: kronor?.current ?? null, name: 'räkenskapsåret' },
    ...(statement.previous ? [{ year: statement.previous, printed: kronor?.previous ?? null, name: 'jämförelseåret' }] : []),
  ]

  for (const { year, printed, name } of years) {
    if (!year.reconciliation.is_reconciled) {
      error(
        'AR-K3-CASHFLOW-NOT-RECONCILED',
        `Kassaflödesanalysen för ${name} stämmer inte med likvida medel: årets kassaflöde och kursdifferensen skiljer sig från förändringen av likvida medel med ${kr(Math.abs(year.reconciliation.mismatch_amount))}.`,
        'Kontrollera att periodens verifikationer balanserar.',
      )
      continue
    }
    // The figures as printed, in whole kronor, must tie as well: preflight
    // refuses the filing otherwise (ACC-K3-KFA-TIE).
    if (!printed) continue
    const at = (key: string) => printed[key] ?? 0
    const reached = at('likvida_medel_ib') + at('arets_kassaflode') + at('kursdifferens_likvida_medel')
    if (reached !== at('likvida_medel_ub')) {
      error(
        'AR-K3-CASHFLOW-TIE',
        `Kassaflödesanalysen för ${name} går inte ihop i hela kronor: likvida medel vid årets början och årets kassaflöde ger ${kr(reached)}, men likvida medel vid årets slut är ${kr(at('likvida_medel_ub'))}.`,
        'Kontakta supporten.',
      )
    }
  }
  // Likvida medel at the end of the comparison year and at the start of the
  // year are one fact: preflight refuses the filing when the printed amounts
  // differ (ACC-K3-KFA-TIE), so the lock is refused on the same function.
  const cashFlow = k3CashFlowInput(report)
  const openingGap = cashFlow ? k3CashFlowOpeningGap(cashFlow) : null
  if (openingGap) {
    error(
      'AR-K3-CASHFLOW-TIE',
      openingGap,
      'Årets ingående balanser på kontona för likvida medel ska vara jämförelseårets utgående balanser. Rätta dem med Korrigera ingående balanser på verifikationen med årets ingående balanser under Bokföring; ett låst eller stängt år öppnar du först under Inställningar, Räkenskapsår.',
    )
  }

  // Rows the K3 taxonomy has no concept for print untagged
  // (k3-cash-flow-rules.ts).
  const amountOf = (key: string) => years.map(({ year }) => roundOre(year.amounts[key as keyof typeof year.amounts] ?? 0))
  if (amountOf('ovriga_poster').some((amount) => amount !== 0)) {
    const accounts = [...new Set(years.flatMap(({ year }) => year.unclassified_accounts))].sort()
    warning(
      'AR-K3-CASHFLOW-UNCLASSIFIED',
      `Kassaflödesanalysen har övriga poster${accounts.length > 0 ? ` (konto ${accounts.join(', ')})` : ''}: belopp på konton utanför de kontointervall som analysen delar in. Raden har inget begrepp i K3-taxonomin och lämnas otaggad.`,
      'Kontrollera vad som är bokfört på kontona och granska raden innan inlämning.',
    )
  }
  for (const row of KASSAFLODESANALYS_LAYOUT) {
    if (row.concept !== null || row.key === 'ovriga_poster') continue
    if (amountOf(row.key).every((amount) => amount === 0)) continue
    warning(
      'AR-K3-CASHFLOW-NO-CONCEPT',
      `Kassaflödesanalysen har raden "${row.label}", som saknar begrepp i K3-taxonomin och lämnas otaggad.`,
      'Granska raden innan inlämning.',
    )
  }

  const toCheck = [
    ...new Set(
      years.flatMap(({ year }) =>
        year.likvida_medel.accounts.filter(
          (account) => LIKVIDA_MEDEL_TO_CHECK.test(account) || year.likvida_medel.definition.extra_accounts.some((extra) => account.startsWith(extra)),
        ),
      ),
    ),
  ].sort()
  if (toCheck.length > 0) {
    warning(
      'AR-K3-CASHFLOW-LIKVIDA-MEDEL',
      `Konto ${toCheck.join(', ')} räknas som likvida medel i kassaflödesanalysen. Likvida medel är kassa, disponibla tillgodohavanden hos banker och andra kreditinstitut och kortfristiga placeringar som lätt kan omvandlas till ett känt belopp och har obetydlig risk för värdefluktuationer, normalt med högst tre månaders löptid från anskaffningen (K3 7.4).`,
      'Kontrollera att medlen på kontona är disponibla och att placeringarna uppfyller K3 7.4.',
    )
  }
  return issues
}
