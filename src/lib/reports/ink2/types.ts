import type { ArsredovisningUpplysningar } from './arsredovisning-upplysningar'
import type { Ink2ConfirmedFigure } from './confirmed-figures'
import type { Ink2ShareSales } from './share-sales'
import type { EntityType } from '@/types'

/**
 * INK2R: Räkenskapsschema (balance sheet + income statement)
 * Field codes per Skatteverket spec and bas.se/kontoplaner/sru/
 */
export interface INK2RRutor {
  // Balance sheet - Assets (Tillgångar)
  '7201': number  // 2.1  Koncessioner, patent, licenser, varumärken, hyresrätter, goodwill
  '7202': number  // 2.2  Förskott avs. immateriella anläggningstillgångar
  '7214': number  // 2.3  Byggnader och mark
  '7215': number  // 2.4  Maskiner, inventarier, övriga materiella anläggningstillgångar
  '7216': number  // 2.5  Förbättringsutgifter på annans fastighet
  '7217': number  // 2.6  Pågående nyanläggningar, förskott materiella anläggningstillgångar
  '7230': number  // 2.7  Andelar i koncernföretag
  '7231': number  // 2.8  Andelar i intresseföretag och gemensamt styrda företag
  '7233': number  // 2.9  Ägarintressen i övriga företag + andra långfristiga värdepapper
  '7232': number  // 2.10 Fordringar hos koncern-/intresse-/gemensamt styrda företag
  '7234': number  // 2.11 Lån till delägare eller närstående
  '7235': number  // 2.12 Fordringar hos övriga + andra långfristiga fordringar
  '7241': number  // 2.13 Råvaror och förnödenheter
  '7242': number  // 2.14 Varor under tillverkning
  '7243': number  // 2.15 Färdiga varor och handelsvaror
  '7244': number  // 2.16 Övriga lagertillgångar
  '7245': number  // 2.17 Pågående arbeten för annans räkning
  '7246': number  // 2.18 Förskott till leverantörer
  '7251': number  // 2.19 Kundfordringar
  '7252': number  // 2.20 Fordringar koncern/intresse (kortfristiga)
  '7261': number  // 2.21 Fordringar övriga + övriga fordringar
  '7262': number  // 2.22 Upparbetad men ej fakturerad intäkt
  '7263': number  // 2.23 Förutbetalda kostnader och upplupna intäkter
  '7270': number  // 2.24 Andelar i koncernföretag (kortfristiga)
  '7271': number  // 2.25 Övriga kortfristiga placeringar
  '7281': number  // 2.26 Kassa, bank och redovisningsmedel

  // Balance sheet - Equity & Liabilities (Eget kapital och skulder)
  '7301': number  // 2.27 Bundet eget kapital
  '7302': number  // 2.28 Fritt eget kapital
  '7321': number  // 2.29 Periodiseringsfonder
  '7322': number  // 2.30 Ackumulerade överavskrivningar
  '7323': number  // 2.31 Övriga obeskattade reserver
  '7331': number  // 2.32 Avsättningar för pensioner enl. tryggandelagen
  '7332': number  // 2.33 Övriga avsättningar för pensioner
  '7333': number  // 2.34 Övriga avsättningar
  '7350': number  // 2.35 Obligationslån
  '7351': number  // 2.36 Checkräkningskredit (långfristig)
  '7352': number  // 2.37 Övriga skulder till kreditinstitut (långfristiga)
  '7353': number  // 2.38 Skulder koncern/intresse (långfristiga)
  '7354': number  // 2.39 Övriga skulder (långfristiga)
  '7360': number  // 2.40 Checkräkningskredit (kortfristig)
  '7361': number  // 2.41 Övriga skulder till kreditinstitut (kortfristiga)
  '7362': number  // 2.42 Förskott från kunder
  '7363': number  // 2.43 Pågående arbeten (skuldsida)
  '7364': number  // 2.44 Fakturerad men ej upparbetad intäkt
  '7365': number  // 2.45 Leverantörsskulder
  '7366': number  // 2.46 Växelskulder
  '7367': number  // 2.47 Skulder koncern/intresse (kortfristiga)
  '7369': number  // 2.48 Övriga skulder (kortfristiga)
  '7368': number  // 2.49 Skatteskulder
  '7370': number  // 2.50 Upplupna kostnader och förutbetalda intäkter

