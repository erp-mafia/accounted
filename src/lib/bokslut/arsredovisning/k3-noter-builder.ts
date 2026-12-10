import type { NoteConceptText, NoteEntry } from './types'
import type { Asset, TrialBalanceRow } from '@/types'
import { componentsOf } from '@/lib/bokslut/assets/component-depreciation'
import { MARK_NOT_DEPRECIATED } from './anlaggningstillgangar-note'
import { noteBodyOf } from './note-concept-texts'

/**
 * K3 noter builder (BFNAR 2012:1).
 *
 * K3 requires a richer note set than K2:
 *   - Verbose redovisningsprinciper covering komponentavskrivning (when used),
 *     aktuell and uppskjuten skatt, leasing and the finansiella instrument
 *     the books hold. The principles the books or the person decide
 *     (intäkter, pågående uppdrag, ersättningar till anställda, offentliga
 *     bidrag, nedskrivningar, ...) are the disclosure matrix's
 *     (disclosures/k3-mindre.ts), appended to this note (applyK3Disclosures).
 *   - (Förändring av eget kapital is no longer built here: the one
 *     specification for K2 and K3 is equity-specification.ts.)
 *   - The "Avskrivningar" note reads a component asset as its components,
 *     each with its own useful life.
 *
 * No note on uppskjuten skatt: its amounts, changes and the differences
 * behind them are disclosures of a större företag only (ÅRL 5 kap. 36 §,
 * K3 29.34-29.36), and this document is a mindre företag's
 * (k3-deferred-tax.ts).
 *
 * The functions in this file are pure: they take pre-computed numbers and
 * return the note structures. The caller (buildArsredovisningData) is
 * responsible for fetching the inputs from the database. This keeps the
 * functions trivially unit-testable.
 */

// ─── Redovisningsprinciper ────────────────────────────────────────────────

/**
 * The principle for uppskjuten skatt (K3 8.3 andra stycket: its kommentar
 * names "skatter, inklusive uppskjuten skatt"; ÅRL 5 kap. 4 §), in K3's own
 * terms: temporary differences between the carrying amount and the tax value
 * of an asset or a liability (29.14), a skatteskuld and a skattefordran for
 * them and a skattefordran for underskottsavdrag (29.19), the fordran at
 * most what will probably be recovered (29.29), the rates and rules decided
 * before the balansdag, not discounted (29.25), changes through the
 * resultaträkning unless they belong to an item in equity (29.22), and the
 * skatteskuld on obeskattade reserver not set apart in juridisk person
 * (29.37). It states the method, not the figures: the K3 scope checks
 * refuse a year whose balance sheet carries deferred tax the year-end did
 * not compute that way, or whose register holds real property without the
 * tax plan the computation needs (eligibility.ts, k3-deferred-tax.ts).
 */
/**
 * The principle for aktuell skatt (K3 8.3 andra stycket: "skatter, inklusive
 * uppskjuten skatt"), in K3's own terms: the skattekostnad is aktuell and
 * uppskjuten skatt (29.3), aktuell skatt is the year's tax and what is left
 * of earlier years' (29.4), in the resultaträkning unless it belongs to an
 * item in equity (29.8), at the probable amount under the rates and rules
 * of the balansdag, not discounted (29.9). It stands right before the
 * deferred tax paragraph, of the same concept, so the two are one fact.
 */
export const K3_CURRENT_TAX_PRINCIPLE =
  'Aktuell skatt: Skattekostnaden består av aktuell skatt och uppskjuten skatt. Aktuell skatt är inkomstskatt för räkenskapsåret som avser årets skattepliktiga resultat och den del av tidigare räkenskapsårs inkomstskatt som ännu inte har redovisats. Den värderas till det sannolika beloppet enligt de skattesatser och skatteregler som gäller på balansdagen och nuvärdeberäknas inte. Aktuell skatt redovisas i resultaträkningen om den inte är hänförlig till en transaktion eller händelse som redovisas direkt mot eget kapital.'

