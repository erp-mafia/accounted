import type { SupabaseClient } from '@supabase/supabase-js'
import {
  loadAccumulatedTaxDeductions,
  loadBuildingTaxAdjustment,
  loadTaxAdjustmentSnapshot,
  MEMBERSHIP_FEE_ACCOUNT,
} from '@/lib/bokslut/tax-provision/tax-adjustment-service'
import { typedAndBookedWarnings } from '@/lib/reports/tax-adjustments'
import { isYearTaxAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import { ink2rFieldChoice } from './field-choices'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { roundOre, sumOre, truncateToWholeKronor } from '@/lib/money'
import {
  agreesInBooks,
  checkBalanceWarning,
  checkResultWarning,
  class9Warning,
  closingAccountWarning,
  emptiedIncomeStatementWarning,
  partialTransferWarning,
  resultLeftWarning,
  ROUNDING_TOLERANCE_KR,
} from '@/lib/reports/declaration-tie'
import {
  BAS_EQUITY_ACCOUNTS,
  emptiedIncomeStatement,
  loadEquityVerifikat,
  resultInEquity,
  resultMovedToEquity,
} from '@/lib/reports/result-in-equity'
import {
  SIGN_RECLASSIFICATION_RULES,
  selectReclassifiedAccounts,
  type SignReclassificationId,
} from '@/lib/reports/sign-reclassification'
import type { FiscalPeriod, TrialBalanceRow } from '@/types'
import type {
  INK2Declaration,
  INK2RRutor,
  INK2Rutor,
  INK2SRutor,
  INK2AccountMapping,
  INK2RSRUCode,
  Ink2Check,
  Ink2UnmappedAccount,
} from './types'
import {
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_SIGN_TWINS,
} from './types'
import { INK2R_ACCOUNT_MAPPINGS, isAccountInMapping } from './account-mappings'
import { computePeriodiseringsfondSchablonintakt } from './schablonintakt'
import {
  computePeriodiseringsfondUppraekning,
  fondMovementsFromTrialBalance,
  hasFondReversal,
  movedBetweenFonder,
  returnedUnderNew,
  loadTaxYearSpans,
  NO_UPPRAEKNING,
  type FondYear,
  type PeriodiseringsfondUppraekning,
} from './periodiseringsfond-uppraekning'
import { loadFondMoves } from './periodiseringsfond-moves'
import { computeSarskildLoneskattUnderlag } from './sarskild-loneskatt-underlag'
import { priorYearDeficit, priorYearDeficitWarning } from './prior-year-deficit'
import { bolagsskattAfterGava, bolagsskattOn } from './corporate-tax'
import { gavaCanFollowYearEnd, hasGavaField } from './gava-underlag'
import { gavaUnderlagOf } from './tax-computation'
import { exceededAvsattningCap, PFOND_AB_RATE_PCT, yearsAvsattning } from './avsattning-cap'
import { fileInEtjanstInstead } from './filing-path'

import { isEntityType, keepsShareRegister, resultClosingAccounts, usesInk2 } from '@/lib/company/entity-type'
import { arsredovisningUpplysningarFrom } from './arsredovisning-upplysningar'
import { confirmedFigureWarnings, gavaOvrigUpplysningWarning, ink2ConfirmedFigures } from './confirmed-figures'
import { loadInk2Inputs } from './inputs'
import { companyIdentityFrom } from '@/lib/company/org-number'
import { readRegisteredFormNotice } from '@/lib/company/registered-form'
import { sruSubmitterAddressProblem } from '@/lib/reports/sru/submitter-address'
import { ink2FieldTableWarning, resolveInk2FieldTable } from './field-table'
import { outsideFileWarnings } from './outside-file'
import {
  hasTaxedShareSale,
  ink2ShareSales,
  loadBookedShareSales,
  loadShareLossBroughtForward,
  shareSaleContextFrom,
  shareSaleTaxEffect,
} from './share-sales'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'
// Re-exported so existing importers (ne-engine, tests) keep their paths.
export { INK2R_ACCOUNT_MAPPINGS, isAccountInMapping }

/**
 * INK2 Declaration Engine
 *
 * Generates INK2 (huvudblankett), INK2R (räkenskapsschema), and INK2S
 * (skattemässiga justeringar) for the juridiska personer that file INK2:
 * aktiebolag and ekonomiska föreningar (usesInk2 in lib/company/entity-type).
 * Association-specific INK2S items (tax-exempt membership fees on 4.5c and
 * the matching non-deductible administration cost on 4.3c, Skatteverket
 * "Deklarera för en ekonomisk förening") are entered through the generic
 * manual adjustments until dedicated tagging ships.
 *
 * Account mappings follow the official BAS-to-SRU mapping from
 * bas.se/kontoplaner/sru/ and Skatteverket field code spec.
 *
 * INK2R contains the full balance sheet + income statement.
 * INK2S auto-derives basic fields (result + tax → taxable result), as well as
 * periodiseringsfond and överavskrivningar when those have been posted via the
 * bokslut-dispositions calculators in lib/bokslut/, and the schablonintäkt on
 * the opening periodiseringsfonder (4.6a) for räkenskapsår of whole months.
 * Sales of aktier, andra delägarrätter and handelsbolagsandelar (4.7 a, b, e,
 * f and 4.8 a, c) follow the company's answer per sale (./share-sales).
 *
 * Balances come from generateTrialBalance, never from a raw journal scan, and
 * the two sides of INK2R read DIFFERENT views of the same period:
 *
 *   - Balance sheet: the closed books. After year-end the resultatavslut has
 *     moved årets resultat into 2099, so fritt eget kapital (7302) is only
 *     right when the closing verifikat is included.
 *   - Income statement: the pre-closing books (excludeFinalClosingEntry). The
 *     resultatavslut zeroes every P&L account against 2099, so including it
 *     collapses the whole resultaträkning to zero, which then cascades into
 *     INK2S 7650/7651 and the taxable result. INK2 is always filed after
 *     bokslut, so that is the normal state, not an edge case.
 *
 * excludeFinalClosingEntry drops only the result transfer into equity
 * (result_closing_entry_ids: the linked closing entry, or a resultatavslut
 * booked in the previous system or by hand): tax, depreciation and
 * bokslutsdispositioner also carry source_type 'year_end' and must stay on
 * the form (7525, 7528).
 */

/** One mapping per SRU code: pinned by a test in __tests__/ink2-engine.test.ts. */
const MAPPING_BY_CODE = new Map<INK2RSRUCode, INK2AccountMapping>(
  INK2R_ACCOUNT_MAPPINGS.map((mapping) => [mapping.sruCode, mapping]),
)

/** The accounts of 2.28 Fritt eget kapital, the row årets resultat belongs on. */
const FREE_EQUITY_ACCOUNTS = BAS_EQUITY_ACCOUNTS.filter((account) => findMappingForAccount(account)?.sruCode === '7302')

/**
 * INK2R posts each shared sign-reclassification rule moves between. The rules
 * live in lib/reports/sign-reclassification.ts and are shared with the K2
 * iXBRL årsredovisning so both statutory reports present the same balance
 * sheet. A test pins that every rule's account range really does map to the
 * `from` code below.
 */
const SIGN_RECLASSIFICATION_ROUTES: Record<
  SignReclassificationId,
  { from: INK2RSRUCode; to: INK2RSRUCode }
> = {
  tax_account_credit_to_liability: { from: '7261', to: '7368' },
  tax_liability_debit_to_receivable: { from: '7368', to: '7261' },
  vat_liability_debit_to_receivable: { from: '7369', to: '7261' },
}

/** Create zero-initialized INK2R rutor */
function createEmptyINK2RRutor(): INK2RRutor {
  return {
    '7201': 0, '7202': 0, '7214': 0, '7215': 0, '7216': 0, '7217': 0,
    '7230': 0, '7231': 0, '7233': 0, '7232': 0, '7234': 0, '7235': 0,
    '7241': 0, '7242': 0, '7243': 0, '7244': 0, '7245': 0, '7246': 0,
    '7251': 0, '7252': 0, '7261': 0, '7262': 0, '7263': 0,
    '7270': 0, '7271': 0, '7281': 0,
    '7301': 0, '7302': 0,
    '7321': 0, '7322': 0, '7323': 0,
    '7331': 0, '7332': 0, '7333': 0,
    '7350': 0, '7351': 0, '7352': 0, '7353': 0, '7354': 0,
    '7360': 0, '7361': 0, '7362': 0, '7363': 0, '7364': 0,
    '7365': 0, '7366': 0, '7367': 0, '7369': 0, '7368': 0, '7370': 0,
    '7410': 0, '7411': 0, '7510': 0, '7412': 0, '7413': 0,
    '7511': 0, '7512': 0, '7513': 0, '7514': 0, '7515': 0, '7516': 0, '7517': 0,
    '7414': 0, '7518': 0, '7415': 0, '7519': 0, '7423': 0, '7530': 0, '7416': 0, '7520': 0, '7417': 0,
    '7521': 0, '7522': 0,
    '7524': 0, '7419': 0, '7420': 0, '7525': 0, '7421': 0, '7526': 0, '7422': 0, '7527': 0,
    '7528': 0,
    '7450': 0, '7550': 0,
  }
}

// Reuse canonical code arrays from types.ts (single source of truth)
const ASSET_CODES = INK2R_ASSET_CODES
const EQUITY_LIABILITY_CODES = INK2R_EQUITY_LIABILITY_CODES

/** What the INK2R rows add up to: the rows as they are filed, or the same rows with their öre. */
function ink2rSums(rows: INK2RRutor) {
  const totalAssets = ASSET_CODES.reduce((sum, code) => sum + rows[code], 0)
  const totalEquityLiabilities = EQUITY_LIABILITY_CODES.reduce((sum, code) => sum + rows[code], 0)

  // Operating result: revenue minus costs (costs are positive per Skatteverket convention)
  const operatingResult =
    rows['7410'] + rows['7411'] - rows['7510'] + rows['7412'] + rows['7413']
    - rows['7511'] - rows['7512'] - rows['7513'] - rows['7514']
    - rows['7515'] - rows['7516'] - rows['7517']

  // Financial items: income minus costs
  const financialItems =
    rows['7414'] - rows['7518'] + rows['7415'] - rows['7519']
    + rows['7423'] - rows['7530'] + rows['7416'] - rows['7520'] + rows['7417']
    - rows['7521'] - rows['7522']

  // Bokslutsdispositioner: subtract debit-normal, add credit-normal and net
  const bokslutsdispositioner =
    - rows['7524'] + rows['7419'] + rows['7420'] - rows['7525']
    + rows['7421'] - rows['7526'] + rows['7422'] - rows['7527']

  // Result before tax
  const resultBeforeTax = operatingResult + financialItems + bokslutsdispositioner

  // Result after tax (7528 is positive, subtract it)
  const aretsResultat = resultBeforeTax - rows['7528']

  return { totalAssets, totalEquityLiabilities, operatingResult, aretsResultat }
}

/** One account's contribution to an SRU code, before orientation and truncation. */
interface AccountContribution {
  accountNumber: string
  accountName: string
  /** Raw ledger balance, debit-positive. */
  balance: number
}

/** UB per account from a trial balance, debit-positive. */
function toSignedBalances(rows: TrialBalanceRow[]): Map<string, number> {
  const balances = new Map<string, number>()
  for (const row of rows) {
    balances.set(
      row.account_number,
      (Number(row.closing_debit) || 0) - (Number(row.closing_credit) || 0),
    )
  }
  return balances
}

function findMappingForAccount(
  accountNumber: string,
  savedSruCode?: string | null,
): INK2AccountMapping | null {
  for (const mapping of INK2R_ACCOUNT_MAPPINGS) {
    if (isAccountInMapping(accountNumber, mapping)) return mapping
  }
  if (savedSruCode) {
    return MAPPING_BY_CODE.get(savedSruCode as INK2RSRUCode) ?? null
  }
  return null
}

/**
 * Orient a raw ledger balance to the amount Skatteverket expects in the field.
 * Every INK2R amount is reported positive when the post carries its normal
 * balance; costs are positive on the income statement side.
 */
function orientedAmount(balance: number, mapping: INK2AccountMapping): number {
  if (mapping.normalBalance === 'debit') return balance
  // Credit-normal posts, and 'net' posts where positive means income.
  return -balance
}

/**
 * Relocate balance sheet accounts whose balance deviates from their post's
 * normal side (1630 with a credit is a skatteskuld, 2641 with a debit is a
 * fordran). Whole account rows move, so the per-account breakdown stays
 * consistent with the post totals; for `net` rules the moved rows sum to the
 * deviating net by construction because every account in range moves together.
 */
function applySignReclassifications(
  contributions: Map<INK2RSRUCode, AccountContribution[]>,
  balanceSheetBalances: ReadonlyMap<string, number>,
  warnings: string[],
): void {
  for (const rule of SIGN_RECLASSIFICATION_RULES) {
    const route = SIGN_RECLASSIFICATION_ROUTES[rule.id]
    const moving = new Set(selectReclassifiedAccounts(rule, balanceSheetBalances))
    if (moving.size === 0) continue

    const source = contributions.get(route.from) ?? []
    const moved = source.filter((c) => moving.has(c.accountNumber))
    if (moved.length === 0) continue

    contributions.set(
      route.from,
      source.filter((c) => !moving.has(c.accountNumber)),
    )
    contributions.set(route.to, [...(contributions.get(route.to) ?? []), ...moved])
    warnings.push(rule.warning)
  }
}

/**
 * A few kronor between the booked tax and the tax on the declared överskott
 * are the form's truncation: every field drops its öre, and a ten-krona floor
 * can then fall one step lower. More than this is a tax booked on another base.
 */
const BOOKED_TAX_TOLERANCE_KR = 3

/**
 * Generate INK2 declaration for a fiscal period
 */
export async function generateINK2Declaration(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  options: {
    /**
     * Read last year's declaration to remind about an underskott missing
     * from 4.14 a (./prior-year-deficit). Off for that inner read, so the
     * check never walks further back than one year.
     */
    priorYearCheck?: boolean
  } = {},
): Promise<INK2Declaration> {

  // Fetch fiscal period
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('*')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  // Fetch company settings
  const { data: settings } = await supabase
    .from('company_settings')
    .select('company_name, org_number, entity_type, address_line1, postal_code, city, email')
    .eq('company_id', companyId)
    .single()

  const { orgNumber, entityType } = await companyIdentityFrom(supabase, companyId, settings)

  if (!isEntityType(entityType) || !usesInk2(entityType)) {
    throw new Error(
      'INK2 declaration is only for aktiebolag and ekonomisk förening (juridiska personer taxed under IL 65 kap. 10 §)',
    )
  }

  // The balance sheet reads the closed books, the income statement the
  // pre-closing books. See the module docblock for why the two differ.
  const [taxAdjustments, closedTrialBalance, preClosingTrialBalance, buildingTax, chartAccounts, inputs, realProperty, registeredForm] =
    await Promise.all([
      loadTaxAdjustmentSnapshot(supabase, companyId, fiscalPeriodId, entityType),
      generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' }),
      generateTrialBalance(supabase, companyId, fiscalPeriodId, {
        closingEntry: 'exclude-final',
      }),
      // INK2S 4.9: buildings, markanläggningar and mark on their tax plan.
      loadBuildingTaxAdjustment(supabase, companyId, period as FiscalPeriod),
      fetchAllRows<{ account_number: string; sru_code: string | null }>(({ from, to }) =>
        supabase
          .from('chart_of_accounts')
          .select('account_number, sru_code')
          .eq('company_id', companyId)
          .order('account_number', { ascending: true })
          .range(from, to),
      ),
      // What the company states that the books cannot show: the
      // upplysningar (8040-8045) and the confirmed INK2S figures.
      loadInk2Inputs(supabase, companyId, fiscalPeriodId),
      // INK2S 4.17 and 4.18: the deductions on the register's tax plans.
      loadAccumulatedTaxDeductions(supabase, companyId, period as FiscalPeriod),
      // The register names a form whose return is not INK2 (a handelsbolag set up as an aktiebolag).
      readRegisteredFormNotice(supabase, companyId, orgNumber, entityType),
    ])

  // INK2S 4.7 and 4.8 a/c: each verifikat that books a result on a
  // share-sale account, read only when one moved in the year.
  const bookedShareSales = await loadBookedShareSales(supabase, companyId, period, preClosingTrialBalance.rows)

  const balanceSheetBalances = toSignedBalances(closedTrialBalance.rows)
  const incomeBalances = toSignedBalances(preClosingTrialBalance.rows)

  // How much of årets resultat the books have already moved into equity (ours,
  // or a transfer booked in the previous system or by hand): what is still on
  // the result accounts in the closed view is the part not yet in 2099. Read
  // as an amount, not a closed/open flag: a partial transfer (an öresutjämning
  // against 2099 in an open year) then moves exactly its own amount instead of
  // switching the whole add-back off.
  // 899x that holds more than a whole transfer: the year's verifikat say whether it went to eget kapital.
  const firstReading = resultInEquity(closedTrialBalance.rows, preClosingTrialBalance.rows)
  const verifikatOnAretsResultat = firstReading.needsEquityVerifikat
    ? await loadEquityVerifikat(supabase, companyId, period)
    : null
  const { unclosedResult, resultTransferred, partTransferred } = verifikatOnAretsResultat
    ? resultInEquity(closedTrialBalance.rows, preClosingTrialBalance.rows, verifikatOnAretsResultat)
    : firstReading
  // Fully closed: nothing left on the result accounts, and either a transfer
  // was found or our own year-end run linked one. The link keeps the
  // declared-versus-2099 alarm below alive when the pre-closing view fails to
  // strip our closing (the two views are then identical).
  const resultClosedIntoEquity =
    Math.abs(unclosedResult) <= ROUNDING_TOLERANCE_KR
    && (resultTransferred || Boolean(period.closing_entry_id))

  const accountNameMap = new Map<string, string>()
  for (const row of [...closedTrialBalance.rows, ...preClosingTrialBalance.rows]) {
    accountNameMap.set(row.account_number, row.account_name)
  }
  const savedSruCodes = new Map(
    chartAccounts.map((account) => [account.account_number, account.sru_code]),
  )

  const warnings: string[] = []
  const upplysningar = arsredovisningUpplysningarFrom(inputs)
  warnings.push(...upplysningar.warnings)
  // Figures the user confirms (4.17, 4.18, 4.20, 4.21: proposed from the
  // books) or enters (1.16 gåva, in the editions that have the field).
  const confirmedFigures = ink2ConfirmedFigures({
    incomeStatementRows: preClosingTrialBalance.rows,
    balanceRows: closedTrialBalance.rows,
    fieldValues: inputs.fieldValues,
    hasShareholders: keepsShareRegister(entityType),
    realProperty,
    hasGavaField: hasGavaField(period.period_end),
  })
  warnings.push(...confirmedFigureWarnings(confirmedFigures))
  const gavaWarning = gavaOvrigUpplysningWarning(period.period_end)
  if (gavaWarning) warnings.push(gavaWarning)
  // The warnings that also refuse the SRU file (see INK2Declaration.sruBlockers).
  const sruBlockers: string[] = []
  const unmappedAccounts: Ink2UnmappedAccount[] = []
  // The register's form stops the file only where both forms' profiles settle
  // it; otherwise its text leads the warnings that follow the reasons.
  if (registeredForm?.stops) sruBlockers.push(registeredForm.text)
  else if (registeredForm) warnings.unshift(registeredForm.text)

  // Collect each account's contribution to its SRU code, keeping the raw
  // balance so a reclassified account can be re-oriented under its new code.
  const contributions = new Map<INK2RSRUCode, AccountContribution[]>()
  const allAccountNumbers = new Set([
    ...balanceSheetBalances.keys(),
    ...incomeBalances.keys(),
  ])

  for (const accountNumber of allAccountNumbers) {
    // Skip 899x (årets resultat, resultat): 7450/7550 are calculated from the
    // other posts, so a balance here would be counted twice.
    if (accountNumber >= '8990' && accountNumber <= '8999') continue

    const mapping = findMappingForAccount(accountNumber, savedSruCodes.get(accountNumber))

    if (!mapping) {
      // BAS accounts 4500-4599, 4700-4899, and 1300-1310 have no standard SRU
      // mapping. These are unusual and may indicate custom accounts.
      const hasBalance =
        Math.abs(balanceSheetBalances.get(accountNumber) ?? 0) >= 0.01
        || Math.abs(incomeBalances.get(accountNumber) ?? 0) >= 0.01
      const classChar = accountNumber.charAt(0)
      if (hasBalance && classChar >= '1' && classChar <= '8') {
        // Only warn for standard BAS range accounts that weren't mapped. The
        // amount is then on no field, so the form cannot be the books. An
        // account in a kontogrupp whose field only a BAS range gives is
        // rebooked (field-choices.ts rebook): a code typed for it would put it
        // on a field other figures miss.
        const fieldChoice = ink2rFieldChoice(accountNumber, entityType)
        const unmappedWarning =
          `Konto ${accountNumber} (${accountNameMap.get(accountNumber) || 'okänt'}) kunde inte kopplas till ett SRU-fält. ` +
          (fieldChoice.rebook
            ? 'Bokför om beloppet till ett BAS-konto med SRU-kod, så kommer beloppet med i deklarationen.'
            : 'Ange kontots SRU-kod under Kontoplan, eller bokför om beloppet till ett BAS-konto med SRU-kod, så kommer beloppet med i deklarationen.')
        warnings.push(unmappedWarning)
        sruBlockers.push(unmappedWarning)
        unmappedAccounts.push({
          accountNumber,
          accountName: accountNameMap.get(accountNumber) || '',
          balance: roundOre(
            classChar <= '2' ? (balanceSheetBalances.get(accountNumber) ?? 0) : (incomeBalances.get(accountNumber) ?? 0),
          ),
          inChart: savedSruCodes.has(accountNumber),
          choices: fieldChoice.choices,
          suggested: fieldChoice.suggested,
        })
      }
      continue
    }

    const balance =
      mapping.section === 'income_statement'
        ? incomeBalances.get(accountNumber) ?? 0
        : balanceSheetBalances.get(accountNumber) ?? 0
    if (Math.abs(balance) < 0.01) continue

    const list = contributions.get(mapping.sruCode)
    const contribution: AccountContribution = {
      accountNumber,
      accountName: accountNameMap.get(accountNumber) || `Konto ${accountNumber}`,
      balance,
    }
    if (list) {
      list.push(contribution)
    } else {
      contributions.set(mapping.sruCode, [contribution])
    }
  }

  // BAS has no field for class 9: only an account the company gave an SRU code is on the form.
  const class9 = class9Warning(
    preClosingTrialBalance.rows.filter(
      (row) => !findMappingForAccount(row.account_number, savedSruCodes.get(row.account_number)),
    ),
  )
  if (class9) {
    warnings.push(class9)
    sruBlockers.push(class9)
  }

  applySignReclassifications(contributions, balanceSheetBalances, warnings)

  // Initialize INK2R rutor and breakdown
  const ink2r = createEmptyINK2RRutor()
  const allCodes = Object.keys(ink2r) as INK2RSRUCode[]
  const breakdown = {} as INK2Declaration['breakdown']
  for (const code of allCodes) {
    breakdown[code] = { accounts: [], total: 0 }
  }

  for (const [code, list] of contributions) {
    const mapping = MAPPING_BY_CODE.get(code)
    if (!mapping) continue
    for (const contribution of list) {
      const amount = orientedAmount(contribution.balance, mapping)
      ink2r[code] += amount
      breakdown[code].accounts.push({
        accountNumber: contribution.accountNumber,
        accountName: contribution.accountName,
        amount: truncateToWholeKronor(amount),
      })
    }
  }

  // The rows before each drops its öre: what the checks against the books read.
  const rowsWithOre = { ...ink2r }

  // Normalize accumulated float drift to öre before dropping them. A raw
  // sum of 2495.99999999999955 represents 2496 kronor (#2597).
  for (const code of allCodes) {
    ink2r[code] = truncateToWholeKronor(ink2r[code])
    breakdown[code].total = ink2r[code]
  }

  // Rows with a plus box and a minus box: a negative net is filed as a
  // positive amount in the minus-box field (BAS kopplingstabell "Om netto -",
  // e.g. lager decrease 7510, resultat från andelar 7518/7519/7530/7520).
  for (const [positive, negative] of INK2R_SIGN_TWINS) {
    if (ink2r[positive] >= 0) continue
    const moved = -ink2r[positive]
    ink2r[negative] += moved
    ink2r[positive] = 0
    breakdown[negative].accounts.push(
      ...breakdown[positive].accounts.map((a) => ({ ...a, amount: -a.amount })),
    )
    breakdown[negative].total = ink2r[negative]
    breakdown[positive] = { accounts: [], total: 0 }
  }

  // 3.22 (7525) is Numeriskt_B, 0 and up (INK2R field table, Vardeforrad):
  // a net credit on 8811 has no box of its own, and a negative value makes
  // Skatteverket refuse the whole INK2R block. Our year-end books an
  // återföring on 8819 (3.21), so this is a manual or imported booking.
  if (ink2r['7525'] < 0) {
    const credited = breakdown['7525'].accounts.filter((a) => a.amount < 0).map((a) => a.accountNumber)
    const accounts = credited.length > 0 ? credited.join(', ') : '8811'
    const negativeProvision = `Punkt 3.22 Avsättning till periodiseringsfond blir ${ink2r['7525']} kr: konto ${accounts} har ett kreditsaldo netto, och punkten kan inte vara negativ i SRU-filen. En återföring av periodiseringsfond hör hemma på konto 8819 (punkt 3.21 Återföring av periodiseringsfond). Rätta bokföringen så att konto ${accounts} bara har årets avsättning, så kan filen skapas.`
    warnings.push(negativeProvision)
    sruBlockers.push(negativeProvision)
  }

  const { totalAssets, totalEquityLiabilities, operatingResult, aretsResultat } = ink2rSums(ink2r)
  const withOre = ink2rSums(rowsWithOre)

  // Set årets resultat: vinst (7450) or förlust (7550)
  if (aretsResultat >= 0) {
    ink2r['7450'] = aretsResultat
    ink2r['7550'] = 0
  } else {
    ink2r['7450'] = 0
    ink2r['7550'] = Math.abs(aretsResultat)
  }

  // During an open fiscal year 2099 has no balance yet: the result exists only
  // as the net of the income statement accounts, so add it to make the balance
  // sheet tie out. Once a resultatavslut is posted, 7302 already carries what
  // it moved via 2099; only the remainder still on the result accounts (zero
  // after a full closing) is added, so årets resultat is never counted twice.
  const adjustedEquityLiabilities = resultTransferred
    ? totalEquityLiabilities + truncateToWholeKronor(unclosedResult)
    : totalEquityLiabilities + aretsResultat

  // Fiscal year dates as YYYYMMDD
  const fyStart = (period.period_start as string).replace(/-/g, '')
  const fyEnd = (period.period_end as string).replace(/-/g, '')

  // Build INK2 (huvudblankett)
  // Auto-derive from INK2S result and the saved tax-only adjustments.
  // 7528 is already positive per Skatteverket convention
  const taxAmount = ink2r['7528']
  // INK2/SRU amounts are declared in whole kronor with ören omitted. Use the
  // same whole-krona values in both the adjustment fields and the tax result
  // so the worksheet remains internally consistent.
  const nonDeductibleExpenses = Math.trunc(taxAdjustments.nonDeductibleExpenses)
  const nonTaxableIncome = Math.trunc(taxAdjustments.nonTaxableIncome)
  // 4.3b and 4.5b are parts of those totals filed on their own rows; the
  // catch-all rows 4.3c and 4.5c take the rest, so the rows still add up to
  // exactly the totals the taxable result uses.
  const financialWriteDowns = Math.min(nonDeductibleExpenses, Math.trunc(taxAdjustments.financialWriteDowns ?? 0))
  const dividends = Math.min(nonTaxableIncome, Math.trunc(taxAdjustments.dividends ?? 0))
  // 4.14: prior years' unused deficit (IL 40 kap.). Without the
  // underskottsregister, 4.14 a is the figure saved in the year-end flow,
  // deducted in full (40 kap. 2 §); whatever the result cannot absorb becomes
  // this year's underskott on 4.16 and rolls forward again. With a register
  // row for the year (and no manual override), the form takes the register:
  // 4.14 a the whole deficit brought forward, spärrat or not, 4.14 b what the
  // beloppsspärr, ackord or konkurs cut off, 4.14 c what the
  // koncernbidragsspärr keeps from this year (Skatteverket, SKV 294 and the
  // INK2S field list: 4.14 a minus, 4.14 b and c plus, 4.14 c also on 1.2).
  const lossRegisterRow = taxAdjustments.lossRegister?.overridden ? null : taxAdjustments.lossRegister?.row ?? null
  const deficitCarryforward = lossRegisterRow
    ? Math.trunc(lossRegisterRow.broughtForward)
    : Math.trunc(taxAdjustments.deficitCarryforward ?? 0)
  const deficitAmountBlock = lossRegisterRow ? Math.trunc(lossRegisterRow.amountBlockReduction) : 0
  const deficitGroupBlock = lossRegisterRow ? Math.trunc(lossRegisterRow.groupBlockReduction) : 0
  // 4.9: the book depreciation and write-downs on fast egendom added back,
  // the tax plan's deduction taken (IL 19-20 kap.), filed net.
  const buildingAdjustment = Math.trunc(buildingTax.net)
  // 4.6a: schablonintäkt on the periodiseringsfonder held at the start of the
  // year (IL 30 kap. 6 a §). Never booked, so it is read off the opening
  // balances; left at 0 with a warning when it cannot be settled (see
  // ./schablonintakt).
  const schablonintakt = computePeriodiseringsfondSchablonintakt(
    closedTrialBalance.rows,
    period.period_start as string,
    period.period_end as string,
  )
  // 4.6d: the uppräkning on periodiseringsfonder återförda this year (set
  // aside while bolagsskatten was higher). Never booked; the fiscal years are
  // read only when a fond fell over the year or can have been återförd.
  const fondYear: FondYear = {
    funds: fondMovementsFromTrialBalance(closedTrialBalance.rows),
    resultRows: preClosingTrialBalance.rows,
    fiscalYear: Number(fyEnd.slice(0, 4)),
  }
  const uppraekning: PeriodiseringsfondUppraekning = hasFondReversal(fondYear)
    ? computePeriodiseringsfondUppraekning({
        funds: fondYear.funds,
        periodStart: period.period_start as string,
        fiscalYears: await loadTaxYearSpans(supabase, companyId),
        moved: movedBetweenFonder(fondYear),
        underNew: returnedUnderNew(fondYear),
        moves: await loadFondMoves(
          supabase,
          companyId,
          period.id as string,
          Number(fyEnd.slice(0, 4)),
          closedTrialBalance.rows,
        ),
      })
    : NO_UPPRAEKNING
  // 4.7 a, b, e, f and 4.8 a, c: the booked result of each share sale
  // adjusted by what the company says it sold (./share-sales). The manual
  // 4.3c/4.5c and the 4.5b dividends are read for the warnings only.
  // A taxed sale can use what earlier years did not deduct (IL 48 kap. 26 §).
  const lossBroughtForward = hasTaxedShareSale(bookedShareSales, inputs.shareSales)
    ? await loadShareLossBroughtForward(supabase, companyId, period)
    : 0
  const shares = ink2ShareSales(bookedShareSales, inputs, shareSaleContextFrom(taxAdjustments), lossBroughtForward)
  const shareRutor = shares.rutor
  for (const blocker of shares.blockers) {
    warnings.push(blocker)
    sruBlockers.push(blocker)
  }
  warnings.push(...shares.warnings)
  const taxableResult =
    aretsResultat + taxAmount
    + nonDeductibleExpenses - nonTaxableIncome
    + schablonintakt.amount
    + uppraekning.amount
    + shareSaleTaxEffect(shareRutor)
    + buildingAdjustment
    - deficitCarryforward
    + deficitAmountBlock
    + deficitGroupBlock

  // 1.4 / 1.5: the underlag för särskild löneskatt, read from the same
  // pre-closing books as the resultaträkning.
  const slp = computeSarskildLoneskattUnderlag(preClosingTrialBalance.rows)

  const ink2: INK2Rutor = {
    '7011': fyStart,
    '7012': fyEnd,
    '7104': taxableResult >= 0 ? taxableResult : 0,
    // 1.2: the 4.16 underskott plus the koncernbidragsspärrat 4.14 c: the
    // whole deficit carried to the next year (SKV 294, punkt 1.2).
    '7114': (taxableResult < 0 ? Math.abs(taxableResult) : 0) + deficitGroupBlock,
    '7132': slp.underlag,
    '7133': slp.negativtUnderlag,
  }

  // Build INK2S (skattemässiga justeringar, auto-derived basics only)
  const ink2s: INK2SRutor = {
    '7011': fyStart,
    '7012': fyEnd,
    '7650': aretsResultat >= 0 ? aretsResultat : 0,
    '7750': aretsResultat < 0 ? Math.abs(aretsResultat) : 0,
    '7651': taxAmount, // Skatt (ej avdragsgill)
    '7652': financialWriteDowns,
    '7653': nonDeductibleExpenses - financialWriteDowns,
    '7753': dividends,
    '7754': nonTaxableIncome - dividends,
    '7654': schablonintakt.amount,
    '7673': uppraekning.amount,
    ...shareRutor,
    '7666': buildingAdjustment > 0 ? buildingAdjustment : 0,
    '7765': buildingAdjustment < 0 ? -buildingAdjustment : 0,
    '7763': deficitCarryforward,
    '7671': deficitAmountBlock,
    '7672': deficitGroupBlock,
    '7670': taxableResult >= 0 ? taxableResult : 0,
    '7770': taxableResult < 0 ? Math.abs(taxableResult) : 0,
  }

  // An ekonomisk förening that deducts its membership fees (4.5c) must also
  // add back the administration cost those fees cover (4.3c); the ledger
  // cannot split that cost out, so it stays a manual figure.
  const adjustmentItems = taxAdjustments.items ?? []
  const membershipFees = adjustmentItems.find(
    (item) => item.sourceKey === `account:${MEMBERSHIP_FEE_ACCOUNT}` && item.included && item.amount > 0,
  )
  const manualNonDeductible = adjustmentItems.find(
    (item) => item.sourceKey === 'manual:non_deductible_expenses',
  )
  if (membershipFees && !(manualNonDeductible && manualNonDeductible.amount > 0)) {
    warnings.push(
      `Medlemsavgifter ${Math.trunc(membershipFees.amount)} kr har tagits upp som ej skattepliktiga (INK2S 4.5c). De administrationskostnader som avgifterna täcker är inte avdragsgilla och ska anges som ytterligare ej avdragsgilla kostnader (INK2S 4.3c) i bokslutets skattemässiga justeringar.`,
    )
  }
  warnings.push(...typedAndBookedWarnings(adjustmentItems, (period as FiscalPeriod).is_closed))

  // 4.14 a empty and no underskottsregister row for the year: say when last
  // year's own declaration in the app ended in an underskott (never entered
  // for them). With the register switched on, a year it has no row for is
  // the same empty 4.14 a.
  if (deficitCarryforward === 0 && !taxAdjustments.lossRegister?.row && options.priorYearCheck !== false) {
    const hint = await priorYearDeficit(supabase, companyId, period as FiscalPeriod, (id) =>
      generateINK2Declaration(supabase, companyId, id, { priorYearCheck: false }),
    )
    if (hint) warnings.push(priorYearDeficitWarning(hint))
  }

  warnings.push(...schablonintakt.warnings)
  warnings.push(...uppraekning.warnings)
  warnings.push(...buildingTax.warnings)
  warnings.push(...slp.warnings)

  // The avsättning against what the överskott this form declares allows. The
  // bokslut holds the tax until it is corrected; a year that went past the
  // step, or came in closed, is told here. Books that can no longer be changed
  // keep the avsättning, and what is not deducted is added back on 4.3c.
  // Without a row for every account, the överskott is not the year's yet.
  const avsattning = Math.trunc(yearsAvsattning(preClosingTrialBalance.rows, Number(fyEnd.slice(0, 4))).deducted)
  const avsattningCap = exceededAvsattningCap(avsattning, taxableResult + avsattning)
  if (avsattningCap !== null && unmappedAccounts.length === 0) {
    let wayOut = ' Saknas en skattemässig justering, fyll i den i bokslutet (Dispositioner). Rätta annars avsättningen där, innan deklarationen och årsredovisningen lämnas in.'
    if ((period as FiscalPeriod).is_closed) {
      // The manual 4.3c can be that part already: nothing says which costs it is.
      const addedBack = Math.trunc(manualNonDeductible?.amount ?? 0)
      const inOrder = addedBack > 0 && exceededAvsattningCap(avsattning - addedBack, taxableResult + avsattning - addedBack) === null
      wayOut =
        (inOrder
          ? ` Är de ${addedBack} kr som lagts till som ytterligare ej avdragsgilla kostnader (punkt 4.3c) den del av avsättningen som inte får dras av, är avdraget rätt och inget behöver ändras i deklarationen.`
          : '')
        + ` Saknas${inOrder ? ' annars' : ''} en skattemässig justering, eller är avsättningen för hög, rätta det i bokslutet (Dispositioner) om räkenskapsåret kan öppnas igen (Inställningar > Bokföring och skatt > Räkenskapsår).`
        + ` Är årsredovisningen redan undertecknad eller fastställd tar du i stället upp justeringen som saknas, eller ${avsattning - avsattningCap} kr av avsättningen i punkt 4.3c, i deklarationen. ${fileInEtjanstInstead('det beloppet')}`
    }
    warnings.push(
      `Avsättningen till periodiseringsfond är ${avsattning} kr, men högst ${avsattningCap} kr får dras av: ${PFOND_AB_RATE_PCT} av överskottet före avdraget (IL 30 kap. 5 §).${wayOut}`,
    )
  }

  // The year's bolagsskatt booked on 8910 against the tax on the överskott
  // this form declares, computed the way the bokslut books it. Apart, the
  // årsredovisning and 2512 carry a tax worked out on another base (a
  // run_year_end over a stale 8910, an adjustment saved after the tax was
  // booked), so one of the two is wrong. The year's tax accounts only
  // (isYearTaxAccount: 8900, 8910-8919): 7528 also holds earlier years' tax
  // (8920) and deferred tax. Quiet in an open year whose tax is not booked yet.
  const bookedYearTax = truncateToWholeKronor(
    sumOre([...incomeBalances].filter(([account]) => isYearTaxAccount(account)).map(([, balance]) => balance)),
  )
  if (bookedYearTax !== 0 || (period as FiscalPeriod).is_closed) {
    const taxOnDeclared = bolagsskattOn(taxableResult)
    const taxAfterGava = bolagsskattAfterGava(taxableResult, gavaUnderlagOf(confirmedFigures))
    // The skattereduktion for gåvor lowers the tax, but a closed year keeps the
    // tax before it when 1.16 was entered afterwards (settled with the
    // slutskattebesked), and where a gåva can have been paid after the
    // balansdag any part of the reduction can be the year's.
    const near = (tax: number) => Math.abs(bookedYearTax - tax) <= BOOKED_TAX_TOLERANCE_KR
    const fits = near(taxAfterGava)
      || ((period as FiscalPeriod).is_closed && near(taxOnDeclared))
      || (gavaCanFollowYearEnd(period.period_end)
        && bookedYearTax >= taxAfterGava
        && bookedYearTax <= taxOnDeclared + BOOKED_TAX_TOLERANCE_KR)
    if (!fits) {
      const afterGava = taxAfterGava < taxOnDeclared ? `, och ${taxAfterGava} kr efter skattereduktionen för gåva i punkt 1.16` : ''
      warnings.push(
        `Bokförd skatt på årets resultat (konto 8900 och 8910-8919) är ${bookedYearTax} kr, men 20,6 % av överskottet i punkt 1.1 (${ink2['7104']} kr) är ${taxOnDeclared} kr${afterGava}. Skatten är bokförd på ett annat underlag än deklarationen: rätta skatten i bokslutet (Dispositioner) eller de skattemässiga justeringarna innan deklarationen och årsredovisningen lämnas in.`,
      )
    }
  }

  // Add warnings
  if (!(period as FiscalPeriod).is_closed) {
    warnings.push('Räkenskapsåret är inte stängt; deklarationen kan skapas, men siffrorna kan ändras om fler bokföringar görs.')
  } else if (partTransferred === null) {
    const resultLeft = resultLeftWarning(unclosedResult)
    if (resultLeft) warnings.push(resultLeft)
  }

  if (totalAssets === 0 && totalEquityLiabilities === 0 && ink2r['7410'] === 0) {
    warnings.push('Inga bokförda transaktioner hittades för perioden.')
  }

  // A resultatavslut that moved another amount than the result: the balance
  // sheet ties on what it left, so this says what is wrong, open year or not.
  if (partTransferred !== null) {
    const partialTransfer = partialTransferWarning(partTransferred, unclosedResult)
    warnings.push(partialTransfer)
    sruBlockers.push(partialTransfer)
  }

  const resultNotInEquity = resultTransferred ? unclosedResult : withOre.aretsResultat
  const balanceWarning = checkBalanceWarning(withOre.totalAssets, withOre.totalEquityLiabilities + resultNotInEquity)
  if (balanceWarning) {
    warnings.push(balanceWarning)
    sruBlockers.push(balanceWarning)
  }

  // Cross-surface self-check. When the year is closed, the resultaträkning the
  // form reports must equal the årets resultat the books actually carry on 2099,
  // which is also the figure the fastställda årsredovisningen shows. The K2
  // årsredovisning makes the same comparison to the krona, since it evens out
  // the rounding of its rows first (lib/bokslut/ixbrl/k2-mapper.ts).
  //
  // This is the alarm that was missing: when INK2R reported 0 kr against a
  // booked result of 469 542 kr, nothing warned, because the balance sheet
  // still tied out on its own. A customer found it instead.
  //
  // 2099 can also hold last year's result, or have passed this year's on to
  // 2091. INK2R has one row for 2090-2099, so the form is right when the
  // resultatavslut put the result it reports there. The verifikat say so, and
  // are read only in a year where 2099 differs or the income statement may
  // have been emptied: that one lacks amounts, wherever the result went.
  const bookedResult = -(balanceSheetBalances.get('2099') ?? 0)
  const mismatch = resultClosedIntoEquity ? checkResultWarning(withOre.aretsResultat, bookedResult, '2099') : null
  const verifikat =
    verifikatOnAretsResultat ??
    (mismatch || emptiedIncomeStatement(preClosingTrialBalance.rows)
      ? await loadEquityVerifikat(supabase, companyId, period)
      : null)
  const emptied = emptiedIncomeStatement(preClosingTrialBalance.rows, verifikat)
  const emptiedWarning = emptiedIncomeStatementWarning(emptied, resultClosingAccounts(entityType).closing)
  if (emptiedWarning) warnings.push(emptiedWarning)
  if (mismatch) {
    const moved =
      verifikat && !emptied
        ? resultMovedToEquity(verifikat, { closingAccount: '2099', equityAccounts: FREE_EQUITY_ACCOUNTS })
        : null
    if (moved !== null && agreesInBooks(withOre.aretsResultat, moved)) {
      warnings.push(closingAccountWarning(withOre.aretsResultat, bookedResult, '2099'))
    } else {
      const resultWarning = `${mismatch} Årets resultat ska stå på konto 2099: kontrollera bokslutet innan deklarationen lämnas in.`
      warnings.push(resultWarning)
      sruBlockers.push(resultWarning)
    }
  }

  // The balance sheet as it is filed: the result added above, to follow an
  // open year by, is not in it.
  // No warning is not enough: it keeps quiet when neither side is above zero.
  const tiesAsFiled =
    partTransferred === null &&
    !balanceWarning &&
    agreesInBooks(withOre.totalAssets, withOre.totalEquityLiabilities) &&
    agreesInBooks(resultNotInEquity, 0)
  const passedChecks: Ink2Check[] = [
    ...(tiesAsFiled ? (['balance'] as const) : []),
    ...(resultClosedIntoEquity && !mismatch && !emptiedWarning ? (['result'] as const) : []),
    ...(unmappedAccounts.length === 0 && !class9 ? (['accounts'] as const) : []),
  ]

  // INFO.SRU names the submitter's postnummer and postort (both mandatory).
  const addressProblem = sruSubmitterAddressProblem({ postalCode: settings?.postal_code, city: settings?.city })
  if (addressProblem) {
    warnings.unshift(addressProblem)
    sruBlockers.push(addressProblem)
  }

  // The edition of Skatteverket's field table the file follows.
  const fieldTable = resolveInk2FieldTable(period.period_end)
  const fieldTableWarning = ink2FieldTableWarning(fieldTable)
  if (fieldTableWarning) warnings.push(fieldTableWarning)

  // What the books show the declaration needs outside the SRU file (page-1
  // property and avkastningsskatt underlag, bilagor N3B and N12).
  warnings.push(...outsideFileWarnings(closedTrialBalance.rows, preClosingTrialBalance.rows))

  return {
    fiscalYear: {
      id: period.id,
      name: period.name,
      start: period.period_start,
      end: period.period_end,
      isClosed: period.is_closed,
    },
    ink2,
    ink2r,
    ink2s,
    breakdown,
    totals: {
      totalAssets,
      totalEquityLiabilities: adjustedEquityLiabilities,
      operatingResult,
      aretsResultat,
    },
    resultWithOre: roundOre(withOre.aretsResultat),
    resultNotInEquity: roundOre(resultNotInEquity),
    arsredovisningUpplysningar: upplysningar.upplysningar,
    confirmedFigures,
    shareSales: shares.shareSales,
    companyInfo: {
      companyName: settings?.company_name || 'Okänt företag',
      orgNumber,
      entityType,
      addressLine1: settings?.address_line1 || null,
      postalCode: settings?.postal_code || null,
      city: settings?.city || null,
      email: settings?.email || null,
    },
    fieldTableEdition: fieldTable.table.beskattningsperiod,
    // The reasons the file is refused come first, as on the NE-bilaga.
    warnings: [...sruBlockers, ...warnings.filter((warning) => !sruBlockers.includes(warning))],
    sruBlockers,
    unmappedAccounts,
    passedChecks,
  }
}