  // Income statement (Resultaträkning)
  '7410': number  // 3.1  Nettoomsättning
  '7411': number  // 3.2  Förändring av lager (net positive)
  '7510': number  // 3.2  Förändring av lager (net negative, absolute)
  '7412': number  // 3.3  Aktiverat arbete för egen räkning
  '7413': number  // 3.4  Övriga rörelseintäkter
  '7511': number  // 3.5  Råvaror och förnödenheter
  '7512': number  // 3.6  Handelsvaror
  '7513': number  // 3.7  Övriga externa kostnader
  '7514': number  // 3.8  Personalkostnader
  '7515': number  // 3.9  Av- och nedskrivningar materiella/immateriella
  '7516': number  // 3.10 Nedskrivningar omsättningstillgångar
  '7517': number  // 3.11 Övriga rörelsekostnader
  '7414': number  // 3.12 Resultat från andelar i koncernföretag (net positive)
  '7518': number  // 3.12 Resultat från andelar i koncernföretag (net negative, absolute)
  '7415': number  // 3.13 Resultat från andelar i intresseföretag (net positive)
  '7519': number  // 3.13 Resultat från andelar i intresseföretag (net negative, absolute)
  '7423': number  // 3.14 Resultat från övriga företag med ägarintresse (net positive)
  '7530': number  // 3.14 Resultat från övriga företag med ägarintresse (net negative, absolute)
  '7416': number  // 3.15 Resultat från övriga finansiella anläggningstillgångar (net positive)
  '7520': number  // 3.15 Resultat från övriga finansiella anläggningstillgångar (net negative, absolute)
  '7417': number  // 3.16 Övriga ränteintäkter och liknande
  '7521': number  // 3.17 Nedskrivningar finansiella anläggningstillgångar
  '7522': number  // 3.18 Räntekostnader och liknande
  '7524': number  // 3.19 Lämnade koncernbidrag
  '7419': number  // 3.20 Mottagna koncernbidrag
  '7420': number  // 3.21 Återföring av periodiseringsfond
  '7525': number  // 3.22 Avsättning till periodiseringsfond
  '7421': number  // 3.23 Förändring av överavskrivningar (net positive)
  '7526': number  // 3.23 Förändring av överavskrivningar (net negative, absolute)
  '7422': number  // 3.24 Övriga bokslutsdispositioner (net positive)
  '7527': number  // 3.24 Övriga bokslutsdispositioner (net negative, absolute)
  '7528': number  // 3.25 Skatt på årets resultat
  '7450': number  // 3.26 Årets resultat, vinst (positive)
  '7550': number  // 3.27 Årets resultat, förlust (positive = loss)
}

export type INK2RSRUCode = keyof INK2RRutor

/**
 * INK2: Huvudblankett (main declaration, page 1)
 */
export interface INK2Rutor {
  '7011': string  // Räkenskapsår fr.o.m. (YYYYMMDD)
  '7012': string  // Räkenskapsår t.o.m. (YYYYMMDD)
  '7104': number  // 1.1 Överskott av näringsverksamhet
  '7114': number  // 1.2 Underskott av näringsverksamhet (INK2S 4.16 plus 4.14c)
  '7132': number  // 1.4 Underlag för särskild löneskatt på pensionskostnader
  '7133': number  // 1.5 Negativt underlag för särskild löneskatt på pensionskostnader
}

/**
 * INK2S: Skattemässiga justeringar (page 4)
 * Auto-derived fields plus the tax adjustments saved in the year-end flow.
 */
