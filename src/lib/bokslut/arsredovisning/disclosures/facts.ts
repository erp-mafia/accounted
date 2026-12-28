/**
 * What the books say that a disclosure requirement needs to know: balances
 * at year end on a few BAS ranges, the kinds of equity movements of the year,
 * and the asset register. Pure: build-data collects the inputs.
 *
 * Extension point: a phase that can tell more from the books adds an
 * optional field here and sets it where the facts are collected (one call in
 * build-data.ts). A requirement that reads it treats a missing field as "not
 * known from the books" and asks the user instead. Planned:
 *   - P2: `deferredTax` (temporary differences, 1370 included, K3 29),
 *     `components` figures.
 * `transition` (the first K3 year after K2, K3 kapitel 35) is fed.
 */
import type { TrialBalanceRow } from '@/types'
import type { K3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'
import type { DevelopmentModel } from '@/lib/bokslut/assets/development-model'
import { isBasInterestIncomeAccount } from '@/lib/bookkeeping/result-account-ranges'
import { isSlpPensionAccount } from '@/lib/bookkeeping/slp-lines'
import type { ContractInput, ContractRevenueMethod } from '@/lib/bokslut/pagaende-arbeten/calculator'
import type { ContractRevenueDisclosures } from '@/lib/bokslut/pagaende-arbeten/disclosures'
import { NETTOOMSATTNING_RANGES } from '@/lib/reports/income-definitions'
import type { EquityMovementKind } from '../equity-kinds'
import type { EquitySpecification, UnclassifiedEquityEntry } from '../equity-specification'

interface Range {
  start: string
  end: string
}

/**
 * The finansiella leasingavtal the register holds capitalised on the
 * balansdag (leasing/register.ts, capitalisedFinanceLeases): the carrying
 * amount of the leased assets per balance sheet post.
 */
export interface FinanceLeaseFact {
  /**
   * The register booked the year and every year before it since the leases
   * began (finance_lease_postings), so the carrying amounts are the books' own.
   */
  yearsBooked: boolean
  /** Per balance sheet post of the leased assets, in K3's order of the posts; post null when the account maps to none. */
  posts: ReadonlyArray<{ post: string | null; label: string; amount: number }>
}

/**
 * The leased assets of the year as the K3 principle on leasing reads them
 * (leasing/register.ts): whether the books or the register hold a
 * capitalised finansiellt leasingavtal, what the BAS leased-asset accounts
 * hold that the register did not book, and the company's choice of
 * capitalisation.
 */
export interface LeasedAssetsFact {
  /**
   * The register capitalised a lease that ran in the year
   * (capitalisedInYear), or a BAS leased-asset account holds assets the
   * register did not book (leasedAssetsOutsideRegister).
   */
  capitalised: boolean
  /**
   * The balance sheet holds leased assets on the balansdag: a lease the
   * register capitalises then (capitalisedFinanceLeases) or an amount
   * outside the register. Absent, read as capitalised.
   */
  onBalansdag?: boolean
  /** Per BAS leased-asset account (1217, 1227), the amount on the books the register did not book. */
  outsideRegister: ReadonlyArray<{ account: string; amount: number }>
  /**
   * The company chose to take up its finansiella leasingavtal as tillgång
   * and skuld (company_settings.finance_lease_capitalisation), against the
   * relief of K3 20.29.
   */
  capitalisationChosen: boolean
}

export interface DisclosureFacts {
  /** 1070-1079 at year end (debit-positive, kronor). */
  goodwill: number
  /** 1010-1019 at year end. */
  capitalizedDevelopment: number
  /** 1400-1469 and 1490-1499 at year end. */
  inventory: number
  /**
   * Pågående arbeten för annans räkning, read as zero or not: the absolute
   * closing amounts on 1470-1479 (asset) and 2430-2439 (liability), plus
   * the number of uppdrag in the pågående arbeten register's year that its
   * notes give (contractRevenueOfYear), whose successiv positions are on
   * 1620 and 2450.
   */
  contractsInProgress: number
  /** 1360-1369 and 1685 at year end: loans to owners or närstående. */
  shareholderLoans: number
  /** Egna aktier (2094) held or moved during the year. */
  ownShares: boolean
  /** Buildings or land improvements: 1110-1119, 1150-1159, or register categories building / land_improvement. */
  buildingAssets: boolean
  /** A register asset split into K3 components. */
  componentAssets: boolean
  /** Any finansiell anläggningstillgång (13xx) at the start or end of the year. */
  financialFixedAssets: boolean
  /** Immateriella or materiella anläggningstillgångar (1000-1299) in the ledger at the start or end of the year. */
  fixedAssetsInLedger: boolean
  /** The ÅRL 5:8 roll-forward note was printed from the asset register. */
  fixedAssetNoteFromRegister: boolean
  /** Fond för verkligt värde (2096) held or moved. */
  fairValueReserve: boolean
  /** Uppskrivningsfond (2085) changed during the year in size or sammansättning (ÅRL 5 kap. 11 §). */
  revaluationReserveChanged: boolean
  /** A note on anläggningstillgångar shows an uppskrivning of the year; absent when not read. */
  revaluedInYear?: boolean
  /** Kinds of equity movements of the year (equity-specification.ts). */
  equityKinds: readonly EquityMovementKind[]
  /** Equity verifikat the ledger could not classify. */
  equityUnclassified: readonly UnclassifiedEquityEntry[]
  /** Eget kapital below half the registered aktiekapital (ABL 25 kap. 13 §). */
  equityBelowHalfShareCapital: boolean
  /** The company is a publikt aktiebolag (profile answer, null unanswered). */
  publicCompany: boolean | null

  // ── Absent when not read (a requirement then asks, or does not apply) ─
  /**
   * K3 18.7: the model for internally generated intangibles the company
   * recorded (companies.development_expenditure_model); absent when it
   * recorded none. Never read from the balances: 1010-1019 also holds
   * purchased licences (development-fund.ts).
   */
  developmentModel?: 'aktiveringsmodellen' | 'kostnadsforingsmodellen'
  /** The company's transition to K3 (K3 kapitel 35) as this year reads it; null when none is started. */
  transition?: K3TransitionForYear | null
  /** K3 20.12 a: the register's capitalised finansiella leasingavtal; absent or null when it holds none. */
  financeLeases?: FinanceLeaseFact | null
  /** K3 20.5 and 20.29: the leased assets in the books and the register; absent when not read. */
  leasedAssets?: LeasedAssetsFact
  /** The asset register carries the company's own development in the year (developmentAssetsOfYear). */
  ownDevelopment?: boolean
  /** Nettoomsättning (3000-3799) booked in the year, before the resultatavslut. */
  netRevenue?: boolean
  /** Erhållna offentliga bidrag (BAS 3980-3989) booked in the year, before the resultatavslut. */
  publicGrants?: boolean
  /** The year's pension costs and provisions as the books show them before the resultatavslut (pensionsOfYear). */
  pensions?: 'none' | 'premiums' | 'other'
  /** Nedskrivningar of immateriella or materiella anläggningstillgångar on the books at the start of the year or moved in it. */
  impairments?: boolean
  /** Nedskrivningar of andelar i dotter-, intresse- or gemensamt styrda företag, likewise (holdsShareImpairments). */
  shareImpairments?: boolean
  /**
   * Ränta and utdelning booked as income in the year, before the
   * resultatavslut (K3 23.28): interest on the BAS ränteintäkter accounts
   * (isBasInterestIncomeAccount), dividends on those the kassaflödesanalys
   * shows as erhållen utdelning.
   */
  financialIncome?: { interest: boolean; dividends: boolean }
  /** The pågående arbeten register's uppdrag stated for the balansdag; null when it holds none. */
  contractRevenue?: ContractRevenueFacts | null
}

/**
 * What the pågående arbeten register says of the year's uppdrag (K3 23.29):
 * the method the company chose, the kinds of uppdrag stated for the
 * balansdag, and how the färdigställandegrad of those in progress is
 * measured (contractRevenueDisclosures).
 */
export interface ContractRevenueFacts {
  method: ContractRevenueMethod
  fixedPrice: boolean
  runningAccount: boolean
  completionMethods: ContractRevenueDisclosures['completionMethods']
  /** Successiv: an uppdrag till fast pris whose outcome cannot be estimated reliably, its income at most the reimbursable costs (K3 23.23). */
  unreliableOutcome: boolean
  /** The register provides for a befarad förlust (K3 23.24, 23.32). */
  lossProvision: boolean
}

function inRanges(account: string, ranges: readonly Range[]): boolean {
  return ranges.some((range) => account >= range.start && account <= range.end)
}

type TbRow = Pick<TrialBalanceRow, 'account_number' | 'opening_debit' | 'opening_credit' | 'period_debit' | 'period_credit' | 'closing_debit' | 'closing_credit'>

function closingNet(rows: readonly TbRow[], ranges: readonly Range[]): number {
  return Math.round(
    rows
      .filter((row) => inRanges(row.account_number, ranges))
      .reduce((sum, row) => sum + (row.closing_debit || 0) - (row.closing_credit || 0), 0),
  )
}

function anyActivity(rows: readonly TbRow[], ranges: readonly Range[]): boolean {
  return rows.some(
    (row) =>
      inRanges(row.account_number, ranges)
      && [row.opening_debit, row.opening_credit, row.period_debit, row.period_credit, row.closing_debit, row.closing_credit].some(
        (amount) => Math.abs(amount || 0) >= 0.005,
      ),
  )
}

export interface CollectDisclosureFactsInput {
  /** The year's FULL trial balance. */
  tbFullRows: readonly TbRow[]
  /**
   * The year's trial balance without its resultatavslut (closingEntry
   * 'exclude-final'). The resultatavslut books every result account back to
   * zero against 2099, so in a closed year the full trial balance shows no
   * net amount on them: what the year booked on the result accounts
   * (nettoomsättning, bidrag, pensions, ränta and utdelning) is read here.
   */
  tbPreClosingRows: readonly TbRow[]
  assets: ReadonlyArray<{ category: string; disposed_at: string | null; k3_components?: unknown }>
  equitySpecification: EquitySpecification | undefined
  equityBelowHalfShareCapital: boolean
  publicCompany: boolean | null
  /** The roll-forward note on immateriella and materiella anläggningstillgångar was printed. */
  fixedAssetNoteFromRegister: boolean
  /** That note, or the one on finansiella anläggningstillgångar, shows årets uppskrivningar on some post; absent when neither does. */
  revaluedInYear?: boolean
  /** K3: the transition to K3 as the year reads it (loadK3TransitionForYear); absent when not read. */
  transition?: K3TransitionForYear | null
  /** The register's capitalised finansiella leasingavtal on the balansdag; absent or null when it holds none. */
  financeLeases?: FinanceLeaseFact | null
  /** The leased assets in the books and the register on the balansdag; absent when not read. */
  leasedAssets?: LeasedAssetsFact
  /** The uppdrag of the pågående arbeten register's year, as the notes on 1620 and 2450 read it; absent when not read. */
  contractRevenueUppdrag?: number
  /** The model recorded on the company (companies.development_expenditure_model); absent when not read. */
  developmentExpenditureModel?: DevelopmentModel | null
  /** The register carries own development in the year (developmentAssetsOfYear); absent when not read. */
  ownDevelopment?: boolean
  /** Nedskrivningar of immateriella or materiella anläggningstillgångar in the ledger (holdsFixedAssetImpairments); absent when not read. */
  impairments?: boolean
  /** Nedskrivningar of andelar i dotter-, intresse- or gemensamt styrda företag in the ledger (holdsShareImpairments); absent when not read. */
  shareImpairments?: boolean
  /**
   * Whether an account holds dividends received (the kassaflödesanalys's
   * erhållen utdelning, isReceivedDividendAccount), handed in by the server
   * for the same reason as publicGrantAccounts; absent, financialIncome is
   * not read.
   */
  isDividendAccount?: (account: string) => boolean
  /**
   * The accounts of erhållna offentliga bidrag (PUBLIC_GRANT_ACCOUNT_RANGE,
   * BAS 3980-3989), handed in by the server, since the BAS data stays out of
   * the client bundle this module is part of; absent, publicGrants is not read.
   */
  publicGrantAccounts?: ReadonlyArray<{ readonly start: string; readonly end: string }>
  /** The pågående arbeten register's year as the notes on it read it (contractRevenueNotes); absent when not read. */
  contractRegister?: {
    contracts: ReadonlyArray<Pick<ContractInput, 'kind' | 'tillforlitligt_utfall'>>
    disclosures: Pick<ContractRevenueDisclosures, 'principle' | 'completionMethods' | 'befarade_forluster'>
  } | null
}

const r = (start: string, end: string): Range => ({ start, end })

/** Any amount booked in the year on an account the predicate names (its own movements, not the opening balance). */
function bookedInYearOn(rows: readonly TbRow[], isAccount: (account: string) => boolean): boolean {
  return rows.some(
    (row) =>
      isAccount(row.account_number)
      && [row.period_debit, row.period_credit].some((amount) => Math.abs(amount || 0) >= 0.005),
  )
}

/** Any amount booked on the ranges in the year (its own movements, not the opening balance). */
function bookedInYear(rows: readonly TbRow[], ranges: readonly Range[]): boolean {
  return bookedInYearOn(rows, (account) => inRanges(account, ranges))
}

/** What the year's verifikat leave on the ranges, net debit positive. */
function netInYear(rows: readonly TbRow[], ranges: readonly Range[]): number {
  return rows
    .filter((row) => inRanges(row.account_number, ranges))
    .reduce((sum, row) => sum + (row.period_debit || 0) - (row.period_credit || 0), 0)
}

/**
 * Income booked in the year on an account the predicate names: one whose
 * movements in the year are a net credit. A cost among them is not income
 * (8255 Avkastningsskatt kapitalplacering is in BAS group 825, ränteintäkter).
 */
function incomeInYear(rows: readonly TbRow[], isAccount: (account: string) => boolean): boolean {
  return rows.some(
    (row) => isAccount(row.account_number) && (row.period_credit || 0) - (row.period_debit || 0) >= 0.005,
  )
}

/** The company's recorded model by the name K3 gives it (18.7). */
const DEVELOPMENT_MODEL_NAMES = {
  capitalise: 'aktiveringsmodellen',
  expense: 'kostnadsforingsmodellen',
} as const satisfies Record<DevelopmentModel, NonNullable<DisclosureFacts['developmentModel']>>

/**
 * Pensions (K3 kapitel 28) as the books show them: premiums only
 * (Pensionsförsäkringspremier, isSlpPensionAccount) without a pension
 * provision is a plan financed by premiums, which the person describes as
 * avgiftsbestämd or by the förenklingsregler of 28.14 b (28.12, 28.13,
 * 28.18). Any other pension cost (förändring av pensionsskuld,
 * pensionsstiftelse, pensionsutbetalningar, PRI fees, 7420-7499), one on the
 * gruppkonto 7400-7409 that says no more, or a provision for pensions
 * (2210-2219 enligt tryggandelagen, 2230-2239 övriga) is a plan the person
 * describes in words.
 */
function pensionsOfYear(rows: readonly TbRow[]): NonNullable<DisclosureFacts['pensions']> {
  if (
    bookedInYear(rows, [r('7400', '7409'), r('7420', '7499')])
    || anyActivity(rows, [r('2210', '2219'), r('2230', '2239')])
  ) {
    return 'other'
  }
  return bookedInYearOn(rows, isSlpPensionAccount) ? 'premiums' : 'none'
}

/**
 * ÅRL 5 kap. 11 § asks when the uppskrivningsfond's "storlek eller
 * sammansättning" has changed. Its size: the year's verifikat change it,
 * also when the opening the person stated (comparison-figures.ts) is what it
 * closes on, or the two balance sheets differ; a krona on a fund the verifikat
 * leave as it was is only their rounding. Its sammansättning: an uppskrivning
 * was set aside, also when as much was used or taken back.
 */
export function revaluationReserveChanged(rows: readonly TbRow[], spec: EquitySpecification | undefined): boolean {
  const reserve = spec?.current.posts.find((post) => post.concept === 'Uppskrivningsfond')
  const booked = Math.abs(netInYear(rows, [r('2085', '2085')]))
  return (
    Boolean(spec?.current.revaluation_set_aside)
    || booked >= 1
    || (reserve !== undefined && Math.abs(reserve.closing - reserve.opening) > (booked < 0.005 ? 1 : 0))
  )
}

export function collectDisclosureFacts(input: CollectDisclosureFactsInput): DisclosureFacts {
  const rows = input.tbFullRows
  // The result accounts as the year booked them, not zeroed by the resultatavslut.
  const booked = input.tbPreClosingRows
  const spec = input.equitySpecification
  const liveAssets = input.assets.filter((asset) => !asset.disposed_at)
  const recordedModel = input.developmentExpenditureModel
  const isDividendAccount = input.isDividendAccount
  return {
    goodwill: closingNet(rows, [r('1070', '1079')]),
    capitalizedDevelopment: closingNet(rows, [r('1010', '1019')]),
    inventory: closingNet(rows, [r('1400', '1469'), r('1490', '1499')]),
    contractsInProgress:
      Math.abs(closingNet(rows, [r('1470', '1479')]))
      + Math.abs(closingNet(rows, [r('2430', '2439')]))
      + (input.contractRevenueUppdrag ?? 0),
    shareholderLoans: closingNet(rows, [r('1360', '1369'), r('1685', '1685')]),
    ownShares: anyActivity(rows, [r('2094', '2094')]),
    buildingAssets:
      anyActivity(rows, [r('1110', '1119'), r('1150', '1159')])
      || liveAssets.some((asset) => asset.category === 'building' || asset.category === 'land_improvement'),
    componentAssets: liveAssets.some((asset) => Array.isArray(asset.k3_components) && asset.k3_components.length > 0),
    financialFixedAssets: anyActivity(rows, [r('1300', '1399')]),
    fixedAssetsInLedger: rows.some(
      (row) =>
        row.account_number >= '1000'
        && row.account_number <= '1299'
        && (Math.abs((row.opening_debit || 0) - (row.opening_credit || 0)) >= 0.005
          || Math.abs((row.closing_debit || 0) - (row.closing_credit || 0)) >= 0.005),
    ),
    fixedAssetNoteFromRegister: input.fixedAssetNoteFromRegister,
    fairValueReserve: anyActivity(rows, [r('2096', '2096')]),
    revaluationReserveChanged: revaluationReserveChanged(rows, spec),
    ...(input.revaluedInYear ? { revaluedInYear: true } : {}),
    // The year's own movements, not the comparison year's: a change of
    // principle there was disclosed in that year's report (K3 10.6-10.7
    // kommentar: "De finansiella rapporterna för kommande år behöver inte
    // innehålla upplysningar enligt punkterna 10.6 och 10.7"), and the year
    // after the first K3 year shows the transition verifikat in its
    // comparison column (K3_TRANSITION_KIND).
    equityKinds: spec
      ? spec.kinds.filter((kind) => spec.current.posts.some((post) => Object.hasOwn(post.movements, kind)))
      : [],
    equityUnclassified: spec?.current.unclassified ?? [],
    equityBelowHalfShareCapital: input.equityBelowHalfShareCapital,
    publicCompany: input.publicCompany,
    ...(input.transition !== undefined ? { transition: input.transition } : {}),
    ...(input.financeLeases ? { financeLeases: input.financeLeases } : {}),
    ...(input.leasedAssets ? { leasedAssets: input.leasedAssets } : {}),
    ...(recordedModel ? { developmentModel: DEVELOPMENT_MODEL_NAMES[recordedModel] } : {}),
    ...(input.ownDevelopment !== undefined ? { ownDevelopment: input.ownDevelopment } : {}),
    netRevenue: bookedInYear(booked, NETTOOMSATTNING_RANGES),
    ...(input.publicGrantAccounts ? { publicGrants: bookedInYear(booked, input.publicGrantAccounts) } : {}),
    pensions: pensionsOfYear(booked),
    ...(input.impairments !== undefined ? { impairments: input.impairments } : {}),
    ...(input.shareImpairments !== undefined ? { shareImpairments: input.shareImpairments } : {}),
    ...(isDividendAccount
      ? {
          financialIncome: {
            interest: incomeInYear(booked, isBasInterestIncomeAccount),
            dividends: incomeInYear(booked, isDividendAccount),
          },
        }
      : {}),
    ...(input.contractRegister !== undefined ? { contractRevenue: contractRevenueFacts(input.contractRegister) } : {}),
  }
}

function contractRevenueFacts(register: CollectDisclosureFactsInput['contractRegister']): ContractRevenueFacts | null {
  if (!register || register.contracts.length === 0) return null
  const fixedPrice = register.contracts.filter((contract) => contract.kind === 'fast_pris')
  return {
    method: register.disclosures.principle,
    fixedPrice: fixedPrice.length > 0,
    runningAccount: register.contracts.some((contract) => contract.kind === 'lopande_rakning'),
    completionMethods: register.disclosures.completionMethods,
    // 23.23 is a rule of successiv vinstavräkning: the färdigställandemetod
    // recognises nothing before the work is done (23.31).
    unreliableOutcome:
      register.disclosures.principle === 'successiv' && fixedPrice.some((contract) => !contract.tillforlitligt_utfall),
    lossProvision: register.disclosures.befarade_forluster > 0,
  }
}

/**
 * Signals in the books of temporary differences beyond obeskattade reserver
 * (K3 29.14): assets that often carry them (buildings, component
 * depreciation), shown with the profile question the user answers
 * (has_other_temporary_differences). Swedish, one per signal. The deferred
 * tax the books carry is held against the year-end's own computation
 * instead (k3-deferred-tax.ts).
 */
export function temporaryDifferenceSignals(
  facts: Pick<DisclosureFacts, 'buildingAssets' | 'componentAssets'>,
): { hints: string[] } {
  const hints: string[] = []
  if (facts.buildingAssets) hints.push('företaget har byggnader eller markanläggningar')
  if (facts.componentAssets) hints.push('anläggningsregistret har tillgångar med komponentavskrivning')
  return { hints }
}
