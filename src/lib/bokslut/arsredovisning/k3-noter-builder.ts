import type { NoteConceptText, NoteEntry } from './types'
import type { Asset } from '@/types'
import { componentsOf } from '@/lib/bokslut/assets/component-depreciation'
import { MARK_NOT_DEPRECIATED } from './anlaggningstillgangar-note'
import { noteBodyOf } from './note-concept-texts'
import { formatNoteKronor } from './pdf-format'

/**
 * K3 noter builder (BFNAR 2012:1).
 *
 * K3 requires a richer note set than K2:
 *   - Verbose redovisningsprinciper covering komponentavskrivning (when used),
 *     uppskjuten skatt, intäktsredovisning, leasing och finansiella instrument.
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
export const K3_DEFERRED_TAX_PRINCIPLE =
  'Uppskjuten skatt: Uppskjuten skatt redovisas på temporära skillnader, det vill säga skillnader mellan redovisat och skattemässigt värde på tillgångar och skulder. En uppskjuten skatteskuld redovisas för skattepliktiga temporära skillnader och en uppskjuten skattefordran för avdragsgilla temporära skillnader och för möjligheten att i framtiden använda skattemässiga underskottsavdrag. En uppskjuten skattefordran värderas till högst det belopp som sannolikt kommer att återvinnas baserat på innevarande och framtida skattepliktiga resultat. Uppskjuten skatt värderas enligt de skattesatser och skatteregler som är beslutade före balansdagen och nuvärdeberäknas inte. Förändringar i uppskjuten skatt redovisas i resultaträkningen om de inte är hänförliga till en post som redovisas i eget kapital. Den uppskjutna skatteskuld som är hänförlig till obeskattade reserver särredovisas inte i juridisk person, utan obeskattade reserver redovisas med bruttobeloppet i balansräkningen.'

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
}): NoteEntry {
  const { hasComponents, hasCapitalizedLease, holdsLand = false } = params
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
  paragraphs.push(
    { concept: 'RedovisningsprinciperSkatter', text: K3_DEFERRED_TAX_PRINCIPLE },
    {
      concept: 'RedovisningsprinciperIntakter',
      text: 'Intäktsredovisning: Intäkter redovisas till det verkliga värdet av det som erhållits eller kommer att erhållas och redovisas när väsentliga risker och förmåner har överförts till köparen, beloppet kan mätas tillförlitligt och det är sannolikt att de ekonomiska fördelarna tillfaller företaget.',
    },
    { concept: 'RedovisningsprinciperLeasing', text: leasingParagraph },
    {
      concept: 'RedovisningsprinciperFinansiellaInstrument',
      text: 'Finansiella instrument: Finansiella instrument redovisas initialt till anskaffningsvärde inklusive transaktionskostnader. Kundfordringar värderas till det belopp som beräknas inflyta. Övriga finansiella tillgångar och skulder redovisas till upplupet anskaffningsvärde.',
    },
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