export interface INK2SRutor {
  '7011': string  // Räkenskapsår fr.o.m. (YYYYMMDD)
  '7012': string  // Räkenskapsår t.o.m. (YYYYMMDD)
  '7650': number  // 4.1  Årets resultat, vinst
  '7750': number  // 4.2  Årets resultat, förlust
  '7651': number  // 4.3a Skatt på årets resultat (ej avdragsgill)
  '7652': number  // 4.3b Nedskrivning av finansiella tillgångar
  '7653': number  // 4.3c Andra ej avdragsgilla kostnader
  '7753': number  // 4.5b Utdelning
  '7754': number  // 4.5c Andra ej skattepliktiga intäkter
  '7654': number  // 4.6a Schablonintäkt på periodiseringsfonder vid beskattningsårets ingång
  '7673': number  // 4.6d Uppräknat belopp vid återföring av periodiseringsfond
  '7755': number  // 4.7a Avyttring av delägarrätter: bokförd vinst
  '7656': number  // 4.7b Avyttring av delägarrätter: bokförd förlust
  '7658': number  // 4.7e Kapitalvinst för beskattningsåret
  '7757': number  // 4.7f Kapitalförlust som ska dras av
  '7758': number  // 4.8a Andel i handelsbolag: bokförd intäkt/vinst (a sold andel)
  '7660': number  // 4.8c Andel i handelsbolag: bokförd kostnad/förlust (a sold andel)
  '7763': number  // 4.14a Outnyttjat underskott från föregående beskattningsår
  '7671': number  // 4.14b Reduktion av outnyttjat underskott: beloppsspärr, ackord eller konkurs
  '7672': number  // 4.14c Reduktion av outnyttjat underskott: koncernbidragsspärr m.m. (även i punkt 1.2, INK2 7114)
  '7666': number  // 4.9 (+) Skattemässig justering för avskrivning på byggnader och annan fast egendom
  '7765': number  // 4.9 (-) Skattemässig justering för avskrivning på byggnader och annan fast egendom
  '7670': number  // 4.15 Överskott, flyttas till punkt 1.1 (INK2 7104)
  '7770': number  // 4.16 Underskott, flyttas till punkt 1.2 (INK2 7114)
}

/**
 * The INK2S 4.9 rows as the form names them (Skatteverket's label, Swedish
 * in every locale): the book depreciation on fast egendom against the tax
 * plan, filed net.
 */
export function ink2sBuildingRows(
  ink2s: Pick<INK2SRutor, '7666' | '7765'>,
): { field: '7666' | '7765'; label: string; amount: number }[] {
  return ([
    ['7666', 'Skattemässig justering för avskrivning på byggnader och annan fast egendom (+)'],
    ['7765', 'Skattemässig justering för avskrivning på byggnader och annan fast egendom (-)'],
  ] as const)
    .filter(([field]) => ink2s[field] > 0)
    .map(([field, label]) => ({ field, label, amount: ink2s[field] }))
}

/**
 * The INK2S 4.6a row as the form names it (Skatteverket's label, Swedish in
 * every locale); empty when there is no schablonintäkt to show.
 */
export function ink2sSchablonintaktRows(
  ink2s: Pick<INK2SRutor, '7654'>,
): { field: '7654'; label: string; amount: number }[] {
  if (!(ink2s['7654'] > 0)) return []
  return [{
    field: '7654',
    label: 'Beräknad schablonintäkt på periodiseringsfonder vid beskattningsårets ingång',
    amount: ink2s['7654'],
  }]
}

/**
 * The INK2S rows filed beside the catch-alls 4.3c and 4.5c, and the 4.6d
 * uppräkning, as the form names them (Skatteverket's labels, Swedish in every
 * locale); only the rows with an amount.
 */
export function ink2sSplitAdjustmentRows(
  ink2s: Pick<INK2SRutor, '7652' | '7753' | '7673'>,
): { field: '7652' | '7753' | '7673'; code: string; label: string; amount: number }[] {
  return ([
    ['7652', '4.3b', 'Nedskrivning av finansiella tillgångar'],
    ['7753', '4.5b', 'Utdelning'],
    ['7673', '4.6d', 'Uppräknat belopp vid återföring av periodiseringsfond'],
  ] as const)
    .filter(([field]) => ink2s[field] > 0)
    .map(([field, code, label]) => ({ field, code, label, amount: ink2s[field] }))
}