export const K3_DEFERRED_TAX_PRINCIPLE =
  'Uppskjuten skatt: Uppskjuten skatt redovisas på temporära skillnader, det vill säga skillnader mellan redovisat och skattemässigt värde på tillgångar och skulder. En uppskjuten skatteskuld redovisas för skattepliktiga temporära skillnader och en uppskjuten skattefordran för avdragsgilla temporära skillnader och för möjligheten att i framtiden använda skattemässiga underskottsavdrag. En uppskjuten skattefordran värderas till högst det belopp som sannolikt kommer att återvinnas baserat på innevarande och framtida skattepliktiga resultat. Uppskjuten skatt värderas enligt de skattesatser och skatteregler som är beslutade före balansdagen och nuvärdeberäknas inte. Förändringar i uppskjuten skatt redovisas i resultaträkningen om de inte är hänförliga till en post som redovisas i eget kapital. Den uppskjutna skatteskuld som är hänförlig till obeskattade reserver särredovisas inte i juridisk person, utan obeskattade reserver redovisas med bruttobeloppet i balansräkningen.'

/** The finansiella instrument the balance sheet presents (financialInstrumentHoldings), one per sentence of the principle. */
export interface FinancialInstrumentHoldings {
  tradeReceivables: boolean
  shortTermInvestments: boolean
  longTermSecurities: boolean
  longTermReceivables: boolean
  longTermLiabilities: boolean
}

/**
 * The balance sheet posts each sentence describes: kundfordringar; övriga
 * kortfristiga placeringar (andelar i koncernföretag are outside chapter 11,
 * 11.2 a); andra långfristiga värdepappersinnehav; the långfristiga
 * fordringar on koncernföretag, intresseföretag and others with an
 * ägarintresse, delägare and others; and the långfristiga skulder.
 */
const FINANCIAL_INSTRUMENT_POSTS: Readonly<Record<keyof FinancialInstrumentHoldings, readonly string[]>> = {
  tradeReceivables: ['Kundfordringar'],
  shortTermInvestments: ['OvrigaKortfristigaPlaceringar'],
  longTermSecurities: ['AndraLangfristigaVardepappersinnehav'],
  longTermReceivables: [
    'FordringarKoncernforetagLangfristiga',
    'FordringarIntresseforetagGemensamtStyrdaForetagLangfristiga',
    'FordringarOvrigaForetagAgarintresseLangfristiga',
    'LanDelagareNarstaende',
    'AndraLangfristigaFordringar',
  ],
  longTermLiabilities: [
    'Obligationslan',
    'CheckrakningskreditLangfristig',
    'OvrigaLangfristigaSkulderKreditinstitut',
    'SkulderKoncernforetagLangfristiga',
    'SkulderIntresseforetagGemensamtStyrdaForetagLangfristiga',
    'SkulderOvrigaForetagAgarintresseLangfristiga',
    'OvrigaLangfristigaSkulder',
  ],
}

/**
 * Accounts within those posts that the sentences do not describe: 1384
 * Derivat (a derivative held as an anläggningstillgång is valued under ÅRL
 * 4 kap. 9 §, K3 11.22), 1385 Kapitalförsäkring (an insurance contract,
 * outside chapter 11 by 11.2 k) and 2396 Derivat (K3 11.21 under 11.23).
 */
const NOT_DESCRIBED_ACCOUNTS: readonly string[] = ['1384', '1385', '2396']

type BalanceRow = Pick<TrialBalanceRow, 'account_number' | 'opening_debit' | 'opening_credit' | 'closing_debit' | 'closing_credit'>

/** The balance sheet as the document presents it, by post (the K3 presentation). */
export interface PresentedBalanceSheet {
  /** The post an account is presented in (k3BrPostForAccount); null when none. */
  postOfAccount: (account: string) => string | null
  /** The post's amounts as printed; absent when the balance sheet has no such post. */
  post: (concept: string) => { current: number; previous: number | null } | undefined
}

/**
 * The finansiella instrument note 1 describes, read off the balance sheet's
 * posts (one definition of which account is which post): a sentence when
 * its post is printed with an amount in either year and holds, at the start
 * or the end of the year, an account the sentence describes.
 */
