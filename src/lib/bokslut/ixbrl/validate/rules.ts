/**
 * Pre-flight validation of an iXBRL årsredovisning: local mirror of the
 * Bolagsverket `kontrollera` service (GUIDE.md Appendix E codes).
 *
 * Runs on the assembled IxbrlArsredovisningInput BEFORE generation/upload so
 * the wizard can surface actionable issues without an API round-trip, and so
 * self-hosted installs without Bolagsverket credentials still get the checks.
 *
 * Severity:
 *   - 'error'  → Bolagsverket would reject or föreläggande is near-certain;
 *                the wizard blocks Skicka in.
 *   - 'warn'   → kontrollera warn-level utfall; filing is allowed
 *                (GUIDE §4.2.2) but the user should review.
 */

import type { IxbrlArsredovisningInput } from '../types'
import { isOrgNumberShaped, hasInvalidOrgNumberCheckDigit } from '@/lib/invariants/org-number'
import { exceedsFiscalYearCap } from '@/lib/bookkeeping/validate-period-duration'
import { addDaysIso, hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { holdsMissingMedelantal } from '@/lib/salary/medelantal'
import { pateckningDatum } from '../revisorspateckning'
import { runK3PreflightChecks } from './k3-rules'

export interface PreflightIssue {
  /** Bolagsverket kontrollera code where one exists, else our own ACC-xxx. */
  code: string
  severity: 'error' | 'warn'
  message: string
}

export interface PreflightResult {
  issues: PreflightIssue[]
  errors: PreflightIssue[]
  warnings: PreflightIssue[]
  ok: boolean
}

/**
 * The rules below whose cause is the årsstämma's record, saved after the
 * board signed, not the signed document: its date missing (1103), on or
 * before the year end (1101), after today (1178) or before the board's
 * signature (1183), and its decision on the result (ACC-AGM-DISP,
 * ACC-AGM-DISP-TEXT). They are put right by recording the stämma correctly;
 * the signed version stays as it is.
 */
export const AGM_RECORD_RULE_CODES: ReadonlySet<string> = new Set([
  '1103',
  '1101',
  '1178',
  '1183',
  'ACC-AGM-DISP',
  'ACC-AGM-DISP-TEXT',
])

/**
 * The refusal a filing answers when these checks fail: the årsstämma's record
 * when every error is one of AGM_RECORD_RULE_CODES (record the stämma
 * correctly), otherwise the document's (correct it in a new version). The
 * MCP door's staging and approval word it alike.
 */
export function preflightRefusalCode(
  issues: ReadonlyArray<Pick<PreflightIssue, 'code' | 'severity'>>,
): 'BOLAGSVERKET_AGM_NOT_RECORDED' | 'BOLAGSVERKET_PREFLIGHT_FAILED' {
  const errors = issues.filter((candidate) => candidate.severity === 'error')
  return errors.length > 0 && errors.every((candidate) => AGM_RECORD_RULE_CODES.has(candidate.code))
    ? 'BOLAGSVERKET_AGM_NOT_RECORDED'
    : 'BOLAGSVERKET_PREFLIGHT_FAILED'
}

type Rule = (input: IxbrlArsredovisningInput, today: string) => PreflightIssue | null

const issue = (code: string, severity: 'error' | 'warn', message: string): PreflightIssue => ({
  code,
  severity,
  message,
})

/**
 * A year that is not the company's first has no comparison figures: the year
 * before it is not on record, or it did not load. The refusal names the year
 * and the only ways to record it. A year in a hole wider than the 18 months
 * one year may run cannot go through the create door, which demands that a gap
 * fill ends the day before the next year, so a SIE file or a bank row dated in
 * that year is what is left.
 */
const missingComparatives = (code: string, statement: string, input: IxbrlArsredovisningInput): PreflightIssue =>
  issue(
    code,
    'error',
    `Jämförelsesiffror saknas i ${statement}. De krävs eftersom det här inte är företagets första räkenskapsår, ` +
      `och räkenskapsåret som slutar ${addDaysIso(input.period.start, -1)} finns inte i bokföringen eller gick inte att läsa. ` +
      'Lägg in året genom att importera en SIE-fil för det eller bokföra en bankrad daterad i det. ' +
      'Saknas högst 18 månader kan du också lägga till det under Inställningar → Bokföring och skatt → Räkenskapsår.',
  )

const RULES: Rule[] = [
  // ---- completeness -------------------------------------------------------
  (input) =>
    input.company.name.trim().length === 0
      ? issue('1020', 'error', 'Företagsnamnet saknas i årsredovisningen.')
      : null,
  // Shared rule (lib/invariants/org-number.ts), so this validator agrees with
  // the AGI and SRU export paths about what a valid org number is. The
  // previous local regex rejected the 12-digit form outright and skipped the
  // check digit, so a company stored in 12-digit form could file AGI all year
  // and then fail here with a message that did not say why.
  (input) => {
    const orgNumber = input.company.orgNumber.trim()
    if (!isOrgNumberShaped(orgNumber)) {
      return issue(
        '1035',
        'error',
        `Organisationsnumret "${input.company.orgNumber}" är inte giltigt (förväntat format NNNNNN-NNNN).`,
      )
    }
    // Warn, not error, deliberately. A wrong check digit is almost certainly a
    // typo and Bolagsverket will reject it, so the user should see it. But
    // whether every org number Bolagsverket accepts satisfies Luhn is a Swedish
    // domain question we have not verified against a primary source, and an
    // 'error' here blocks Skicka in. We do not block a statutory filing on an
    // unverified assumption: surface it and let the user judge.
    if (hasInvalidOrgNumberCheckDigit(orgNumber)) {
      return issue(
        '1035',
        'warn',
        `Organisationsnumret "${input.company.orgNumber}" har fel kontrollsiffra. Kontrollera sista siffran.`,
      )
    }
    return null
  },
  (input) =>
    input.forvaltningsberattelse.allmantOmVerksamheten.trim().length === 0
      ? issue('1051', 'error', 'Förvaltningsberättelsen saknas (Allmänt om verksamheten är tom).')
      : null,
  (input) => {
    const hasRr =
      Object.values(input.rr).some((a) => a.current !== 0) ||
      input.totals.aretsResultat.current !== 0
    return hasRr
      ? null
      : issue('1060', 'warn', 'Resultaträkningen verkar sakna belopp: kontrollera att räkenskapsåret innehåller bokförda transaktioner.')
  },
  (input) => {
    const hasBr = input.totals.tillgangar.current !== 0
    return hasBr
      ? null
      : issue('1064', 'warn', 'Balansräkningen verkar sakna belopp (Summa tillgångar är 0).')
  },
  (input) =>
    input.underskrifter.signers.length === 0
      ? issue('1107', 'error', 'Underskrifter saknas: årsredovisningen måste skrivas under av styrelsen (och eventuell vd).')
      : null,
  (input) =>
    input.underskrifter.signers.some(
      (signer) => !signer.firstName.trim() || !signer.lastName.trim(),
    )
      ? issue('1201', 'error', 'Det saknas för- eller efternamn på den eller de som skrivit under årsredovisningen.')
      : null,
  (input) =>
    input.underskrifter.signers.some((signer) => !signer.signedDate)
      ? issue('1214', 'error', 'Datum för underskrifter saknas: alla underskrifter måste ha ett datum.')
      : null,
  (input) =>
    !input.faststallelseintyg.signerFirstName.trim() ||
    !input.faststallelseintyg.signerLastName.trim()
      ? issue('1169', 'error', 'Namnförtydligandet saknas i fastställelseintyget (välj undertecknare).')
      : null,
  (input) =>
    input.faststallelseintyg.arsstammaDatum
      ? null
      : issue('1103', 'error', 'Datum för årsstämman saknas i fastställelseintyget.'),
  (input) =>
    input.faststallelseintyg.resultatdispositionOutcome
      ? null
      : issue('ACC-AGM-DISP', 'error', 'Årsstämmans beslut om resultatdisposition saknas.'),
  (input) =>
    input.faststallelseintyg.resultatdispositionOutcome === 'alternative_decision' &&
    !input.faststallelseintyg.resultatdispositionDecision?.trim()
      ? issue(
          'ACC-AGM-DISP-TEXT',
          'error',
          'Årsstämmans alternativa resultatdisposition saknar beslutstext.',
        )
      : null,

  // ---- date ordering ------------------------------------------------------
  (input, today) =>
    !hasEnded(input.period.end, today)
      ? issue('1015', 'error', `Räkenskapsårets sista dag (${input.period.end}) har inte passerats ännu.`)
      : null,
  (input) =>
    exceedsFiscalYearCap(input.period.start, input.period.end)
      ? issue('1046', 'error', `Räkenskapsåret ${input.period.start}: ${input.period.end} är längre än 18 månader.`)
      : null,
  (input) =>
    input.faststallelseintyg.arsstammaDatum &&
    input.faststallelseintyg.arsstammaDatum <= input.period.end
      ? issue('1101', 'error', `Datum för årsstämman (${input.faststallelseintyg.arsstammaDatum}) får inte vara tidigare än eller samma som räkenskapsårets sista dag (${input.period.end}).`)
      : null,
  (input, today) =>
    input.faststallelseintyg.arsstammaDatum !== null &&
    input.faststallelseintyg.arsstammaDatum > today
      ? issue('1178', 'error', `Datum för årsstämman (${input.faststallelseintyg.arsstammaDatum}) får inte vara senare än dagens datum: håll årsstämman innan inlämning.`)
      : null,
  (input) => {
    const bad = input.underskrifter.signers.find(
      (signer) => signer.signedDate && signer.signedDate <= input.period.end,
    )
    return bad
      ? issue('1114', 'error', `Datum för underskrift (${bad.signedDate}) får inte vara tidigare än eller samma som räkenskapsårets sista dag (${input.period.end}).`)
      : null
  },
  (input) => {
    const agm = input.faststallelseintyg.arsstammaDatum
    if (!agm) return null
    const late = input.underskrifter.signers.find(
      (signer) => signer.signedDate && signer.signedDate > agm,
    )
    return late
      ? issue('1183', 'error', `Datum för årsstämman (${agm}) är tidigare än styrelsens underskrift (${late.signedDate}).`)
      : null
  },
  (input) => {
    const datering = input.underskrifter.dateringsdatum
    if (!datering) return null
    const earliest = input.underskrifter.signers.reduce<string | null>(
      (min, signer) =>
        signer.signedDate !== null && (min === null || signer.signedDate < min)
          ? signer.signedDate
          : min,
      null,
    )
    return earliest && datering > earliest
      ? issue('1232', 'warn', `Datum för årsredovisningen (${datering}) är senare än styrelsens tidigaste underskrift (${earliest}).`)
      : null
  },
  (input) =>
    input.faststallelseintyg.arsstammaDatum &&
    input.faststallelseintyg.genereratDatum < input.faststallelseintyg.arsstammaDatum
      ? issue('1165', 'warn', 'Datum för underskrift av fastställelseintyget sätts till genereringsdagen, som ligger före årsstämman: Bolagsverket skriver över datumet vid signering.')
      : null,

  // ---- balance checks -----------------------------------------------------
  // Exact comparisons: Bolagsverket compares the tagged totals exactly, and
  // the mapper already absorbs legitimate ±1 kr rounding residuals.
  (input) => {
    const assets = input.totals.tillgangar.current
    const eqLiab = input.totals.egetKapitalSkulder.current
    return assets !== eqLiab
      ? issue('3005', 'error', `"Summa tillgångar" (${assets} kr) och "Summa eget kapital och skulder" (${eqLiab} kr) stämmer inte överens.`)
      : null
  },
  (input) => {
    if (input.isFirstFiscalYear) return null
    return input.totals.tillgangar.previous === null ? missingComparatives('3006', 'balansräkningen', input) : null
  },
  (input) => {
    if (input.isFirstFiscalYear) return null
    return input.totals.aretsResultat.previous === null ? missingComparatives('3007', 'resultaträkningen', input) : null
  },
  (input) => {
    // A year not closed yet ties only because Årets resultat is derived from
    // the income statement (yearNotClosed): the result is still not booked.
    if (input.yearNotClosed) {
      return issue('ACC-2099', 'error', 'Räkenskapsåret är inte avslutat i bokföringen: Årets resultat i balansräkningen är hämtat från resultaträkningen. Genomför bokslutet innan inlämning.')
    }
    const rrResult = input.totals.aretsResultat.current
    const brResult = input.br['AretsResultatEgetKapital']?.current ?? 0
    return rrResult !== brResult
      ? issue('ACC-2099', 'error', `Årets resultat enligt resultaträkningen (${rrResult} kr) stämmer inte med eget kapital-posten Årets resultat (${brResult} kr): kör bokslutet (resultatdisposition) innan inlämning.`)
      : null
  },

  // ---- revisorspåteckning (ABL 9 kap. 28 §) --------------------------------
  // The revisor's hänvisning to the revisionsberättelse. ACC codes: these are
  // Accounted's own checks, not mirrors of a published kontrollera code.
  (input) => {
    const pateckning = input.revisorspateckning
    return pateckning?.required && pateckning.revisorer.length === 0
      ? issue(
          'ACC-REVISOR-MISSING',
          'error',
          'Revisionsberättelse krävs men ingen revisor finns bland undertecknarna: lägg till revisorn så att revisorspåteckningen kommer med (ABL 9 kap. 28 §).',
        )
      : null
  },
  (input) => {
    const pateckning = input.revisorspateckning
    return pateckning && pateckning.revisorer.some((revisor) => !revisor.signedDate)
      ? issue(
          'ACC-REVISOR-DATE',
          'error',
          'Datum för revisorspåteckningen saknas: registrera revisorns påteckning när revisionsberättelsen har lämnats.',
        )
      : null
  },
  (input) => {
    const pateckning = input.revisorspateckning
    return pateckning && pateckning.revisorer.length > 0 && pateckning.opinion === null
      ? issue(
          'ACC-REVISOR-OPINION',
          'error',
          'Ange vad revisionsberättelsen innehåller (utan eller med modifierade uttalanden) så att revisorspåteckningen kan märkas rätt.',
        )
      : null
  },
  (input) => {
    const pateckning = input.revisorspateckning
    return pateckning?.revisionsbolag && !pateckning.revisorer.some((revisor) => revisor.huvudansvarig)
      ? issue(
          'ACC-REVISOR-HUVUDANSVARIG',
          'error',
          `Revisionsbolaget ${pateckning.revisionsbolag} är valt som revisor men ingen huvudansvarig revisor finns bland undertecknarna.`,
        )
      : null
  },
  (input) => {
    const pateckning = input.revisorspateckning
    return pateckning && !pateckning.required && pateckning.revisorer.length > 0
      ? issue(
          'ACC-REVISOR-NOT-REQUIRED',
          'warn',
          'Det finns en revisor bland undertecknarna men revisionsberättelse är inte angiven som krävd: kontrollera uppgiften i grunduppgifterna.',
        )
      : null
  },
  (input) => {
    const datum = input.revisorspateckning ? pateckningDatum(input.revisorspateckning.revisorer) : null
    if (!datum) return null
    const latestBoard = input.underskrifter.signers.reduce<string | null>(
      (max, signer) => (signer.signedDate && (max === null || signer.signedDate > max) ? signer.signedDate : max),
      null,
    )
    return latestBoard && datum < latestBoard
      ? issue(
          'ACC-REVISOR-ORDER',
          'warn',
          `Revisorspåteckningen (${datum}) är daterad före styrelsens sista underskrift (${latestBoard}).`,
        )
      : null
  },
  (input) => {
    const datum = input.revisorspateckning ? pateckningDatum(input.revisorspateckning.revisorer) : null
    const agm = input.faststallelseintyg.arsstammaDatum
    if (!datum || !agm) return null
    const latest = new Date(`${agm}T00:00:00Z`)
    latest.setUTCDate(latest.getUTCDate() - 21)
    const latestIso = latest.toISOString().slice(0, 10)
    return datum > latestIso
      ? issue(
          'ACC-REVISOR-AGM',
          'warn',
          `Revisionsberättelsen (${datum}) ska lämnas till styrelsen senast tre veckor före årsstämman (${agm}), ABL 9 kap. 28 §.`,
        )
      : null
  },

  // ---- medelantal anställda (ÅRL 5 kap. 20 §) ------------------------------
  // A version locked while the figure was missing holds the note that says so,
  // beside a figure of 0.
  (input) =>
    input.medelantalAnstallda.current === null || holdsMissingMedelantal(input.noter)
      ? issue(
          'ACC-MEDELANTAL',
          'error',
          'Uppgift om medelantal anställda saknas i noten (ÅRL 5 kap. 20 §): ange antalet under Medelantal anställda i årsredovisningen och lås sedan en ny version.',
        )
      : null,

  // ---- resultatdisposition ------------------------------------------------
  (input) => {
    const rd = input.forvaltningsberattelse.resultatdisposition
    return Math.abs(rd.utdelning + rd.balanserasINyRakning - rd.summa) > 1
      ? issue('ACC-DISP', 'error', `Resultatdispositionen går inte ihop: utdelning (${rd.utdelning}) + balanseras (${rd.balanserasINyRakning}) ≠ summa (${rd.summa}).`)
      : null
  },
  (input) => {
    const rd = input.forvaltningsberattelse.resultatdisposition
    return rd.summa < 0 && rd.utdelning > 0
      ? issue('ACC-UTD', 'error', 'Utdelning kan inte föreslås när fritt eget kapital är negativt.')
      : null
  },
]

export function runPreflightChecks(
  input: IxbrlArsredovisningInput,
  todayIso?: string,
): PreflightResult {
  const today = todayIso ?? todayIsoStockholm()
  const issues: PreflightIssue[] = []
  for (const rule of RULES) {
    const result = rule(input, today)
    if (result) issues.push(result)
  }
  // K3's own checks (equity specification, kassaflödesanalys, sources).
  issues.push(...runK3PreflightChecks(input))
  // Mapper warnings (unmapped accounts, reclassifications) ride along as warn.
  for (const warning of input.warnings) {
    issues.push(issue('ACC-WARN', 'warn', warning))
  }
  const errors = issues.filter((item) => item.severity === 'error')
  const warnings = issues.filter((item) => item.severity === 'warn')
  return { issues, errors, warnings, ok: errors.length === 0 }
}