/**
 * INK2S 4.7 a, b, e and f and 4.8 a and c as the form names them
 * (Skatteverket's labels, Swedish in every locale): the sales of aktier,
 * andra delägarrätter and handelsbolagsandelar (./share-sales); only the rows
 * with an amount.
 */
export function ink2sShareSaleRows(
  ink2s: Pick<INK2SRutor, '7755' | '7656' | '7658' | '7757' | '7758' | '7660'>,
): { field: '7755' | '7656' | '7658' | '7757' | '7758' | '7660'; code: string; label: string; amount: number }[] {
  return ([
    ['7755', '4.7a', 'Avyttring av delägarrätter: bokförd vinst'],
    ['7656', '4.7b', 'Avyttring av delägarrätter: bokförd förlust'],
    ['7658', '4.7e', 'Kapitalvinst för beskattningsåret'],
    ['7757', '4.7f', 'Kapitalförlust som ska dras av'],
    ['7758', '4.8a', 'Andel i handelsbolag: bokförd intäkt/vinst'],
    ['7660', '4.8c', 'Andel i handelsbolag: bokförd kostnad/förlust'],
  ] as const)
    .filter(([field]) => ink2s[field] > 0)
    .map(([field, code, label]) => ({ field, code, label, amount: ink2s[field] }))
}

/**
 * INK2S 4.14 a-c as the form names them (Skatteverket's labels, Swedish in
 * every locale): the deficit brought forward and the two reductions, 4.14 c
 * also on 1.2; only the rows with an amount.
 */
export function ink2sDeficitRows(
  ink2s: Pick<INK2SRutor, '7763' | '7671' | '7672'>,
): { field: '7763' | '7671' | '7672'; code: string; label: string; amount: number }[] {
  return ([
    ['7763', '4.14a', 'Outnyttjat underskott från föregående beskattningsår'],
    ['7671', '4.14b', 'Reduktion med hänsyn till beloppsspärr, ackord eller konkurs'],
    ['7672', '4.14c', 'Reduktion med hänsyn till koncernbidragsspärr m.m. (även i punkt 1.2)'],
  ] as const)
    .filter(([field]) => ink2s[field] > 0)
    .map(([field, code, label]) => ({ field, code, label, amount: ink2s[field] }))
}

/**
 * INK2 page 1, points 1.1 and 1.2, as the form names them: 1.1 the 4.15
 * överskott, 1.2 the 4.16 underskott plus 4.14 c, so a year with a
 * koncernbidragsspärr can carry both. With neither, 1.2 at zero.
 */
export function ink2ResultRows(
  ink2: Pick<INK2Rutor, '7104' | '7114'>,
): { field: '7104' | '7114'; label: string; amount: number }[] {
  const rows = ([
    ['7104', 'Överskott (punkt 1.1)'],
    ['7114', 'Underskott (punkt 1.2)'],
  ] as const)
    .filter(([field]) => ink2[field] > 0)
    .map(([field, label]) => ({ field, label, amount: ink2[field] }))
  return rows.length > 0 ? rows : [{ field: '7114', label: 'Underskott (punkt 1.2)', amount: 0 }]
}

/**
 * INK2 page 1, points 1.4 and 1.5, as the form names them; only the rows with
 * an amount.
 */
export function ink2PensionTaxRows(
  ink2: Pick<INK2Rutor, '7132' | '7133'>,
): { field: '7132' | '7133'; code: string; label: string; amount: number }[] {
  return ([
    ['7132', '1.4', 'Underlag för särskild löneskatt på pensionskostnader'],
    ['7133', '1.5', 'Negativt underlag för särskild löneskatt på pensionskostnader'],
  ] as const)
    .filter(([field]) => ink2[field] > 0)
    .map(([field, code, label]) => ({ field, code, label, amount: ink2[field] }))
}

// Account mapping configuration for INK2R
export interface INK2AccountMapping {
  sruCode: INK2RSRUCode
  description: string
  section: 'assets' | 'equity_liabilities' | 'income_statement'
  normalBalance: 'debit' | 'credit' | 'net'
  accountRanges: Array<{
    start: string
    end: string
    exclude?: string[]
  }>
}