export function financialInstrumentHoldings(
  rows: readonly BalanceRow[],
  balanceSheet: PresentedBalanceSheet,
): FinancialInstrumentHoldings {
  const printed = (concept: string) => {
    const amount = balanceSheet.post(concept)
    return amount !== undefined && (amount.current !== 0 || (amount.previous ?? 0) !== 0)
  }
  const described = (posts: readonly string[]) =>
    posts.some(
      (post) =>
        printed(post)
        && rows.some(
          (row) =>
            !NOT_DESCRIBED_ACCOUNTS.includes(row.account_number)
            && balanceSheet.postOfAccount(row.account_number) === post
            && (Math.abs((row.opening_debit || 0) - (row.opening_credit || 0)) >= 0.005
              || Math.abs((row.closing_debit || 0) - (row.closing_credit || 0)) >= 0.005),
        ),
    )
  return {
    tradeReceivables: described(FINANCIAL_INSTRUMENT_POSTS.tradeReceivables),
    shortTermInvestments: described(FINANCIAL_INSTRUMENT_POSTS.shortTermInvestments),
    longTermSecurities: described(FINANCIAL_INSTRUMENT_POSTS.longTermSecurities),
    longTermReceivables: described(FINANCIAL_INSTRUMENT_POSTS.longTermReceivables),
    longTermLiabilities: described(FINANCIAL_INSTRUMENT_POSTS.longTermLiabilities),
  }
}

/**
 * The principle for finansiella instrument, for those the books hold (K3
 * 8.3 andra stycket). Chapter 11 is the only way a document reaches here:
 * verkligt värde (chapter 12) stops it (AR-K3-FAIR-VALUE-UNSUPPORTED).
 * Valued from anskaffningsvärdet, taken up when the company becomes party to
 * the contract (11.13); kundfordringar at what is expected to be paid,
 * lägsta värdets princip (4 kap. 9 § ÅRL, chapter 11 kommentar: befarade
 * förluster); kortfristiga placeringar at the lower of anskaffningsvärde and
 * nettoförsäljningsvärde (4 kap. 9 § första stycket ÅRL); långfristiga
 * värdepappersinnehav from anskaffningsvärdet less nedskrivningar (4 kap. 3
 * and 5 §§ ÅRL); långfristiga fordringar and skulder at upplupet
 * anskaffningsvärde (11.16 andra stycket, 11.24). Nothing is said of the
 * options the books do not show (11.16 första stycket: interest-bearing
 * short-term items may be at upplupet anskaffningsvärde).
 */
function financialInstrumentsPrinciple(held: FinancialInstrumentHoldings | undefined): string {
  const sentences = [
    'Finansiella instrument värderas utifrån anskaffningsvärdet enligt K3 kapitel 11. En finansiell tillgång eller finansiell skuld tas upp i balansräkningen när företaget blir part i instrumentets avtalsmässiga villkor.',
  ]
  if (held?.tradeReceivables) sentences.push('Kundfordringar värderas till det belopp som beräknas inflyta, med hänsyn till befarade förluster.')
  if (held?.shortTermInvestments) {
    sentences.push('Kortfristiga placeringar värderas till det lägsta av anskaffningsvärdet och nettoförsäljningsvärdet på balansdagen.')
  }
  if (held?.longTermSecurities) {
    sentences.push('Långfristiga värdepappersinnehav värderas utifrån anskaffningsvärdet med avdrag för eventuella nedskrivningar.')
  }
  if (held?.longTermReceivables && held.longTermLiabilities) {
    sentences.push('Långfristiga fordringar och långfristiga skulder värderas till upplupet anskaffningsvärde.')
  } else if (held?.longTermReceivables) {
    sentences.push('Långfristiga fordringar värderas till upplupet anskaffningsvärde.')
  } else if (held?.longTermLiabilities) {
    sentences.push('Långfristiga skulder värderas till upplupet anskaffningsvärde.')
  }
  return `Finansiella instrument: ${sentences.join(' ')}`
}

/**
 * K3 redovisningsprinciper note body. More verbose than K2: K3 punkt 2.6 +
 * ch.3 require disclosure of each accounting policy that affects the
 * reporting, including measurement bases for fixed assets, depreciation
 * approach, deferred tax treatment, revenue recognition, leasing och
 * financial instruments.
 *
 * @param hasComponents: when true, includes the komponentavskrivning
 *   paragraph. K3 ch.17.4 makes component depreciation mandatory when the
 *   components have meaningfully different useful lives; otherwise the
 *   paragraph would be misleading and is omitted.
 * @param hasCapitalizedLease: true when the balance sheet carries an
 *   anlaggningskonto the company's own chart names as leased (build-data
 *   decides; see hasCapitalizedLeaseAsset there). The blanket operational
 *   treatment is then contradicted by the company's own balansrakning, so the
 *   paragraph describes what is booked instead of asserting the 20.29
 *   simplification.
 */
