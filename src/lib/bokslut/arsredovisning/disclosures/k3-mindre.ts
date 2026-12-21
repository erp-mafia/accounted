/**
 * The K3 (BFNAR 2012:1, consolidated 2025-12-15) disclosure requirements of
 * a mindre aktiebolag: förvaltningsberättelse, redovisningsprinciper and
 * notes. Each entry cites its source.
 *
 * Entries that apply to större företag too carry both sizes; the större-only
 * entries (ÅRL 5 kap. 25-48 §§, K3 3.12-3.13, 8.4-8.5, 2.2, ...) are P4's
 * list, added in index.ts with `sizes: ['larger']`.
 *
 * `concept` is the concept the iXBRL document tags the printed text with:
 * the most detailed one the K3 taxonomy has for it (Tillämpningsanvisning
 * iXBRL §2.3.2). For a principle or a note it is the concept of the K3
 * element list (rev 2026-08-31, sheet Noter) whose documentation and
 * references name the same disclosure as the entry's sources; an entry
 * without one prints untagged.
 */
import type { ContractRevenueMethod } from '@/lib/bokslut/pagaende-arbeten/calculator'
import {
  COMPLETION_METHODS_IN_TEXT,
  CONTRACT_REVENUE_METHOD_NAMES,
  contractRevenueMethodInText,
} from '@/lib/bokslut/pagaende-arbeten/methods'
import { appliedReliefRules } from '@/lib/bokslut/k3-transition/transition'
import type { K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import { k3TransitionIssue } from '../eligibility'
import { keyRatioDefinitions } from '../k3-key-ratios'
import type { ContractRevenueFacts, DisclosureFacts } from './facts'
import type { DisclosureAnswer, DisclosureContext, DisclosureRequirement } from './types'

/**
 * Where an answer on departures given by mistake is changed in the one-page
 * view: its K3 editor, which saves with its own button. The nine steps ask
 * it in Noter and name that place instead (flow/issues.ts, inFlowTerms).
 */
export const DEPARTURES_CHANGED_ON_ONE_PAGE = 'Har svaret getts av misstag, ändra det under K3-upplysningar och spara.'

const K3 = ['k3'] as const
const ALL_SIZES = ['smaller', 'larger'] as const

const text = (answer: { text?: string | null }) => answer.text?.trim() || null
const has = (ctx: DisclosureContext, kind: string) => ctx.facts.equityKinds.includes(kind as never)

/**
 * The first K3 year after K2 with its transition to K3 booked on it, as the
 * year's scope check judges it (eligibility.ts, k3TransitionIssue): the facts
 * its note states.
 */
function committedTransition(ctx: DisclosureContext): K3TransitionForYear | null {
  const transition = ctx.facts.transition
  return ctx.firstYear === 'after_k2' && transition && !k3TransitionIssue(transition) ? transition : null
}

const NEW_COMPANY_FIRST_YEAR_NOTE =
  'Detta är företagets första årsredovisning och första gången Bokföringsnämndens allmänna råd BFNAR 2012:1 Årsredovisning och koncernredovisning (K3) tillämpas. Inga lättnadsregler enligt punkterna 35.21-35.30 har tillämpats och inga redovisningsprinciper har ändrats vid övergången, eftersom det inte finns någon tidigare finansiell rapport.'

/**
 * The note of the first K3 year after K2, from the transition's facts: K3
 * 35.31 (the first application and the relief rules applied), 35.33 (the
 * principles changed, as stated) and the comparatives, which a mindre
 * företag on this route does not restate (35.7 andra stycket, ÅRL 3 kap.
 * 5 § fjärde stycket), with the lack of comparability that law asks for.
 */
function firstYearAfterK2Note(
  transition: Pick<K3TransitionForYear, 'relief_rules' | 'deferred_tax_relief' | 'changed_principles'>,
): string {
  const relief = appliedReliefRules(transition)
  return [
    'Detta är första gången företaget tillämpar Bokföringsnämndens allmänna råd BFNAR 2012:1 Årsredovisning och koncernredovisning (K3). Föregående årsredovisning upprättades enligt Bokföringsnämndens allmänna råd BFNAR 2016:10 Årsredovisning i mindre företag (K2).',
    `Redovisningsprinciper som har ändrats vid övergången till K3:\n${transition.changed_principles.trim()}`,
    relief.length > 0
      ? `Följande lättnadsregler har tillämpats vid övergången:\n${relief.join('\n')}`
      : 'Inga lättnadsregler enligt punkterna 35.21-35.30 har tillämpats vid övergången.',
    'Jämförelsetalen för föregående räkenskapsår har inte räknats om utan bygger på de redovisningsprinciper som tillämpades enligt K2. De är därför inte jämförbara med räkenskapsårets belopp i de poster som påverkas av de ändrade redovisningsprinciperna.',
  ].join('\n\n')
}

/** "a", "a eller b", "a, b eller c". */
const eitherOf = (items: readonly string[]) =>
  items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} eller ${items[items.length - 1]}`

// K3 23.3: the measurement every intäkt of chapter 23 takes.
const REVENUE_MEASUREMENT =
  'Intäkter värderas till det verkliga värdet av det som erhållits eller kommer att erhållas, med avdrag för handelsrabatter, mängdrabatter och liknande prisavdrag.'
// K3 23.8 a-c with the criteria of 2.18 its kommentar names.
const GOODS_REVENUE =
  'Försäljning av varor redovisas som intäkt när de väsentliga risker och fördelar som är förknippade med varornas ägande har överförts till köparen, företaget inte längre har något sådant engagemang i den löpande förvaltningen som vanligtvis förknippas med ägande och inte heller utövar någon reell kontroll över de sålda varorna, det är sannolikt att de ekonomiska fördelar som är förknippade med transaktionen kommer att tillfalla företaget och inkomsten och utgifterna kan beräknas på ett tillförlitligt sätt.'
// K3 23.9, 23.11 and 23.17: a tjänsteuppdrag on löpande räkning.
const RUNNING_ACCOUNT_REVENUE =
  'Tjänsteuppdrag på löpande räkning redovisas som intäkt i takt med att arbetet utförs och material levereras eller förbrukas.'

/**
 * The answer on the nettoomsättning (pr.intakter) already says how
 * uppdrag på löpande räkning are recognised (K3 23.17), so the paragraph on
 * pågående uppdrag does not say it again.
 */
function runningAccountRevenueStated(ctx: DisclosureContext): boolean {
  if (ctx.facts.netRevenue === false) return false
  const choice = K3_REVENUE_CHOICES.find((c) => c.value === ctx.answers['pr.intakter']?.choice)
  return Boolean(choice?.text?.includes(RUNNING_ACCOUNT_REVENUE))
}

// K3 23.23, a rule of successiv vinstavräkning: an uppdrag whose outcome
// cannot be estimated reliably.
const UNRELIABLE_OUTCOME_REVENUE =
  'Kan det ekonomiska utfallet av ett uppdrag inte beräknas på ett tillförlitligt sätt, redovisas en intäkt endast med belopp som motsvarar de uppkomna uppdragsutgifter som sannolikt kommer att ersättas av beställaren.'
// K3 23.24 and, under the färdigställandemetod, 23.32.
const EXPECTED_CONTRACT_LOSS =
  'Är det sannolikt att de totala uppdragsutgifterna kommer att överstiga den totala uppdragsinkomsten från ett uppdrag, redovisas den befarade förlusten som en kostnad oavsett om uppdraget har påbörjats eller inte.'
// K3 23.17.
const RUNNING_ACCOUNT_CONTRACTS =
  'Uppdrag på löpande räkning redovisas som intäkt i takt med att arbetet utförs och material levereras eller förbrukas.'
// The färdigställandemetod as the person chooses it without the register (K3 23.31).
const COMPLETED_CONTRACT_CHOICE = `Pågående uppdrag till fast pris redovisas enligt ${contractRevenueMethodInText('fardigstallande')} (K3 punkt 23.31): intäkten redovisas när uppdraget i allt väsentligt har slutförts.`
const COMPLETED_CONTRACT_CHOICE_RUNNING = 'Uppdrag på löpande räkning intäktsredovisas i takt med att arbetet utförs.'

/**
 * The principle for pågående uppdrag as the pågående arbeten register
 * holds them for the balansdag (K3 23.29 a and b): the company's method for
 * uppdrag till fast pris, successiv vinstavräkning from the färdigställandegrad
 * on balansdagen (23.18, 23.21) measured as the register's uppdrag in
 * progress measure it (23.22 kommentar), with 23.23's rule when an uppdrag's
 * outcome cannot be estimated reliably, or the färdigställandemetod a
 * juridisk person may use (23.31); the befarad förlust when the register
 * provides for one (23.24, 23.32); and uppdrag på löpande räkning as the
 * work is done (23.17), when the register holds such an uppdrag and the
 * answer on the nettoomsättning does not already say so. Null when there is
 * nothing left to say.
 */
function contractPrincipleFromRegister(register: ContractRevenueFacts, runningAccountStated: boolean): string | null {
  const sentences: string[] = []
  if (register.fixedPrice && register.method === 'successiv') {
    sentences.push(
      `Inkomster från uppdrag till fast pris redovisas enligt ${contractRevenueMethodInText('successiv')}, med utgångspunkt i uppdragets färdigställandegrad på balansdagen.`,
    )
    const methods = register.completionMethods.map((method) => COMPLETION_METHODS_IN_TEXT[method])
    if (methods.length > 0) {
      sentences.push(
        `Färdigställandegraden fastställs${methods.length > 1 ? ', beroende på uppdrag,' : ''} genom en bedömning av ${eitherOf(methods)}.`,
      )
    }
    if (register.unreliableOutcome) sentences.push(UNRELIABLE_OUTCOME_REVENUE)
  } else if (register.fixedPrice) {
    sentences.push(
      `Inkomster från uppdrag till fast pris redovisas enligt ${contractRevenueMethodInText('fardigstallande')} (K3 punkt 23.31), som intäkt när arbetet väsentligen är fullgjort.`,
    )
  }
  if (register.lossProvision) sentences.push(EXPECTED_CONTRACT_LOSS)
  if (register.runningAccount && !runningAccountStated) sentences.push(RUNNING_ACCOUNT_CONTRACTS)
  return sentences.length > 0 ? `Pågående uppdrag: ${sentences.join(' ')}` : null
}

/**
 * K3 23.28 with the criteria of 2.18 its kommentar names, for the kinds the
 * year books as income: ränta by the effektivräntemetod, utdelning when the
 * owner's right to payment is established. Null when there is neither.
 */
function financialIncomePrinciple(income: DisclosureFacts['financialIncome']): string | null {
  const kinds = [income?.interest ? 'ränta' : null, income?.dividends ? 'utdelning' : null].filter(
    (kind): kind is string => kind !== null,
  )
  if (kinds.length === 0) return null
  const named = kinds.join(' och ')
  const Named = named.charAt(0).toUpperCase() + named.slice(1)
  const sentences = [
    `${Named} redovisas som intäkt när det är sannolikt att de ekonomiska fördelar som är förknippade med transaktionen kommer att tillfalla företaget och inkomsten kan beräknas på ett tillförlitligt sätt.`,
  ]
  if (income?.interest) sentences.push('Ränta redovisas som intäkt enligt effektivräntemetoden.')
  if (income?.dividends) sentences.push('Utdelning redovisas när ägarens rätt att erhålla betalning har säkerställts.')
  return `${Named}: ${sentences.join(' ')}`
}

// K3 28.13 a and b: how the avgifter of an avgiftsbestämd plan are
// recognised, as a cost only where they are not part of an asset's
// anskaffningsvärde.
const DEFINED_CONTRIBUTION_FEES =
  'Avgifter för avgiftsbestämda planer redovisas som skuld efter avdrag för eventuellt redan betalda avgifter eller som tillgång om de redan betalda avgifterna är större än de avgifter som ska betalas för tjänster som utförts före balansdagen, och som kostnad, till den del avgifterna inte ska redovisas som en del av anskaffningsvärdet för en tillgång, till exempel lager, byggnader och mark eller maskiner och inventarier.'
// K3 28.8: an avgiftsbestämd plan.
const DEFINED_CONTRIBUTION_PLANS = `Företagets pensionsplaner är avgiftsbestämda: företaget betalar fastställda avgifter till ett annat företag och har ingen legal eller informell förpliktelse att betala något ytterligare, även om det andra företaget inte kan uppfylla sitt åtagande. ${DEFINED_CONTRIBUTION_FEES}`
// K3 28.14 b and 28.18: under the förenklingsregler a förmånsbestämd plan
// for which a pensionspremie is paid is accounted for as avgiftsbestämd.
const SIMPLIFIED_DEFINED_BENEFIT_PLANS = `Förmånsbestämda pensionsplaner redovisas enligt förenklingsreglerna i K3 punkterna 28.18-28.22 (punkt 28.14 b): en förmånsbestämd plan redovisas som en avgiftsbestämd plan om en pensionspremie betalas. ${DEFINED_CONTRIBUTION_FEES}`

/**
 * Where the answer on the pensions does not fit the books: a pension
 * provision or another pension cost than premiums is a plan neither choice
 * describes (K3 28.19-28.21), so the person describes it.
 */
function pensionConflict(ctx: DisclosureContext, answer: DisclosureAnswer): string | null {
  if (ctx.facts.pensions !== 'other' || !answer.choice || answer.choice === 'annat') return null
  return 'Bokföringen har andra pensionskostnader än premier för pensionsförsäkringar eller en avsättning för pensioner, som alternativet inte beskriver: välj Annat och beskriv hur pensionsåtagandena redovisas (K3 punkt 28.14).'
}

/**
 * The principle for nedskrivningar of the anläggningstillgångar K3 kapitel
 * 27 covers that the books hold (27.1: immateriella and materiella, and of
 * the finansiella only andelar i dotter-, intresse- och gemensamt styrda
 * företag, 27.1 c): the assessment on each balansdag (27.3), the
 * återvinningsvärde (27.5) and the write-down to it (27.2); the återföring
 * only when the reasons behind the återvinningsvärde have changed (27.14
 * andra stycket), never above the value without the write-down (27.15 andra
 * stycket), and never of goodwill (ÅRL 4 kap. 5 § tredje stycket), said
 * where the books hold goodwill.
 */
function impairmentPrinciple(facts: Pick<DisclosureFacts, 'impairments' | 'shareImpairments' | 'goodwill'>): string {
  const scope = [
    facts.impairments ? 'immateriella och materiella anläggningstillgångar' : null,
    facts.shareImpairments ? 'andelar i dotterföretag, intresseföretag och gemensamt styrda företag' : null,
  ].filter((part): part is string => part !== null)
  return [
    `Nedskrivningar: För ${scope.join(' samt ')} bedöms vid varje balansdag om det finns någon indikation på att en tillgångs värde är lägre än dess redovisade värde.`,
    'Finns en sådan indikation beräknas tillgångens återvinningsvärde, det högsta av verkligt värde med avdrag för försäljningskostnader och nyttjandevärdet, och tillgången skrivs ned till återvinningsvärdet om det är lägre än det redovisade värdet.',
    'En tidigare nedskrivning återförs endast om de skäl som låg till grund för beräkningen av återvinningsvärdet vid den senaste nedskrivningen har förändrats.',
    'En återföring får inte leda till att det redovisade värdet överstiger vad tillgången skulle ha redovisats till efter avskrivningar, om den inte hade skrivits ned.',
    // Only where the balance sheet holds goodwill (1070-1079) on the balansdag.
    ...(facts.impairments && Math.abs(facts.goodwill ?? 0) >= 0.005 ? ['Nedskrivningar av goodwill återförs inte.'] : []),
  ].join(' ')
}

type DevelopmentModelName = NonNullable<DisclosureFacts['developmentModel']>

const DEVELOPMENT_MODEL_LABELS: Record<DevelopmentModelName, string> = {
  aktiveringsmodellen: 'aktiveringsmodellen',
  kostnadsforingsmodellen: 'kostnadsföringsmodellen',
}

/** The model an answer names, if any. */
function answeredDevelopmentModel(answer: DisclosureAnswer | undefined): DevelopmentModelName | null {
  const choice = answer?.choice
  return choice === 'aktiveringsmodellen' || choice === 'kostnadsforingsmodellen' ? choice : null
}

/** The model the company recorded (K3 18.7): the setting, else the answer here. */
function developmentModelOf(ctx: DisclosureContext, answer: DisclosureAnswer): DevelopmentModelName | null {
  return ctx.facts.developmentModel ?? answeredDevelopmentModel(answer)
}

/**
 * Where the company's own records of the model disagree, the question that
 * settles it; neither record is picked:
 *   - the answer here names another model than the setting;
 *   - the register carries own development, an asset the
 *     kostnadsföringsmodell never takes up (K3 18.8), while that is the
 *     model. A purchased licence on 1010-1019 marked as own development (the
 *     register's old default) is one way to get there.
 */
function developmentModelConflict(ctx: DisclosureContext, answer: DisclosureAnswer): string | null {
  const recorded = ctx.facts.developmentModel
  const answered = answeredDevelopmentModel(answer)
  if (recorded && answered && answered !== recorded) {
    return `Här anges ${DEVELOPMENT_MODEL_LABELS[answered]}, men under Inställningar, Bokföring är ${DEVELOPMENT_MODEL_LABELS[recorded]} vald. Ange samma modell på båda ställena (K3 punkt 18.7).`
  }
  if (ctx.facts.ownDevelopment && (recorded ?? answered) === 'kostnadsforingsmodellen') {
    return (
      'Anläggningsregistret har tillgångar markerade som eget utvecklingsarbete, men kostnadsföringsmodellen är vald, och enligt den kostnadsförs sådana utgifter när de uppkommer (K3 punkt 18.8). ' +
      'Ta bort markeringen i anläggningsregistret från tillgångar som inte är eget utvecklingsarbete, till exempel förvärvade licenser, ' +
      (recorded ? 'eller välj aktiveringsmodellen under Inställningar, Bokföring.' : 'eller ange aktiveringsmodellen.')
    )
  }
  return null
}

/** What the person is shown with the question on the model: a disagreement first, else where the answer comes from. */
function developmentModelHint(ctx: DisclosureContext): string | null {
  const conflict = developmentModelConflict(ctx, ctx.answers['pr.utveckling'] ?? {})
  if (conflict) return conflict
  const recorded = ctx.facts.developmentModel
  if (recorded) return `Modellen är vald under Inställningar, Bokföring: ${DEVELOPMENT_MODEL_LABELS[recorded]}.`
  if (ctx.facts.ownDevelopment) return 'Anläggningsregistret har tillgångar markerade som eget utvecklingsarbete.'
  if (ctx.facts.capitalizedDevelopment !== 0) {
    return 'Konto 1010-1019 har ett saldo, men anläggningsregistret har inga tillgångar markerade som eget utvecklingsarbete. Kontona kan också ha förvärvade tillgångar, till exempel licenser.'
  }
  return null
}

// K3 24.3, 24.4 and 24.6.
const GRANT_INCOME_PRINCIPLE =
  'Offentliga bidrag: Ett offentligt bidrag som inte är förenat med krav på framtida prestation redovisas som intäkt när villkoren för att få bidraget har uppfyllts. Ett bidrag som är förenat med krav på framtida prestation redovisas som intäkt när prestationen utförs; tas det emot innan dess redovisas det som skuld. Bidragen värderas till det verkliga värdet av det som företaget fått eller kommer att få.'

export const K3_MINDRE_REQUIREMENTS: readonly DisclosureRequirement[] = [
  // ── Förvaltningsberättelse ─────────────────────────────────────────────
  {
    id: 'fb.verksamhet',
    code: 'AR-MANAGEMENT-DESCRIPTION',
    title: 'Verksamheten',
    sources: ['ÅRL 6 kap. 1 § första stycket', 'K3 3.7 a'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    existing: 'Verksamhetsbeskrivning (description)',
    applicability: () => 'applies',
    missingMessage: 'Verksamhetsbeskrivning saknas.',
  },
  {
    id: 'fb.vasentliga_handelser',
    code: 'AR-MANAGEMENT-EVENTS',
    title: 'Väsentliga händelser under räkenskapsåret',
    sources: ['ÅRL 6 kap. 1 § andra stycket 1-2', 'K3 3.7 b'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    existing: 'Väsentliga händelser (important_events)',
    applicability: () => 'applies',
    missingMessage: 'Uppgift om väsentliga händelser saknas.',
  },
  {
    id: 'fb.externa_faktorer',
    code: 'AR-K3-FB-EXTERNAL-FACTORS',
    title: 'Viktiga externa faktorer',
    concept: 'ViktigaExternaFaktorerPaverkatForetagetStallningResultat',
    sources: ['ÅRL 6 kap. 1 § andra stycket 1', 'K3 3.7 c'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    question:
      'Har viktiga externa faktorer, till exempel marknaden, råvaruförsörjningen, räntor eller valutakurser, påverkat företagets ställning och resultat under året?',
    textLabel: 'Beskriv faktorerna och hur de har påverkat företaget.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om viktiga externa faktorer har påverkat företagets ställning och resultat (K3 3.7 c).',
  },
  {
    id: 'fb.speciella_omstandigheter',
    code: 'AR-K3-FB-SPECIAL-CIRCUMSTANCES',
    title: 'Speciella omständigheter',
    concept: 'SpeciellaOmstandigheterBerorForetaget',
    sources: ['ÅRL 6 kap. 1 § andra stycket 1', 'K3 3.7 d'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    question:
      'Finns det speciella omständigheter som i särskild grad berör företaget, till exempel leasing av anläggningstillgångar, offentliga bidrag, fordringar och skulder i utländsk valuta eller rättelse av fel?',
    textLabel: 'Beskriv omständigheterna.',
    applicability: (ctx) => (has(ctx, 'rattelse_av_fel') ? 'applies' : 'ask'),
    hint: (ctx) =>
      has(ctx, 'rattelse_av_fel')
        ? 'Eget kapital har rättats för ett fel under året: det ska nämnas här (K3 3.7 kommentar).'
        : null,
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om speciella omständigheter i särskild grad berör företaget (K3 3.7 d).',
  },
  {
    id: 'fb.agare',
    code: 'AR-K3-FB-MAJOR-OWNERS',
    title: 'Ägarförhållanden',
    concept: 'UppgiftAgareMerAnTioProcentAndelarRoster',
    sources: ['K3 3.7 e'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    question: 'Finns det ägare som har mer än tio procent av antalet andelar eller rösterna i företaget?',
    textLabel: 'Ange ägarna och deras andel av kapital och röster.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om någon ägare har mer än tio procent av andelarna eller rösterna (K3 3.7 e).',
  },
  {
    id: 'fb.agarstruktur',
    code: 'AR-K3-FB-OWNERSHIP-CHANGES',
    title: 'Förändringar i ägarstrukturen',
    concept: 'VasentligaAndringarAgarstrukturen',
    sources: ['K3 3.7 g'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    question: 'Har det skett väsentliga förändringar i ägarstrukturen under året?',
    textLabel: 'Beskriv förändringarna.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om ägarstrukturen har förändrats väsentligt (K3 3.7 g).',
  },
  {
    id: 'fb.flerarsoversikt',
    code: 'AR-K3-FB-MULTI-YEAR',
    title: 'Flerårsöversikt',
    sources: ['ÅRL 6 kap. 1 § första stycket', 'K3 3.5A'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'generated',
    existing: 'Flerårsöversikt ur bokföringen (nettoomsättning, resultat efter finansiella poster, soliditet)',
    applicability: () => 'applies',
    missingMessage: 'Flerårsöversikten saknas.',
  },
  {
    id: 'fb.fortlevnad',
    code: 'AR-K3-GOING-CONCERN',
    title: 'Fortlevnad',
    concept: 'ForetagetTillamparInteFortlevnadsprincipen',
    sources: ['ÅRL 2 kap. 4 § första stycket 1', 'ÅRL 5 kap. 5 §', 'K3 3.8'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    question: 'Kan företaget fortsätta att tillämpa fortlevnadsprincipen, det vill säga driva verksamheten vidare minst tolv månader efter balansdagen?',
    choices: [
      { value: 'tillampas', label: 'Ja, fortlevnadsprincipen tillämpas', text: '' },
      { value: 'tillampas_inte', label: 'Nej, verksamheten kan inte fortsätta', text: '' },
    ],
    applicability: () => 'applies',
    unsupported: {
      code: 'AR-K3-GOING-CONCERN-UNSUPPORTED',
      message:
        'Företaget kan inte längre tillämpa fortlevnadsprincipen. Accounteds K3-dokument stöder inte en årsredovisning som upprättas utan fortlevnadsprincipen (ÅRL 5 kap. 5 §, K3 3.8): upprätta den med redovisningskonsult eller revisor.',
      when: (_ctx, answer) => answer.choice === 'tillampas_inte',
    },
    render: () => null,
    missingMessage: 'Ange om fortlevnadsprincipen tillämpas (K3 3.8).',
  },
  {
    id: 'fb.kontrollbalans',
    code: 'AR-K3-FB-KONTROLLBALANS',
    title: 'Kontrollbalansräkning',
    concept: 'Kontrollbalansrakning',
    sources: ['ABL 25 kap. 13 §', 'K3 3.11'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    textLabel:
      'Ange att en kontrollbalansräkning har upprättats eller ska upprättas, och när den upprättades eller ska upprättas.',
    applicability: (ctx) => (ctx.facts.equityBelowHalfShareCapital ? 'applies' : 'not_applicable'),
    hint: () => 'Eget kapital understiger hälften av det registrerade aktiekapitalet.',
    render: (_ctx, answer) => text(answer),
    missingMessage:
      'Eget kapital understiger hälften av aktiekapitalet: förvaltningsberättelsen ska ange att en kontrollbalansräkning har upprättats eller ska upprättas (K3 3.11).',
  },
  {
    id: 'fb.egna_aktier',
    code: 'AR-K3-FB-OWN-SHARES',
    title: 'Egna aktier',
    concept: 'EgnaAktier',
    sources: ['ÅRL 6 kap. 1 § andra stycket 6-9'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    textLabel:
      'Ange antal och kvotvärde för de egna aktier som innehas och som förvärvats eller överlåtits under året, deras andel av aktiekapitalet, ersättningen och skälen för förvärven eller överlåtelserna.',
    applicability: (ctx) => (ctx.facts.ownShares ? 'applies' : 'not_applicable'),
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Företaget har egna aktier: förvaltningsberättelsen ska lämna upplysningarna i ÅRL 6 kap. 1 § andra stycket 6-9.',
  },
  {
    id: 'fb.eget_kapital',
    code: 'AR-K3-EQUITY-UNCLASSIFIED',
    title: 'Förändring av eget kapital',
    sources: ['ÅRL 6 kap. 2 § andra stycket', 'K3 6.3 a-e', 'K3 3.10'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'generated',
    // The specification of changes in equity comes from the books
    // (equity-specification.ts) and shows each kind of change apart (K3
    // 6.3 a-e). A verifikat against an equity account that does not tell
    // its kind leaves it missing until the person classifies the verifikat
    // in the K3 editor's equity section (answeredInK3Editor): something to
    // answer, not something Accounted does not support.
    applicability: () => 'applies',
    satisfiedByFacts: (ctx) => ctx.facts.equityUnclassified.length === 0,
    missingMessage:
      'Ett eller flera verifikat ändrar eget kapital mot konton som inte visar vad förändringen är. Ange för varje verifikat om det är en rättelse av fel, en ändrad redovisningsprincip, en transaktion med ägarna eller något annat (K3 6.3).',
  },
  {
    id: 'fb.resultatdisposition',
    code: 'AR-MANAGEMENT-DISPOSITION',
    title: 'Förslag till resultatdisposition',
    sources: ['ÅRL 6 kap. 2 § första stycket', 'K3 3.14'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'management_report',
    producer: 'typed',
    existing: 'Förslag till resultatdisposition (resultatdisposition, proposed_dividend)',
    applicability: () => 'applies',
    missingMessage: 'Styrelsens förslag till resultatdisposition saknas.',
  },

  // ── Redovisnings- och värderingsprinciper (not 1) ──────────────────────
  {
    id: 'pr.ramverk',
    code: 'AR-K3-PRINCIPLES-FRAMEWORK',
    title: 'Tillämpat regelverk',
    sources: ['ÅRL 5 kap. 4 §', 'K3 1.6', 'K3 8.3 första stycket'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    existing: 'Första stycket i not 1 (buildK3RedovisningsPrinciper)',
    applicability: () => 'applies',
    missingMessage: 'Not 1 anger inte regelverket.',
  },
  {
    // K3 23.29 a. The books cannot tell goods from tjänsteuppdrag (BAS
    // 3000-3099 holds both), so the person says what the nettoomsättning
    // is; every option is prefixed by the 23.3 measurement.
    id: 'pr.intakter',
    code: 'AR-K3-PRINCIPLES-REVENUE',
    title: 'Intäkter',
    concept: 'RedovisningsprinciperIntakter',
    sources: ['K3 8.3 andra stycket', 'K3 23.29 a', 'K3 23.3', 'K3 23.8', 'K3 23.17'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Vad kommer nettoomsättningen från?',
    textLabel: 'Beskriv när intäkterna redovisas.',
    choices: [
      { value: 'varor', label: 'Försäljning av varor', text: GOODS_REVENUE },
      { value: 'tjanster', label: 'Tjänsteuppdrag på löpande räkning', text: RUNNING_ACCOUNT_REVENUE },
      {
        value: 'varor_och_tjanster',
        label: 'Försäljning av varor och tjänsteuppdrag på löpande räkning',
        text: `${GOODS_REVENUE} ${RUNNING_ACCOUNT_REVENUE}`,
      },
      { value: 'annat', label: 'Annat (beskriv)', text: null },
    ],
    applicability: (ctx) => (ctx.facts.netRevenue === false ? 'not_applicable' : 'applies'),
    render: (_ctx, answer) => {
      const choice = K3_REVENUE_CHOICES.find((c) => c.value === answer.choice)
      const how = choice ? (choice.text ?? text(answer)) : null
      return how ? `Intäkter: ${REVENUE_MEASUREMENT} ${how}` : null
    },
    missingMessage: 'Ange vad nettoomsättningen kommer från och när intäkterna redovisas (K3 23.29 a).',
  },
  {
    id: 'pr.intakter_uppdrag',
    code: 'AR-K3-PRINCIPLES-CONTRACTS',
    title: 'Pågående uppdrag',
    concept: 'RedovisningsprinciperIntakterTjansteEntreprenaduppdrag',
    sources: ['K3 23.29 a', 'K3 23.29 b', 'K3 23.17', 'K3 23.21', 'K3 23.22 kommentar', 'K3 23.23', 'K3 23.24', 'K3 23.31', 'K3 23.32'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Hur redovisas pågående uppdrag (pågående arbete för annans räkning)?',
    textLabel: 'Beskriv hur färdigställandegraden fastställs.',
    // The values are the register's ContractRevenueMethod. Answers stored
    // under the earlier values ('alternativregeln', 'fardigstallandemetoden',
    // whose label named the other method) match no choice and are asked again.
    choices: [
      {
        value: 'successiv' satisfies ContractRevenueMethod,
        label: CONTRACT_REVENUE_METHOD_NAMES.successiv,
        text: null,
      },
      {
        value: 'fardigstallande' satisfies ContractRevenueMethod,
        label: CONTRACT_REVENUE_METHOD_NAMES.fardigstallande,
        text: `${COMPLETED_CONTRACT_CHOICE} ${COMPLETED_CONTRACT_CHOICE_RUNNING}`,
      },
    ],
    // The pågående arbeten register holds the method and each uppdrag's
    // kind and measure: when it states uppdrag for the balansdag the
    // principle is read from it and nothing is asked (one source per
    // answer). Without it, pågående arbete in the books or the register's
    // year asks.
    applicability: (ctx) => (ctx.facts.contractRevenue || ctx.facts.contractsInProgress !== 0 ? 'applies' : 'not_applicable'),
    satisfiedByFacts: (ctx) => Boolean(ctx.facts.contractRevenue),
    hint: () => 'Bokföringen eller registret över pågående arbeten har pågående uppdrag.',
    render: (ctx, answer) => {
      const runningAccountStated = runningAccountRevenueStated(ctx)
      if (ctx.facts.contractRevenue) return contractPrincipleFromRegister(ctx.facts.contractRevenue, runningAccountStated)
      const choice = K3_CONTRACT_CHOICES.find((c) => c.value === answer.choice)
      if (!choice) return null
      if (choice.value === 'fardigstallande' && runningAccountStated) return `Pågående uppdrag: ${COMPLETED_CONTRACT_CHOICE}`
      if (choice.text) return `Pågående uppdrag: ${choice.text}`
      const how = text(answer)
      return how
        ? `Pågående uppdrag: Inkomster från uppdrag redovisas enligt ${contractRevenueMethodInText('successiv')}, i takt med färdigställandegraden. ${how}`
        : null
    },
    missingMessage: 'Ange hur pågående uppdrag redovisas och hur färdigställandegraden fastställs (K3 23.29 b).',
  },
  {
    // K3 23.28 for the ränta and utdelning the year books as income
    // (financialIncome): a holding company's intäkter are often only these,
    // with no nettoomsättning for pr.intakter to describe. Royalty is not
    // read: no account mapping says which accounts hold it.
    id: 'pr.intakter_ranta_utdelning',
    code: 'AR-K3-PRINCIPLES-INTEREST-DIVIDENDS',
    title: 'Ränta och utdelning',
    concept: 'RedovisningsprinciperIntakterRantaRoyaltyUtdelning',
    sources: ['K3 8.3 andra stycket', 'K3 23.28', 'K3 23.29 a', 'K3 2.18'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    applicability: (ctx) =>
      ctx.facts.financialIncome?.interest || ctx.facts.financialIncome?.dividends ? 'applies' : 'not_applicable',
    render: (ctx) => financialIncomePrinciple(ctx.facts.financialIncome),
    missingMessage: 'Principen för ränta och utdelning saknas.',
  },
  {
    id: 'pr.varulager',
    code: 'AR-K3-PRINCIPLES-INVENTORY',
    title: 'Varulager',
    concept: 'RedovisningsprinciperVarulager',
    sources: ['ÅRL 4 kap. 9 §', 'K3 13', 'K3 13.14', 'K3 8.3 andra stycket'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Hur värderas varulagret?',
    choices: [
      {
        value: 'fifo',
        label: 'Lägsta värdets princip, först in först ut',
        text: 'Varulagret värderas till det lägsta av anskaffningsvärdet och nettoförsäljningsvärdet. Anskaffningsvärdet beräknas enligt först in, först ut-principen.',
      },
      {
        value: 'vagt_genomsnitt',
        label: 'Lägsta värdets princip, vägt genomsnitt',
        text: 'Varulagret värderas till det lägsta av anskaffningsvärdet och nettoförsäljningsvärdet. Anskaffningsvärdet beräknas som ett vägt genomsnitt.',
      },
      {
        value: 'inkomstskattelagen',
        label: 'Enligt inkomstskattelagen (K3 13.14)',
        text: 'Varulagret värderas i juridisk person enligt bestämmelserna i inkomstskattelagen (K3 punkt 13.14).',
      },
    ],
    applicability: (ctx) => (ctx.facts.inventory !== 0 ? 'applies' : 'not_applicable'),
    render: (_ctx, answer) => {
      const choice = K3_INVENTORY_CHOICES.find((c) => c.value === answer.choice)
      return choice?.text ? `Varulager: ${choice.text}` : null
    },
    missingMessage: 'Ange hur varulagret värderas (K3 kapitel 13).',
  },
  {
    id: 'pr.utveckling',
    code: 'AR-K3-PRINCIPLES-DEVELOPMENT',
    title: 'Internt upparbetade immateriella tillgångar',
    concept: 'RedovisningsprinciperAktiveringInterntUpparbetadeImmateriellaAnlaggningstillgangar',
    sources: ['K3 18.7', 'K3 18.8', 'K3 18.28 kommentar', 'ÅRL 4 kap. 2 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Har företaget utgifter för internt upparbetade immateriella anläggningstillgångar, till exempel egen utveckling av programvara?',
    choices: [
      {
        value: 'aktiveringsmodellen',
        label: 'Aktiveringsmodellen',
        text: 'Utgifter för internt upparbetade immateriella anläggningstillgångar redovisas enligt aktiveringsmodellen: utgifter i utvecklingsfasen som uppfyller kriterierna i K3 kapitel 18 tas upp som tillgång, och ett motsvarande belopp förs från fritt eget kapital till fond för utvecklingsutgifter.',
      },
      {
        value: 'kostnadsforingsmodellen',
        label: 'Kostnadsföringsmodellen',
        text: 'Utgifter för internt upparbetade immateriella anläggningstillgångar redovisas enligt kostnadsföringsmodellen: de kostnadsförs när de uppkommer.',
      },
    ],
    // The model is the one the company recorded: the setting
    // (companies.development_expenditure_model), else the answer here; never
    // the balances, since 1010-1019 also holds purchased licences. It
    // applies without asking when the register carries the company's own
    // development in the year (developmentAssetsOfYear, as the fond för
    // utvecklingsutgifter reads it); otherwise the person says whether the
    // company has such utgifter, and an answer that it has none stands.
    // Records that disagree are asked about (developmentModelConflict).
    applicability: (ctx) => (ctx.facts.ownDevelopment ? 'applies' : 'ask'),
    satisfiedByFacts: (ctx) => Boolean(ctx.facts.developmentModel),
    conflict: developmentModelConflict,
    hint: developmentModelHint,
    render: (ctx, answer) => {
      const choice = K3_DEVELOPMENT_CHOICES.find((c) => c.value === developmentModelOf(ctx, answer))
      return choice?.text ? `Immateriella tillgångar: ${choice.text}` : null
    },
    missingMessage:
      'Ange om aktiveringsmodellen eller kostnadsföringsmodellen tillämpas för internt upparbetade immateriella tillgångar (K3 18.28 kommentar).',
  },
  {
    id: 'pr.goodwill',
    code: 'AR-K3-PRINCIPLES-GOODWILL',
    title: 'Goodwill',
    concept: 'RedovisningsprinciperAvskrivningImmateriellaAnlaggningstillgangar',
    sources: ['ÅRL 5 kap. 9 §', 'K3 18.20'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    textLabel: 'Ange avskrivningsperioden för goodwill och skälen för den.',
    applicability: (ctx) => (ctx.facts.goodwill !== 0 ? 'applies' : 'not_applicable'),
    render: (_ctx, answer) => (text(answer) ? `Goodwill: ${text(answer)}` : null),
    missingMessage: 'Företaget redovisar goodwill: ange avskrivningsperioden och skälen för den (ÅRL 5 kap. 9 §).',
  },
  {
    // Written when the books hold a nedskrivning K3 kapitel 27 covers, at
    // the start of the year or moved in it: of an immateriell or materiell
    // anläggningstillgång (holdsFixedAssetImpairments), or of andelar i
    // dotter-, intresse- or gemensamt styrda företag (27.1 c,
    // holdsShareImpairments).
    id: 'pr.nedskrivningar',
    code: 'AR-K3-PRINCIPLES-IMPAIRMENT',
    title: 'Nedskrivningar',
    concept: 'RedovisningsprinciperNedskrivningarAnlaggningstillgangar',
    sources: [
      'K3 8.3 andra stycket',
      'ÅRL 4 kap. 5 §',
      'K3 27.1',
      'K3 27.2',
      'K3 27.3',
      'K3 27.5',
      'K3 27.14',
      'K3 27.15',
    ],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    applicability: (ctx) => (ctx.facts.impairments || ctx.facts.shareImpairments ? 'applies' : 'not_applicable'),
    render: (ctx) => impairmentPrinciple(ctx.facts),
    missingMessage: 'Principen för nedskrivningar saknas.',
  },
  {
    // Written when the year books an offentligt bidrag (BAS 3980-3989). It
    // stands right before pr.bidrag, of the same concept: printed together
    // they are one fact.
    id: 'pr.bidrag_intakter',
    code: 'AR-K3-PRINCIPLES-GRANTS-INCOME',
    title: 'Offentliga bidrag som intäkt',
    concept: 'RedovisningsprinciperOffentligaBidrag',
    sources: ['K3 8.3 andra stycket', 'K3 24.3', 'K3 24.4', 'K3 24.6'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    applicability: (ctx) => (ctx.facts.publicGrants ? 'applies' : 'not_applicable'),
    render: () => GRANT_INCOME_PRINCIPLE,
    missingMessage: 'Principen för offentliga bidrag saknas.',
  },
  {
    // K3 24.5 gives two ways for a bidrag to an anläggningstillgång, and the
    // books do not show which one was used: the person says.
    id: 'pr.bidrag',
    code: 'AR-K3-PRINCIPLES-GRANTS',
    title: 'Offentliga bidrag till anläggningstillgångar',
    concept: 'RedovisningsprinciperOffentligaBidrag',
    sources: ['K3 24.5', 'K3 24.8'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Har anläggningstillgångar anskaffats med offentliga bidrag?',
    choices: [
      {
        value: 'minskat_anskaffningsvardet',
        label: 'Bidraget har minskat tillgångens anskaffningsvärde',
        text: 'Offentliga bidrag som avser förvärv av anläggningstillgångar har minskat tillgångarnas anskaffningsvärde. Anskaffningsvärdet i noten om anläggningstillgångar avser det redovisade anskaffningsvärdet (K3 punkt 24.8).',
      },
      {
        value: 'forutbetald_intakt',
        label: 'Bidraget redovisas som förutbetald intäkt',
        text: 'Offentliga bidrag som avser förvärv av anläggningstillgångar redovisas som förutbetald intäkt, som förs till resultaträkningen på ett systematiskt sätt över tillgångarnas nyttjandeperiod (K3 punkt 24.5).',
      },
    ],
    applicability: () => 'ask',
    render: (ctx, answer) => {
      const choice = K3_GRANT_CHOICES.find((c) => c.value === answer.choice)
      if (!choice?.text) return null
      // After the paragraph on bidrag as intäkt it continues it.
      return ctx.facts.publicGrants ? choice.text : `Offentliga bidrag: ${choice.text}`
    },
    missingMessage: 'Ange om anläggningstillgångar har anskaffats med offentliga bidrag och hur bidraget redovisas (K3 24.5).',
  },
  {
    // Pensions as the books show them (pensionsOfYear). A plan financed by
    // premiums is avgiftsbestämd (28.8, 28.12, 28.13), or förmånsbestämd and
    // accounted for as avgiftsbestämd only under the förenklingsregler
    // (28.14 b, 28.18), not under IAS 19 (28.14 a): the books do not show
    // which, so the person says. Any other pension cost or a pension
    // provision is a plan the person describes (28.14, 28.19, 28.21).
    id: 'pr.ersattningar',
    code: 'AR-K3-PRINCIPLES-EMPLOYEE-BENEFITS',
    title: 'Ersättningar till anställda',
    concept: 'RedovisningsprinciperErsattningAnstallda',
    sources: ['K3 8.3 andra stycket', 'K3 28.8', 'K3 28.12', 'K3 28.13', 'K3 28.14', 'K3 28.18'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'typed',
    question: 'Hur redovisas företagets pensionsplaner?',
    textLabel: 'Beskriv hur pensionsåtagandena redovisas.',
    choices: [
      { value: 'avgiftsbestamda', label: 'Alla pensionsplaner är avgiftsbestämda', text: DEFINED_CONTRIBUTION_PLANS },
      {
        value: 'forenklingsregler',
        label: 'Förmånsbestämda planer enligt förenklingsreglerna (K3 punkt 28.14 b)',
        text: SIMPLIFIED_DEFINED_BENEFIT_PLANS,
      },
      { value: 'annat', label: 'Annat (beskriv)', text: null },
    ],
    applicability: (ctx) => (ctx.facts.pensions === 'premiums' || ctx.facts.pensions === 'other' ? 'applies' : 'not_applicable'),
    conflict: pensionConflict,
    hint: (ctx) =>
      ctx.facts.pensions === 'other'
        ? 'Bokföringen har andra pensionskostnader än premier för pensionsförsäkringar (konto 7400-7409 eller 7420-7499) eller en avsättning för pensioner (konto 2210-2219 eller 2230-2239): välj Annat och beskriv hur pensionsåtagandena redovisas.'
        : 'Bokföringen har premier för pensionsförsäkringar och inga andra pensionskostnader. En förmånsbestämd plan redovisas som avgiftsbestämd bara enligt förenklingsreglerna (K3 punkterna 28.14 b och 28.18).',
    render: (_ctx, answer) => {
      const choice = K3_PENSION_CHOICES.find((c) => c.value === answer.choice)
      const how = choice ? (choice.text ?? text(answer)) : null
      return how ? `Ersättningar till anställda: ${how}` : null
    },
    missingMessage: 'Ange hur företagets pensionsplaner redovisas (K3 28.13 och 28.14).',
  },
  {
    id: 'pr.valuta',
    code: 'AR-K3-PRINCIPLES-FX',
    title: 'Fordringar och skulder i utländsk valuta',
    concept: 'RedovisningsprinciperOmrakningRedovisningsvaluta',
    sources: ['K3 8.3A', 'K3 30.3', 'K3 30.7'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'confirmed',
    question: 'Har företaget tillgångar, avsättningar eller skulder i annan valuta än svenska kronor på balansdagen?',
    confirmation:
      'Monetära poster i utländsk valuta är omräknade till balansdagens kurs i bokföringen (K3 punkt 30.3).',
    applicability: () => 'ask',
    render: () =>
      'Utländsk valuta: Monetära poster i utländsk valuta räknas om till balansdagens kurs. Kursdifferenser på rörelsefordringar och rörelseskulder redovisas i rörelseresultatet och övriga kursdifferenser bland finansiella poster.',
    missingMessage: 'Ange om företaget har poster i utländsk valuta och hur de räknats om (K3 8.3A).',
  },
  {
    id: 'pr.anlaggningar',
    code: 'AR-K3-PRINCIPLES-DEPRECIATION',
    title: 'Avskrivningsmetod och nyttjandeperioder',
    sources: ['ÅRL 5 kap. 8 § andra stycket', 'K3 17.23', 'K3 18.28'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    existing: 'Not 1 (linjär avskrivning) och noten Avskrivningar (nyttjandeperioder per balansräkningspost ur anläggningsregistret)',
    applicability: () => 'applies',
    missingMessage: 'Avskrivningsmetod och nyttjandeperioder saknas.',
  },
  {
    id: 'pr.ovriga_principer',
    code: 'AR-K3-PRINCIPLES-OTHER',
    title: 'Skatter och finansiella instrument',
    sources: ['K3 8.3 andra stycket', 'K3 29.3', 'K3 29.4', 'K3 29.9', 'K3 29.37', 'K3 11.13', 'K3 11.24', 'ÅRL 4 kap. 9 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    existing:
      'Not 1 (buildK3RedovisningsPrinciper: aktuell och uppskjuten skatt, de finansiella instrument bokföringen har enligt kapitel 11)',
    applicability: () => 'applies',
    missingMessage: 'Redovisningsprinciperna saknas.',
  },
  {
    // The definition of each key ratio the flerårsöversikt prints, last in
    // note 1, as Bolagsverket's K3 example 1 gives them (k3-key-ratios.ts).
    id: 'pr.nyckeltal',
    code: 'AR-K3-PRINCIPLES-KEY-RATIOS',
    title: 'Nyckeltalsdefinitioner',
    concept: 'Nyckeltalsdefinitioner',
    sources: ['ÅRL 6 kap. 1 § första stycket', 'K3 kapitel 3 kommentar (översikt med nyckeltal)'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'principles',
    producer: 'generated',
    applicability: () => 'applies',
    render: () => keyRatioDefinitions(),
    missingMessage: 'Nyckeltalsdefinitionerna saknas.',
  },

  // ── Noter ───────────────────────────────────────────────────────────────
  {
    id: 'not.avvikelser',
    code: 'AR-K3-NOTE-DEPARTURES',
    title: 'Avvikelser från redovisningsprinciper',
    concept: 'RedovisningsprinciperAvvikelserGrundlaggandePrinciper',
    // ÅRL 2 kap. 3 § has two stycken; the second is the deviation from
    // allmänna råd or rekommendationer (riksdagen's consolidated text; K3
    // chapter 3 quotes it as "andra stycket").
    sources: ['ÅRL 2 kap. 3 § andra stycket', 'ÅRL 2 kap. 4 § andra stycket', 'ÅRL 5 kap. 5 §', 'K3 1.4', 'K3 1.6'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget avvikit från en grundläggande redovisningsprincip (ÅRL 2 kap. 4 §), till exempel genom kvittning, eller från ett allmänt råd eller en rekommendation (ÅRL 2 kap. 3 § andra stycket)?',
    // ÅRL 5 kap. 5 §: the reasons for the deviation and an assessment of its
    // effect on ställning and resultat, and when the deviation is netting,
    // the gross amounts netted against each other.
    textLabel:
      'Ange skälen för avvikelsen och en bedömning av effekten på företagets ställning och resultat. Består avvikelsen i kvittning, ange även de bruttobelopp som har kvittats mot varandra.',
    // A deviation from a grundläggande princip (ÅRL 2 kap. 4 § andra stycket)
    // is this note, tagged with the ÅRL 5 kap. 5 § concept of the K3 element
    // list (rev 2026-08-31, sheet Noter). One from allmänna råd or
    // rekommendationer (ÅRL 2 kap. 3 § andra stycket) has no place in this
    // document: K3 punkt 1.4 says the allmänna råd are applied in full, and
    // punkt 1.6 that a report that does not apply them in full may not say it
    // is prepared under K3, which Accounted's K3 document always says (the
    // banner and note 1). An answer stored before the choices existed names
    // none and is asked again.
    choices: [
      { value: 'grundlaggande_princip', label: 'Från en grundläggande redovisningsprincip (ÅRL 2 kap. 4 §)', text: null },
      { value: 'allmant_rad', label: 'Från ett allmänt råd eller en rekommendation (ÅRL 2 kap. 3 § andra stycket)', text: '' },
    ],
    applicability: () => 'ask',
    // Stops the document, as the going-concern answer does. The block follows
    // the answer: changed to the other deviation or to none, it is gone.
    unsupported: {
      code: 'AR-K3-NOTE-DEPARTURES-UNSUPPORTED',
      message: `En årsredovisning som avviker från K3:s allmänna råd får inte ange att den är upprättad enligt K3 (K3 punkt 1.4 och 1.6), och Accounteds K3-dokument anger alltid det. Upprätta årsredovisningen med redovisningskonsult eller revisor och lämna utkastet som PDF eller SIE-exporten av bokföringen som underlag. ${DEPARTURES_CHANGED_ON_ONE_PAGE}`,
      when: (_ctx, answer) => answer.applies === true && answer.choice === 'allmant_rad',
    },
    render: (_ctx, answer) => text(answer),
    missingMessage:
      'Ange om företaget har avvikit från en grundläggande redovisningsprincip (ÅRL 2 kap. 4 §) eller från ett allmänt råd eller en rekommendation (ÅRL 2 kap. 3 § andra stycket). Vid en avvikelse från en grundläggande redovisningsprincip ska noten ange skälen, en bedömning av effekten på ställning och resultat och, om avvikelsen består i kvittning, de bruttobelopp som har kvittats (ÅRL 5 kap. 5 §).',
  },
  {
    id: 'not.principbyte',
    code: 'AR-K3-NOTE-POLICY-CHANGE',
    title: 'Byte av redovisningsprincip',
    concept: 'RedovisningsprinciperByteRedovisningsprincip',
    sources: ['K3 10.6', 'K3 10.7', 'ÅRL 3 kap. 5 §', 'ÅRL 5 kap. 7 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question: 'Har företaget bytt redovisningsprincip under året?',
    textLabel:
      'Beskriv bytet, justeringsbeloppen för varje påverkad post (eller varför de inte kan beräknas), varför den nya principen ger mer tillförlitlig och relevant information vid ett frivilligt byte, och den bristande jämförbarheten om jämförelsetalen inte räknats om.',
    // The first K3 year after K2 changes its principles under kapitel 35,
    // not kapitel 10: K3 35.1 "Detta kapitel ska endast tillämpas första
    // gången en finansiell rapport upprättas enligt detta allmänna råd", and
    // only a company that applies K3 again after another framework "ska
    // tillämpa reglerna om byte av redovisningsprincip (se kapitel 10)"
    // (kommentar). Its changed principles are the 35.33 note
    // (not.forsta_k3_aret), and its transition verifikat is the year's
    // andrad_redovisningsprincip (K3_TRANSITION_KIND).
    applicability: (ctx) =>
      ctx.firstYear === 'after_k2' ? 'not_applicable' : has(ctx, 'andrad_redovisningsprincip') ? 'applies' : 'ask',
    hint: (ctx) =>
      has(ctx, 'andrad_redovisningsprincip')
        ? 'Eget kapital har justerats för en ändrad redovisningsprincip under året.'
        : null,
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om företaget har bytt redovisningsprincip (K3 10.6-10.7).',
  },
  {
    id: 'not.rattelse',
    code: 'AR-K3-NOTE-ERROR-CORRECTION',
    title: 'Rättelse av fel',
    concept: 'NotRattelseFel',
    sources: ['K3 10.12 tredje stycket', 'K3 10.14'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget rättat ett väsentligt fel från ett tidigare år genom att räkna om ingående balans för detta räkenskapsår?',
    textLabel: 'Beskriv felet och vilken effekt rättelsen har på resultat och ställning (den bristande jämförbarheten).',
    applicability: (ctx) => (has(ctx, 'rattelse_av_fel') ? 'applies' : 'ask'),
    hint: (ctx) => (has(ctx, 'rattelse_av_fel') ? 'Eget kapital har rättats för ett fel under året.' : null),
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om ett väsentligt fel har rättats mot ingående eget kapital (K3 10.14).',
  },
  {
    id: 'not.jamforelsetal',
    code: 'AR-K3-NOTE-COMPARABILITY',
    title: 'Jämförelsetal',
    sources: ['ÅRL 3 kap. 5 § tredje stycket', 'ÅRL 5 kap. 7 §', 'K3 3.5'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Finns det en post vars belopp inte är jämförbart med föregående års, eller där föregående års belopp har anpassats?',
    textLabel: 'Ange posten, varför beloppen inte är jämförbara eller hur jämförelsebeloppet har anpassats.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om något jämförelsebelopp inte är jämförbart eller har anpassats (ÅRL 5 kap. 7 §).',
  },
  {
    id: 'not.exceptionella_poster',
    code: 'AR-K3-NOTE-EXCEPTIONAL',
    title: 'Exceptionella intäkter och kostnader',
    concept: 'NotExceptionellaIntakterKostnader',
    sources: ['ÅRL 5 kap. 19 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget haft intäkter eller kostnader som är exceptionella i fråga om storlek eller förekomst, till exempel stora nedskrivningar, en omstrukturering eller en uppgörelse i en rättstvist?',
    textLabel: 'Ange arten och storleken av varje sådan intäkt eller kostnad.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om företaget har haft exceptionella intäkter eller kostnader (ÅRL 5 kap. 19 §).',
  },
  {
    id: 'not.arrangemang',
    code: 'AR-K3-NOTE-OFF-BALANCE',
    title: 'Ekonomiska arrangemang som inte redovisas i balansräkningen',
    concept: 'NotEkonomiskaArrangemangInteRedovisasBalansrakningen',
    sources: ['ÅRL 5 kap. 17 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget ekonomiska arrangemang som inte redovisas i balansräkningen men är förenade med betydande risker eller fördelar för företaget?',
    textLabel: 'Ange arrangemangens inriktning och kommersiella syfte.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om företaget har ekonomiska arrangemang utanför balansräkningen (ÅRL 5 kap. 17 §).',
  },
  {
    id: 'not.lan_ledande',
    code: 'AR-K3-NOTE-MANAGEMENT-LOANS',
    title: 'Lån till ledande befattningshavare',
    sources: ['ÅRL 5 kap. 18 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget lämnat lån till, eller ställt säkerhet, garanti eller annat åtagande för, en styrelseledamot, styrelsesuppleant, VD eller vice VD?',
    textLabel:
      'Ange lånens storlek, huvudsakliga villkor, räntesatser, återbetalda belopp, säkerheter och åtaganden, befattningshavarens anknytning till företaget och lån som skrivits av.',
    applicability: () => 'ask',
    hint: (ctx) =>
      ctx.facts.shareholderLoans !== 0
        ? 'Balansräkningen har lån till delägare eller närstående (konto 1360-1369 eller 1685).'
        : null,
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om företaget har lån till eller åtaganden för styrelseledamöter eller VD (ÅRL 5 kap. 18 §).',
  },
  {
    id: 'not.koncernataganden',
    code: 'AR-K3-NOTE-GROUP-COMMITMENTS',
    title: 'Åtaganden till förmån för koncernföretag m.fl.',
    sources: ['ÅRL 5 kap. 16 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Har företaget ställda säkerheter, garantier eller ekonomiska åtaganden till förmån för ett koncernföretag, ett intresseföretag eller ett gemensamt styrt företag?',
    textLabel: 'Ange åtagandena och till förmån för vilket företag.',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om företaget har åtaganden till förmån för koncernföretag eller intresseföretag (ÅRL 5 kap. 16 §).',
  },
  {
    id: 'not.eventualforpliktelser_k3',
    code: 'AR-K3-NOTE-CONTINGENT',
    title: 'Eventualförpliktelser',
    sources: ['ÅRL 5 kap. 15 §', 'K3 21.16A', 'K3 21.17A'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'confirmed',
    confirmation:
      'Eventualförpliktelserna anges till en uppskattning av deras finansiella effekt värderad enligt K3 punkt 21.9-21.13, och borgensåtaganden och ansvar som obegränsat ansvarig delägare är medtagna även när sannolikheten för reglering är ytterst liten (K3 punkt 21.16A och 21.17A).',
    applicability: () => 'applies',
    missingMessage:
      'Bekräfta att eventualförpliktelserna är värderade enligt K3 21.16A och att borgensåtaganden alltid är medtagna (K3 21.17A).',
  },
  {
    id: 'not.stallda_sakerheter_k3',
    code: 'AR-K3-NOTE-SECURITIES',
    title: 'Ställda säkerheter',
    sources: ['ÅRL 5 kap. 14 §', 'K3 8.6A'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'confirmed',
    confirmation:
      'Ställda säkerheter anges med redovisat värde för panter och nominellt belopp för inteckningar (K3 punkt 8.6A).',
    applicability: () => 'applies',
    missingMessage: 'Bekräfta att ställda säkerheter anges enligt K3 8.6A.',
  },
  {
    id: 'not.handelser_efter_balansdagen',
    code: 'AR-K3-NOTE-EVENTS-AFTER',
    title: 'Väsentliga händelser efter balansdagen',
    concept: 'NotVasentligaHandelserRakenskapsaretsSlut',
    sources: ['ÅRL 5 kap. 22 §', 'K3 32.4'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question: 'Har det inträffat händelser av väsentlig betydelse för företaget efter räkenskapsårets slut?',
    textLabel:
      'Ange händelsernas art och ekonomiska effekt, eller att effekten inte kan uppskattas (K3 32.4).',
    applicability: () => 'ask',
    render: (_ctx, answer) => text(answer),
    renderNone: 'Inga väsentliga händelser har inträffat efter räkenskapsårets slut.',
    missingMessage: 'Ange om väsentliga händelser har inträffat efter räkenskapsårets slut (ÅRL 5 kap. 22 §).',
  },
  {
    // The tables of the note on anläggningstillgångar give the amounts; what
    // the uppskrivning was used for is in no row, and an uppskrivning used
    // for a fondemission never touches the uppskrivningsfond (ÅRL 4 kap. 6 §).
    id: 'not.uppskrivningar',
    code: 'AR-K3-NOTE-REVALUATION',
    title: 'Uppskrivningar',
    sources: ['ÅRL 5 kap. 8 §', 'ÅRL 4 kap. 6 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    textLabel:
      'Ange vad årets uppskrivningsbelopp har använts till (avsättning till uppskrivningsfonden eller ökning av aktiekapitalet) och hur mycket av det som är oavskrivet vid årets slut.',
    applicability: (ctx) => (ctx.facts.revaluedInYear ? 'applies' : 'not_applicable'),
    render: (_ctx, answer) => text(answer),
    missingMessage:
      'En anläggningstillgång har skrivits upp under året: ange vad uppskrivningsbeloppet har använts till och hur mycket av det som är oavskrivet (ÅRL 5 kap. 8 §).',
  },
  {
    id: 'not.uppskrivningsfond',
    code: 'AR-K3-NOTE-REVALUATION-RESERVE',
    title: 'Uppskrivningsfond',
    concept: 'NotUppskrivningsfond',
    sources: ['ÅRL 5 kap. 11 §', 'K3 6.3 kommentar'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    textLabel:
      'Ange hur avsättningarna till fonden har behandlats skattemässigt, hur belopp som förts från fonden har använts, och det värde som skulle ha redovisats om tillgångarna inte hade skrivits upp.',
    applicability: (ctx) => (ctx.facts.revaluationReserveChanged ? 'applies' : 'not_applicable'),
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Uppskrivningsfonden har ändrats: noten ska lämna sammanställningen i ÅRL 5 kap. 11 §.',
  },
  {
    id: 'not.verkligt_varde',
    code: 'AR-K3-NOTE-FAIR-VALUE',
    title: 'Finansiella instrument värderade till verkligt värde',
    sources: ['ÅRL 4 kap. 14 a-e §§', 'ÅRL 5 kap. 10 och 12 §§', 'K3 kapitel 12'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question: 'Värderar företaget finansiella instrument till verkligt värde enligt ÅRL 4 kap. 14 a § (K3 kapitel 12)?',
    applicability: (ctx) => (ctx.facts.fairValueReserve ? 'applies' : 'ask'),
    unsupported: {
      code: 'AR-K3-FAIR-VALUE-UNSUPPORTED',
      message:
        'Accounteds K3-dokument stöder ännu inte värdering till verkligt värde (K3 kapitel 12, ÅRL 5 kap. 10 och 12 §§): upprätta årsredovisningen med redovisningskonsult eller revisor.',
      when: (ctx, answer) => ctx.facts.fairValueReserve || answer.applies === true,
    },
    render: () => null,
    missingMessage: 'Ange om finansiella instrument värderas till verkligt värde (ÅRL 4 kap. 14 a §).',
  },
  {
    id: 'not.narstaende_publikt',
    code: 'AR-K3-NOTE-RELATED-PARTIES',
    title: 'Transaktioner med närstående',
    concept: 'NotTransaktionerNarstaende',
    sources: ['ÅRL 5 kap. 23 § andra stycket', 'ÅRL 5 kap. 24 §'],
    frameworks: K3,
    sizes: ['smaller'],
    placement: 'note',
    producer: 'typed',
    question:
      'Har bolaget genomfört transaktioner på andra än marknadsmässiga villkor med någon som har ett betydande aktieinnehav eller är styrelseledamot?',
    textLabel: 'Ange transaktionernas art och belopp, närståendeförhållandet och övriga uppgifter som behövs för att bedöma ställningen.',
    applicability: (ctx) => (ctx.facts.publicCompany === true ? 'ask' : 'not_applicable'),
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ett publikt aktiebolag ska ange transaktioner med närstående på andra än marknadsmässiga villkor (ÅRL 5 kap. 23 §).',
  },
  {
    id: 'not.finansiella_anlaggningstillgangar',
    code: 'AR-K3-NOTE-FINANCIAL-FIXED-ASSETS',
    title: 'Finansiella anläggningstillgångar',
    sources: ['ÅRL 5 kap. 8 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'generated',
    existing: 'Noten Finansiella anläggningstillgångar ur bokföringen (ledger-fixed-asset-notes.ts)',
    applicability: (ctx) => (ctx.facts.financialFixedAssets ? 'applies' : 'not_applicable'),
    missingMessage: 'Noten om finansiella anläggningstillgångar saknas.',
  },
  {
    id: 'not.anlaggningstillgangar',
    code: 'AR-K3-NOTE-FIXED-ASSETS',
    title: 'Immateriella och materiella anläggningstillgångar',
    sources: ['ÅRL 5 kap. 8 §', 'K3 17.23', 'K3 18.28'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'generated',
    // The roll-forward is built from the asset register (with nedskrivningar
    // from the ledger): assets in the ledger that the register does not hold
    // leave the note unprinted, which blocks rather than files without it.
    applicability: (ctx) => (ctx.facts.fixedAssetsInLedger ? 'applies' : 'not_applicable'),
    satisfiedByFacts: (ctx) => ctx.facts.fixedAssetNoteFromRegister,
    missingMessage:
      'Bokföringen har immateriella eller materiella anläggningstillgångar men anläggningsregistret saknar dem, så noten om anläggningstillgångar (ÅRL 5 kap. 8 §) kan inte tas fram. Lägg in tillgångarna i anläggningsregistret.',
  },
  {
    id: 'not.medelantal',
    code: 'AR-K3-NOTE-EMPLOYEES',
    title: 'Medelantal anställda',
    sources: ['ÅRL 5 kap. 20 §', 'K3 8.6B'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'generated',
    existing: 'Noten Medelantal anställda (Löner eller angivet antal)',
    applicability: () => 'applies',
    missingMessage: 'Noten om medelantal anställda saknas.',
  },
  {
    id: 'not.langfristiga_skulder',
    code: 'AR-NOTE-LONG-DEBT-UNCONFIRMED',
    title: 'Långfristiga skulder',
    sources: ['ÅRL 5 kap. 13 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'confirmed',
    existing: 'Lagstadgade upplysningar: långfristiga skulder (med bekräftelse)',
    applicability: () => 'applies',
    missingMessage: 'Uppgiften om långfristiga skulder är inte bekräftad.',
  },
  {
    id: 'not.moderforetag',
    code: 'AR-NOTE-PARENT-UNCONFIRMED',
    title: 'Moderföretag',
    sources: ['ÅRL 5 kap. 21 §'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'confirmed',
    existing: 'Lagstadgade upplysningar: koncernförhållanden (med bekräftelse)',
    applicability: () => 'applies',
    missingMessage: 'Uppgiften om moderföretag är inte bekräftad.',
  },
  {
    // The first year the company applies K3 (K3 35.3: "En
    // förstagångstillämpare är ett företag som första gången tillämpar detta
    // allmänna råd vid upprättandet av en finansiell rapport"), generated:
    //   - a new company's first financial report: nothing to restate, no
    //     relief rule applied, no principle changed;
    //   - the first K3 year after K2: what the transition to K3 committed on
    //     the year records (facts.transition, kept in the bokslut's Kontroll
    //     step). K3 35.31: "En förstagångstillämpare ska lämna upplysning om
    //     att det är första gången detta allmänna råd tillämpas. Upplysning
    //     ska även lämnas om vilka lättnadsregler enligt punkterna
    //     35.21-35.30 som har tillämpats." 35.33: "En förstagångstillämpare
    //     ska i not upplysa om vilka redovisningsprinciper som har ändrats.":
    //     the person's text, without which the note is missing. The
    //     transition date is the year's first day because a mindre företag
    //     on this route does not restate the comparatives (35.7 andra
    //     stycket), which ÅRL 3 kap. 5 § fjärde stycket allows "under
    //     förutsättning att upplysningar om den bristande jämförbarheten
    //     lämnas i noterna": the note says so. 35.30 is not among the rules a
    //     transition records (k3_transitions.relief_rules): on this route the
    //     ingångsbalansräkning is already at "ingången av räkenskapsåret",
    //     where 35.30 moves a restatement, so there are no items left
    //     unrestated to name.
    // A first K3 year after K2 without its transition committed is blocked
    // in eligibility.ts (AR-K3-TRANSITION-MISSING), and an unknown history
    // there too (AR-K3-FIRST-YEAR-UNKNOWN): the note has nothing to state.
    // The concept's taxonomy references are ÅRL 3 kap. 5 § andra stycket and
    // K3 35.31-35.33.
    id: 'not.forsta_k3_aret',
    code: 'AR-K3-NOTE-FIRST-YEAR',
    title: 'Första gången K3 tillämpas',
    concept: 'RedovisningsprinciperUpplysningForstaTillampningK3',
    sources: [
      'K3 35.3',
      'K3 35.7 andra stycket',
      'K3 35.31',
      'K3 35.33',
      'ÅRL 3 kap. 5 § fjärde stycket',
      'BFNAR 2012:4 punkt 3',
    ],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'generated',
    applicability: (ctx) =>
      ctx.firstYear === 'new_company' || committedTransition(ctx) ? 'applies' : 'not_applicable',
    satisfiedByFacts: (ctx) => ctx.firstYear !== 'after_k2' || Boolean(committedTransition(ctx)?.changed_principles.trim()),
    render: (ctx) => {
      const transition = committedTransition(ctx)
      return transition ? firstYearAfterK2Note(transition) : NEW_COMPANY_FIRST_YEAR_NOTE
    },
    // Only the first K3 year after K2 can miss it: the principles changed
    // at the transition are not stated.
    missingMessage:
      'Noten om första gången K3 tillämpas ska ange vilka redovisningsprinciper som har ändrats vid övergången till K3 (K3 punkt 35.33). Beskriv dem i bokslutet, steg Kontroll, under Upplysningar om övergången och klicka på Spara upplysningarna.',
  },
  {
    id: 'not.mtf_prospekt',
    code: 'AR-K3-NOTE-MTF-PROSPECTUS',
    title: 'Nya uppgifter enligt prospekt eller upptagandedokument',
    sources: ['ÅRL 5 kap. 18 a § (i kraft 2026-12-05)'],
    frameworks: K3,
    sizes: ALL_SIZES,
    placement: 'note',
    producer: 'typed',
    question:
      'Handlas bolagets aktier på en MTF-plattform efter att bolaget lämnat uppgifter i ett prospekt eller ett upptagandedokument, och finns det nya sådana uppgifter att lämna?',
    textLabel: 'Ange de nya uppgifterna.',
    // Only a publikt aktiebolag can have shares traded on an MTF platform
    // (ABL 1 kap. 7 §), so a private company is never asked.
    applicability: (ctx) => (ctx.facts.publicCompany === true ? 'ask' : 'not_applicable'),
    render: (_ctx, answer) => text(answer),
    missingMessage: 'Ange om bolaget har nya uppgifter att lämna enligt ÅRL 5 kap. 18 a § (aktier på en MTF-plattform).',
  },
]

const K3_REVENUE_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.intakter')?.choices ?? []
const K3_CONTRACT_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.intakter_uppdrag')?.choices ?? []
const K3_GRANT_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.bidrag')?.choices ?? []
const K3_INVENTORY_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.varulager')?.choices ?? []
const K3_DEVELOPMENT_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.utveckling')?.choices ?? []
const K3_PENSION_CHOICES = K3_MINDRE_REQUIREMENTS.find((r) => r.id === 'pr.ersattningar')?.choices ?? []