// Company info for SRU file generation
export interface INK2CompanyInfo {
  companyName: string
  orgNumber: string | null
  entityType: EntityType
  addressLine1: string | null
  postalCode: string | null
  city: string | null
  email: string | null
}

// INK2 declaration response (includes all three blankett sections)
export interface INK2Declaration {
  fiscalYear: {
    id: string
    name: string
    start: string
    end: string
    isClosed: boolean
  }
  ink2: INK2Rutor
  ink2r: INK2RRutor
  ink2s: INK2SRutor
  breakdown: Record<INK2RSRUCode, {
    accounts: Array<{
      accountNumber: string
      accountName: string
      amount: number
    }>
    total: number
  }>
  totals: {
    totalAssets: number
    totalEquityLiabilities: number
    operatingResult: number
    /**
     * Årets resultat: after bokslutsdispositioner AND skatt. Named for what it
     * is; it was called resultAfterFinancial, which is a different subtotal
     * (and the name build-data.ts correctly uses for 602-style figures).
     */
    aretsResultat: number
  }
  /**
   * Årets resultat from the same rows before each drops its öre: what the
   * resultatavslut of a closed year must have put on 2090-2099. The filed rows
   * are a few kronor from it in books that tie.
   */
  resultWithOre: number
  /**
   * How much of årets resultat the books have not moved to equity, with its
   * öre: the whole result until the bokslut, 0 after it. INK2R as it is filed
   * lacks it; totals.totalEquityLiabilities has it added, so that the page can
   * be followed during the year.
   */
  resultNotInEquity: number
  companyInfo: INK2CompanyInfo
  /**
   * Upplysningar om årsredovisningen (SFL 31 kap. 9 §), INK2S 8040/8041
   * (prepared with an uppdragstagare) and 8044/8045 (föremål för revision);
   * null when not known, and then neither box of the pair is filed.
   */
  arsredovisningUpplysningar: ArsredovisningUpplysningar
  /**
   * INK2S figures the user confirms (4.17 and 4.18 värdeminskningsavdrag,
   * 8020 and 8021, with such assets in the register; 4.20 Lån från
   * aktieägare, 8026, for an aktiebolag; 4.21 Pensionskostnader, 8022): the
   * proposal from the books and the confirmed amount, which alone is filed.
   */
  confirmedFigures: Ink2ConfirmedFigure[]
  /**
   * INK2S 4.7 (and 4.8 a/c): each verifikat that books a result on a
   * share-sale account, with the company's answer to what was sold, and 4.7 e
   * and f to confirm when a sale is taxed (./share-sales).
   */
  shareSales: Ink2ShareSales
  /** The SKV269 edition whose field table the file follows, e.g. '2026P4' (field-table.ts). */
  fieldTableEdition: string
  warnings: string[]
  /**
   * Why the SRU file is refused: the form does not tie to the books (an
   * account without an SRU field, or a balance sheet more than 2 kr apart, or
   * a closed year's result that far from what its resultatavslut put on
   * 2090-2099, before the rows drop their öre: ../declaration-tie.ts), or the
   * register names the company as a form that files another return
   * (lib/company/registered-form.ts). Empty when it can be filed; each text is
   * also in warnings.
   */
  sruBlockers: string[]
  /**
   * The accounts with a balance that no INK2R field takes, each also named in
   * sruBlockers, with the fields the company may choose between for it
   * and the proposed one (field-choices.ts). Set by the engine; optional only so that a
   * declaration built by hand need not carry it.
   */
  unmappedAccounts?: Ink2UnmappedAccount[]
}

/** An account whose balance no INK2R field takes. */
export interface Ink2UnmappedAccount {
  accountNumber: string
  /** Empty when the chart has no name for it. */
  accountName: string
  /** The balance, debit positive, with its öre. */
  balance: number
  /** The account is in the company's chart, so its SRU code can be saved. */
  inChart: boolean
  /** The fields to choose between, in the form's order; none means rebook the balance (field-choices.ts). */
  choices: INK2RSRUCode[]
  /** The field of the årsredovisning's post for the account, proposed on the INK2 page; null when there is none. */
  suggested: INK2RSRUCode | null
}