export function buildK3RedovisningsPrinciper(params: {
  hasComponents: boolean
  hasCapitalizedLease: boolean
  /** Mark is on the books: it has no useful life and is not depreciated. */
  holdsLand?: boolean
  /** The finansiella instrument the books hold (financialInstrumentHoldings); absent, none is named. */
  financialInstruments?: FinancialInstrumentHoldings
}): NoteEntry {
  const { hasComponents, hasCapitalizedLease, holdsLand = false, financialInstruments } = params
  // Every paragraph carries the most detailed concept the K3 taxonomy has
  // for what it says (Tillämpningsanvisning iXBRL §2.3.2), read off the
  // concepts' documentation in the K3 element list (rev 2026-08-31, sheet
  // Noter), as in Bolagsverket's K3 example 3: there the framework and the
  // general valuation sentences are the RedovisningsVarderingsprinciper
  // fact, and almost the same depreciation sentence as below
  // (anskaffningsvärde less accumulated depreciation, linear, land not
  // depreciated) is a
  // RedovisningsprinciperAvskrivningMateriellaAnlaggningstillgangar fact.
  // The depreciation sentences are a paragraph of their own, so each fact
  // holds whole paragraphs.
  const general: string[] = [
    'Årsredovisningen är upprättad i enlighet med Årsredovisningslagen (1995:1554) och Bokföringsnämndens allmänna råd BFNAR 2012:1 Årsredovisning och koncernredovisning (K3).',
    'Värderingsprinciper: Tillgångar och skulder värderas till anskaffningsvärde om inget annat anges.',
  ]
  const depreciation: string[] = [
    'Materiella anläggningstillgångar redovisas till anskaffningsvärde med avdrag för ackumulerade avskrivningar och eventuella nedskrivningar. Avskrivning sker linjärt över tillgångens bedömda nyttjandeperiod.' +
      (holdsLand ? ` ${MARK_NOT_DEPRECIATED}` : ''),
  ]
  if (hasComponents) {
    depreciation.push(
      'Komponentavskrivning: Materiella anläggningstillgångar med betydande komponenter som har väsentligt olika nyttjandeperioder delas upp och varje komponent skrivs av separat. Anskaffningsvärdet fördelas på komponenterna baserat på relativ andel av tillgångens värde.',
    )
  }
  const paragraphs: NoteConceptText[] = [
    ...general.map((text) => ({ concept: 'RedovisningsVarderingsprinciper', text })),
    ...depreciation.map((text) => ({ concept: 'RedovisningsprinciperAvskrivningMateriellaAnlaggningstillgangar', text })),
  ]
  // The leasing paragraph below describes what the BOOKS show, never a
  // policy the document cannot back up. No code capitalizes leases, so every
  // lease is expensed as operational under the K3 20.29 exemption available
  // to a juridisk person. Do not restore a finance-lease capitalization claim
  // unless the engine actually implements it: a signed AR must not assert
  // policies the books do not follow, nor a simplification the balansrakning
  // contradicts. The 20.29 wording states the basis for the treatment without
  // claiming anything about the entity's group obligations, which this
  // builder cannot know (build-data emits a Koncernforhallanden note whenever
  // a parent company is declared).
  // Source: .claude/skills/swedish-asset-accounting/references/leasing-and-disposal.md:32.
  const leasingParagraph = hasCapitalizedLease
    ? 'Leasing: Leasingavgifter för operationella leasingavtal kostnadsförs linjärt i resultaträkningen över leasingperioden. Balansräkningen innehåller leasade tillgångar som redovisas som anläggningstillgång med tillhörande avskrivningar.'
    : 'Leasing: Samtliga leasingavtal redovisas som operationella leasingavtal med stöd av undantaget i K3 punkt 20.29, som medger att även finansiella leasingavtal redovisas som operationella i juridisk person. Leasingavgifterna kostnadsförs linjärt i resultaträkningen över leasingperioden.'
  // Intäkter are the matrix's (pr.intakter): the books cannot tell what the
  // nettoomsättning is, so the paragraph is built from the person's answer.
  paragraphs.push(
    { concept: 'RedovisningsprinciperSkatter', text: K3_CURRENT_TAX_PRINCIPLE },
    { concept: 'RedovisningsprinciperSkatter', text: K3_DEFERRED_TAX_PRINCIPLE },
    { concept: 'RedovisningsprinciperLeasing', text: leasingParagraph },
    { concept: 'RedovisningsprinciperFinansiellaInstrument', text: financialInstrumentsPrinciple(financialInstruments) },
  )
  return {
    number: 1,
    title: 'Redovisnings- och värderingsprinciper',
    body: noteBodyOf(paragraphs),
    conceptTexts: paragraphs,
  }
}