// SRU file types: no longer shared with NE-bilaga since the structure
// is fundamentally different (INFO.SRU + BLANKETTER.SRU two-file format)
export interface SRUSubmission {
  infoSru: string
  blanketterSru: string
  generatedAt: string
}

// ---- UI display helpers ----

export const INK2R_ASSET_CODES: INK2RSRUCode[] = [
  '7201', '7202', '7214', '7215', '7216', '7217',
  '7230', '7231', '7233', '7232', '7234', '7235',
  '7241', '7242', '7243', '7244', '7245', '7246',
  '7251', '7252', '7261', '7262', '7263',
  '7270', '7271', '7281',
]

export const INK2R_EQUITY_LIABILITY_CODES: INK2RSRUCode[] = [
  '7301', '7302',
  '7321', '7322', '7323',
  '7331', '7332', '7333',
  '7350', '7351', '7352', '7353', '7354',
  '7360', '7361', '7362', '7363', '7364', '7365', '7366', '7367', '7369', '7368',
  '7370',
]

export const INK2R_INCOME_CODES: INK2RSRUCode[] = [
  '7410', '7411', '7510', '7412', '7413',
  '7511', '7512', '7513', '7514', '7515', '7516', '7517',
  '7414', '7518', '7415', '7519', '7423', '7530', '7416', '7520', '7417',
  '7521', '7522',
  '7524', '7419', '7420', '7525', '7421', '7526', '7422', '7527',
  '7528',
  '7450', '7550',
]

/**
 * INK2R rows with a plus box and a minus box. The engine orients each post so
 * positive means income; when the net comes out negative the absolute value
 * is filed in the minus-box field instead (BAS kopplingstabell "Om netto -").
 */
export const INK2R_SIGN_TWINS: ReadonlyArray<readonly [positive: INK2RSRUCode, negative: INK2RSRUCode]> = [
  ['7411', '7510'],
  ['7414', '7518'],
  ['7415', '7519'],
  ['7423', '7530'],
  ['7416', '7520'],
  ['7420', '7525'],
  ['7421', '7526'],
  ['7422', '7527'],
]