// ─── Avskrivningar ───────────────────────────────────────────────────────

/** An asset, or one of its components, as the "Avskrivningar" note reads it (depreciationPrinciples). */
export interface DepreciationPrincipleAsset {
  category: string
  useful_life_months: number
  disposed_at: string | null
  bas_asset_account: string
}

/** On the books at some point in the year: in by its end, not gone before its start. */
function heldInYear(inAt: string, goneAt: string | null, periodStart: string, periodEnd: string): boolean {
  return inAt <= periodEnd && !(goneAt !== null && goneAt < periodStart)
}

/** An asset's components on the books in the year; none for an asset not depreciated per component. */
function componentsHeldInYear(asset: Asset, periodStart: string, periodEnd: string) {
  return componentsOf(asset).filter((component) =>
    heldInYear(component.acquisitionDate, component.derecognisedAt, periodStart, periodEnd),
  )
}

/**
 * Whether an asset on the books in the year is depreciated per component
 * (K3 17.4), which gives note 1 its paragraph on komponentavskrivning. The
 * register is read as the "Avskrivningar" note reads it
 * (depreciationPrincipleAssets), so the paragraph is there whenever that
 * note gives components' useful lives, for an asset sold during the year
 * too.
 */
export function depreciatesPerComponent(assets: readonly Asset[], periodStart: string, periodEnd: string): boolean {
  return assets.some(
    (asset) =>
      heldInYear(asset.acquisition_date, asset.disposed_at || null, periodStart, periodEnd)
      && componentsHeldInYear(asset, periodStart, periodEnd).length > 0,
  )
}

/**
 * The register as the K3 "Avskrivningar" note reads it (ÅRL 5 kap. 8 §
 * andra stycket: "Grunderna för avskrivning av anläggningstillgångarnas
 * olika poster ska anges"; K3 17.23 and 18.28: the nyttjandeperiod
 * applied): the assets on the books at some point in the year (bought by
 * its end and not sold before its start), each with its useful life. One
 * sold during the year was depreciated in it, so its post's avskrivningar
 * of the year have their grund in the note. An asset depreciated per
 * component is its components on the books in the year, by the same rule,
 * each with a useful life of its own (K3 17.4, 17.13); a component without
 * one is mark, which is not depreciated (K3 17.13,
 * lib/bokslut/assets/k3-components.ts).
 */
export function depreciationPrincipleAssets(
  assets: readonly Asset[],
  periodStart: string,
  periodEnd: string,
): DepreciationPrincipleAsset[] {
  const held: DepreciationPrincipleAsset[] = []
  for (const asset of assets) {
    if (!heldInYear(asset.acquisition_date, asset.disposed_at || null, periodStart, periodEnd)) continue
    const onBooks = componentsHeldInYear(asset, periodStart, periodEnd)
    const entry = (category: string, usefulLifeMonths: number): DepreciationPrincipleAsset => ({
      category,
      useful_life_months: usefulLifeMonths,
      disposed_at: null,
      bas_asset_account: asset.bas_asset_account,
    })
    if (onBooks.length === 0) {
      held.push(entry(asset.category, asset.useful_life_months))
      continue
    }
    for (const component of onBooks) {
      const life = component.usefulLifeMonths
      held.push(life === null || life <= 0 ? entry('land', 0) : entry(asset.category, life))
    }
  }
  return held
}