export const INK2R_RUTA_LABELS: Record<INK2RSRUCode, string> = {
  // Assets
  '7201': 'Koncessioner, patent, licenser, varumärken, goodwill',
  '7202': 'Förskott immateriella anläggningstillgångar',
  '7214': 'Byggnader och mark',
  '7215': 'Maskiner och inventarier',
  '7216': 'Förbättringsutgifter på annans fastighet',
  '7217': 'Pågående nyanläggningar och förskott',
  '7230': 'Andelar i koncernföretag',
  '7231': 'Andelar i intresseföretag',
  '7233': 'Ägarintressen i övriga företag',
  '7232': 'Fordringar koncern-/intresseföretag',
  '7234': 'Lån till delägare eller närstående',
  '7235': 'Övriga långfristiga fordringar',
  '7241': 'Råvaror och förnödenheter',
  '7242': 'Varor under tillverkning',
  '7243': 'Färdiga varor och handelsvaror',
  '7244': 'Övriga lagertillgångar',
  '7245': 'Pågående arbeten för annans räkning',
  '7246': 'Förskott till leverantörer',
  '7251': 'Kundfordringar',
  '7252': 'Fordringar koncern/intresse (kortfristiga)',
  '7261': 'Övriga fordringar',
  '7262': 'Upparbetad men ej fakturerad intäkt',
  '7263': 'Förutbetalda kostnader och upplupna intäkter',
  '7270': 'Andelar i koncernföretag (kortfristiga)',
  '7271': 'Övriga kortfristiga placeringar',
  '7281': 'Kassa, bank och redovisningsmedel',
  // Equity & Liabilities
  '7301': 'Bundet eget kapital',
  '7302': 'Fritt eget kapital',
  '7321': 'Periodiseringsfonder',
  '7322': 'Ackumulerade överavskrivningar',
  '7323': 'Övriga obeskattade reserver',
  '7331': 'Pensionsavsättningar (tryggandelagen)',
  '7332': 'Övriga pensionsavsättningar',
  '7333': 'Övriga avsättningar',
  '7350': 'Obligationslån',
  '7351': 'Checkräkningskredit (långfristig)',
  '7352': 'Övriga skulder kreditinstitut (långfristiga)',
  '7353': 'Skulder koncern/intresse (långfristiga)',
  '7354': 'Övriga skulder (långfristiga)',
  '7360': 'Checkräkningskredit (kortfristig)',
  '7361': 'Övriga skulder kreditinstitut (kortfristiga)',
  '7362': 'Förskott från kunder',
  '7363': 'Pågående arbeten (skuldsida)',
  '7364': 'Fakturerad men ej upparbetad intäkt',
  '7365': 'Leverantörsskulder',
  '7366': 'Växelskulder',
  '7367': 'Skulder koncern/intresse (kortfristiga)',
  '7369': 'Övriga skulder (kortfristiga)',
  '7368': 'Skatteskulder',
  '7370': 'Upplupna kostnader och förutbetalda intäkter',
  // Income statement
  '7410': 'Nettoomsättning',
  '7411': 'Förändring av lager',
  '7510': 'Förändring av lager (minskning)',
  '7412': 'Aktiverat arbete för egen räkning',
  '7413': 'Övriga rörelseintäkter',
  '7511': 'Råvaror och förnödenheter',
  '7512': 'Handelsvaror',
  '7513': 'Övriga externa kostnader',
  '7514': 'Personalkostnader',
  '7515': 'Av- och nedskrivningar',
  '7516': 'Nedskrivningar omsättningstillgångar',
  '7517': 'Övriga rörelsekostnader',
  '7414': 'Resultat andelar koncernföretag',
  '7518': 'Resultat från andelar i koncernföretag (negativt)',
  '7415': 'Resultat andelar intresseföretag',
  '7519': 'Resultat från andelar i intresseföretag (negativt)',
  '7423': 'Resultat övriga ägarintresse',
  '7530': 'Resultat från övriga företag med ägarintresse (negativt)',
  '7416': 'Övriga finansiella anläggningstillgångar',
  '7520': 'Resultat från övriga finansiella anläggningstillgångar (negativt)',
  '7417': 'Ränteintäkter',
  '7521': 'Nedskrivningar finansiella anläggningstillgångar',
  '7522': 'Räntekostnader',
  '7524': 'Lämnade koncernbidrag',
  '7419': 'Mottagna koncernbidrag',
  '7420': 'Återföring av periodiseringsfond',
  '7525': 'Avsättning till periodiseringsfond',
  '7421': 'Förändring av överavskrivningar',
  '7526': 'Förändring av överavskrivningar (negativt)',
  '7422': 'Övriga bokslutsdispositioner',
  '7527': 'Övriga bokslutsdispositioner (negativt)',
  '7528': 'Skatt på årets resultat',
  '7450': 'Årets resultat (vinst)',
  '7550': 'Årets resultat (förlust)',
}

/**
 * The labels Skatteverket changed in an edition, from that edition on; the
 * map above holds the 2025P4 wording. Every INK2R label an edition changes
 * has an entry here (field-table.test.ts compares the editions' tables).
 */
export const INK2R_RUTA_LABEL_CHANGES: Readonly<Record<string, Partial<Record<INK2RSRUCode, string>>>> = {
  '2026P4': {
    '7202': 'Pågående förbättringar och förskott, immateriella anläggningstillgångar',
    '7351': 'Kontokredit (långfristig)',
    '7360': 'Kontokredit (kortfristig)',
  },
}

/** The ruta's label in the edition the declaration follows (INK2Declaration.fieldTableEdition). */
export function ink2rRutaLabel(code: INK2RSRUCode, edition: string): string {
  let label = INK2R_RUTA_LABELS[code]
  for (const changed of Object.keys(INK2R_RUTA_LABEL_CHANGES).sort()) {
    if (changed > edition) break
    label = INK2R_RUTA_LABEL_CHANGES[changed][code] ?? label
  }
  return label
}
