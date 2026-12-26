import type { SupabaseClient } from '@supabase/supabase-js'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { sumOre, truncateToWholeKronor } from '@/lib/money'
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
import { schablonintaktForTaxYear } from '@/lib/reports/ink2/schablonintakt'
import { internalAccountingNet } from '@/lib/reports/internal-accounting'
import {
  BAS_EQUITY_ACCOUNTS,
  emptiedIncomeStatement,
  loadEquityVerifikat,
  resultInEquity,
  resultMovedToEquity,
  type EquityVerifikat,
} from '@/lib/reports/result-in-equity'
import {
  SIGN_RECLASSIFICATION_RULES,
  selectReclassifiedAccounts,
  type SignReclassificationId,
} from '@/lib/reports/sign-reclassification'
import {
  filesIncomeReturn,
  resolveCompanyEntityType,
  resultClosingAccounts,
} from '@/lib/company/entity-type'
import {
  existingFonderFromTrialBalance,
  resolveSchablonintaktRate,
  SchablonintaktRateNotConfiguredError,
  type ExistingFond,
} from '@/lib/bokslut/reserves/periodiseringsfond-service'
import type { TrialBalanceRow } from '@/types'
import { ink3Beskattningsperiod, resolveInk3FieldTable, type Ink3Blankett, type Ink3FieldTable } from './field-table'
import {
  INK3R_COMPANY_COUPLED_INCOME_CODES,
  INK3R_SERVICE_FEES,
  ink3AccountTarget,
  ink3BasAccountTarget,
} from './account-mapping'
import {
  ink3Layout,
  INK3_DERIVED_CODES,
  INK3_EXCLUSIVE_PAIRS,
  INK3R_BOOKKEEPING_RESULT,
  INK3R_EQUITY,
  INK3R_TAXABLE_RESULT,
  INK3S_CARRIED_RESULT,
  INK3S_PFOND_SCHABLON,
  INK3S_SURPLUS,
  INK3SUF_FROM_INK3R,
} from './layout'
import { loadInk3Inputs } from './inputs'
import { ink3FieldsAwaitingInput } from './presentation'
import { computeInk3FirstPage } from './first-page'
import { ink3kWarning, outsideUnderlagWarnings } from './outside-underlag'
import type {
  Ink3AccountLine,
  Ink3ClassifiableAccount,
  Ink3Field,
  Ink3FieldSource,
  Ink3FieldValue,
  Ink3Inputs,
  Ink3NeedsInputReason,
  Ink3Treatment,
  Ink3Underlag,
} from './types'
import { requireFiscalPeriod } from '@/lib/bookkeeping/fiscal-period-row'
import { readRegisteredFormNotice } from '@/lib/company/registered-form'

/**
 * INK3 underlag (Inkomstdeklaration 3, ideell förening): per-ruta values for
 * INK3R (balance sheet and both income statement columns), INK3S and
 * INK3SUF, for the user to type into Skatteverket's e-tjänst. Where
 * Skatteverket's Inkomstdeklaration 2-4 API is switched on, the skatteverket
 * extension also sends it as XBRL (buildInk3Xbrl) to the förening's eget
 * utrymme, for a representative to sign on Mina sidor. No SRU file is built
 * (product decision 2026-10-15, delivery path (a)); the `filing` map is the
 * shape an SRU bilaga would reuse later.
 *
 * What is filled from the books and what is the user's:
 *   - INK3R balance sheet (5.1-5.21): the closed books, BAS INK3R coupling,
 *     with the sign reclassification every statutory balance sheet shares.
 *   - INK3R "enligt redovisningen" (6.1-6.19): the books before the
 *     resultatavslut, like INK2R (the closing verifikat would zero them).
 *   - INK3R "som ska tas upp/dras av": the per-account treatment the company
 *     sets (product decision 2026-10-15, split per account): a taxable
 *     account counts in full, an exempt one not at all, and a shared or
 *     unclassified account leaves the ruta waiting for the user's figure.
 *   - 6.20, 6.21, 7.1, 7.2, 7.9 and 7.10 are the blankett's own sums.
 *   - 7.5a: the schablonintäkt on the periodiseringsfonder at the start of the
 *     year, from the same service and rate table as INK2S 4.6a.
 *   - INK3SUF 4.1, 4.2 and 4.5: the exempt accounts of INK3R 6.1, 6.3 and
 *     6.4, the rows Skatteverket defines in the same words (INK3SUF_FROM_INK3R).
 *   - Everything else on INK3S and INK3SUF is entered by the user.
 *   - Any ruta except the sums can be overridden.
 *
 * Whether the förening is allmännyttig is the user's statement, never the
 * product's. It decides whether INK3SUF is filed, and with the per-account
 * treatment whether INK3R and INK3S are: an allmännyttig förening with only
 * tax-exempt activity files the first page and INK3SUF alone (Skatteverket,
 * "Deklarera och betala skatt i en ideell förening eller ett trossamfund").
 */

export class Ink3WrongLegalFormError extends Error {
  readonly code = 'TAX_DECL_INK3_WRONG_LEGAL_FORM'
  constructor() {
    super('INK3-underlaget gäller bara ideella föreningar.')
    this.name = 'Ink3WrongLegalFormError'
  }
}

/**
 * INK3R boxes each shared sign-reclassification rule moves between (rules in
 * lib/reports/sign-reclassification.ts, shared with INK2R and the K2
 * årsredovisning). A test pins that each rule's range maps to `from`.
 */
export const INK3R_SIGN_RECLASSIFICATION_ROUTES: Record<SignReclassificationId, { from: string; to: string }> = {
  tax_account_credit_to_liability: { from: '8728', to: '8741' },
  tax_liability_debit_to_receivable: { from: '8741', to: '8728' },
  vat_liability_debit_to_receivable: { from: '8743', to: '8728' },
}

interface Contribution {
  accountNumber: string
  accountName: string
  /** Raw ledger balance, debit-positive. */
  balance: number
}

interface ResultAccount extends Contribution {
  target: { kind: 'field'; code: string } | { kind: 'net'; plusCode: string; minusCode: string }
}

function toSignedBalances(rows: TrialBalanceRow[]): Map<string, number> {
  const balances = new Map<string, number>()
  for (const row of rows) {
    balances.set(row.account_number, (Number(row.closing_debit) || 0) - (Number(row.closing_credit) || 0))
  }
  return balances
}

function isNonZero(amount: number): boolean {
  return Math.abs(amount) >= 0.005
}

/** The accounts of 5.12 Eget kapital, the row årets resultat belongs on. */
const EQUITY_ROW_ACCOUNTS = BAS_EQUITY_ACCOUNTS.filter((account) => {
  const target = ink3AccountTarget(account)
  return target?.kind === 'field' && target.code === INK3R_EQUITY
})

/** Add an amount and its account line to a box. */
function addTo(
  sums: Map<string, number>,
  lines: Map<string, Ink3AccountLine[]>,
  code: string,
  line: { accountNumber: string; accountName: string; amount: number; treatment: Ink3Treatment | null },
): void {
  sums.set(code, (sums.get(code) ?? 0) + line.amount)
  const list = lines.get(code) ?? []
  list.push({ ...line, amount: truncateToWholeKronor(line.amount) })
  lines.set(code, list)
}

export interface Ink3EngineInput {
  table: Ink3FieldTable
  inputs: Ink3Inputs
  closedRows: TrialBalanceRow[]
  preClosingRows: TrialBalanceRow[]
  /** The profile's closing account (årets resultat), for the cross-check. */
  closingAccount: string
  /** Periodiseringsfonder with their opening balances, for 7.5a. */
  fonder: ExistingFond[]
  /**
   * The räkenskapsår, YYYY-MM-DD. The year it ends in keys the schablonintäkt
   * rate; its length in months adjusts the schablonintäkt (IL 30 kap. 6 a §).
   */
  periodStart: string
  periodEnd: string
  isClosed: boolean
  hasLinkedClosingEntry: boolean
  /** The year's verifikat on eget kapital (loadEquityVerifikat), null when not read. */
  equityVerifikat: EquityVerifikat[] | null
  /**
   * Each account's SRU code in the company's chart. An income account whose
   * code names one of the rows 6.1-6.5 goes to that row (account-mapping.ts).
   */
  accountSruCodes?: ReadonlyMap<string, string | null>
}

export interface Ink3EngineResult {
  fields: Ink3Field[]
  filing: Record<string, number | string>
  firstPage: Ink3Underlag['firstPage']
  accounts: Ink3ClassifiableAccount[]
  totals: Ink3Underlag['totals']
  complete: boolean
  sufApplicable: boolean
  blanketter: Ink3Blankett[]
  warnings: string[]
  blockers: string[]
  resultNotInEquity: number
  /** The closing account does not hold årets resultat, the income statement may be emptied, or 899x holds part of a transfer: `equityVerifikat` say which. */
  needsEquityVerifikat: boolean
}

/**
 * The pure computation: trial balances, inputs and fonder in, every field out.
 * Split from the database reads so fixtures can drive it directly.
 */
export function computeInk3Underlag(input: Ink3EngineInput): Ink3EngineResult {
  const { table, inputs } = input
  const layout = ink3Layout(table)
  const warnings: string[] = []
  // Why INK3R, as it would be filed, does not tie to the books.
  const ink3rBlockers: string[] = []

  const balanceSheetBalances = toSignedBalances(input.closedRows)
  const incomeBalances = toSignedBalances(input.preClosingRows)
  const names = new Map<string, string>()
  for (const row of [...input.closedRows, ...input.preClosingRows]) names.set(row.account_number, row.account_name)
  const nameOf = (account: string) => names.get(account) || `Konto ${account}`

  // ── Collect each account's contribution ──────────────────────────────
  const balanceContributions = new Map<string, Contribution[]>()
  const resultAccounts: ResultAccount[] = []
  const unmapped: string[] = []
  const allAccounts = [...new Set([...balanceSheetBalances.keys(), ...incomeBalances.keys()])].sort()

  for (const accountNumber of allAccounts) {
    const classChar = accountNumber.charAt(0)
    if (classChar < '1' || classChar > '8') continue
    const isBalanceAccount = classChar === '1' || classChar === '2'
    const balance = isBalanceAccount
      ? (balanceSheetBalances.get(accountNumber) ?? 0)
      : (incomeBalances.get(accountNumber) ?? 0)
    const target = ink3AccountTarget(accountNumber, input.accountSruCodes?.get(accountNumber))
    if (target?.kind === 'result') continue
    if (!isNonZero(balance)) continue
    const contribution = { accountNumber, accountName: nameOf(accountNumber), balance }
    if (isBalanceAccount && target?.kind === 'field') {
      const list = balanceContributions.get(target.code) ?? []
      list.push(contribution)
      balanceContributions.set(target.code, list)
    } else if (!isBalanceAccount && target) {
      resultAccounts.push({ ...contribution, target })
    } else {
      unmapped.push(`${accountNumber} (${contribution.accountName})`)
    }
  }
  if (unmapped.length > 0) {
    warnings.push(
      `Konton utan ruta på INK3R enligt BAS kopplingstabell: ${unmapped.join(', ')}. Saldona finns inte med i underlaget; flytta dem till ett konto med ruta eller ange rutans belopp själv.`,
    )
  }

  // Shared sign reclassification: a credit 1630 is a skatteskuld, a debit
  // 25xx or 26xx a fordran. Whole account rows move.
  for (const rule of SIGN_RECLASSIFICATION_RULES) {
    const route = INK3R_SIGN_RECLASSIFICATION_ROUTES[rule.id]
    const moving = new Set(selectReclassifiedAccounts(rule, balanceSheetBalances))
    if (moving.size === 0) continue
    const source = balanceContributions.get(route.from) ?? []
    const moved = source.filter((c) => moving.has(c.accountNumber))
    if (moved.length === 0) continue
    balanceContributions.set(route.from, source.filter((c) => !moving.has(c.accountNumber)))
    balanceContributions.set(route.to, [...(balanceContributions.get(route.to) ?? []), ...moved])
    warnings.push(rule.warning)
  }

  // ── Books: balance sheet and the bookkeeping column ──────────────────
  const bookSums = new Map<string, number>()
  const bookLines = new Map<string, Ink3AccountLine[]>()
  // The same lines before the öre are dropped, for the INK3SUF rutor that
  // sum them again (INK3SUF_FROM_INK3R): a sum of truncated lines can fall
  // short of the INK3R ruta it comes from.
  const bookRawLines = new Map<string, Array<{ accountNumber: string; accountName: string; amount: number; treatment: Ink3Treatment | null }>>()
  const addToBook = (code: string, line: { accountNumber: string; accountName: string; amount: number; treatment: Ink3Treatment | null }) => {
    addTo(bookSums, bookLines, code, line)
    bookRawLines.set(code, [...(bookRawLines.get(code) ?? []), line])
  }
  const assets = new Set(layout.assetCodes)
  for (const [code, list] of balanceContributions) {
    for (const c of list) {
      addToBook(code, {
        accountNumber: c.accountNumber,
        accountName: c.accountName,
        amount: assets.has(code) ? c.balance : -c.balance,
        treatment: null,
      })
    }
  }

  const signOf = new Map(layout.incomeStatement.map((row) => [row.code, row.sign]))
  const taxSums = new Map<string, number>()
  const taxLines = new Map<string, Ink3AccountLine[]>()
  const taxWaiting = new Map<string, Ink3NeedsInputReason>()
  const classifiable: Ink3ClassifiableAccount[] = []
  const rutaOf = (code: string) => table.byCode.get(code)?.ruta ?? code

  // A shared or unclassified account leaves the taxable box waiting for the
  // user's figure; unclassified wins, since it is the one to fix first.
  const markWaiting = (code: string | null, treatment: 'shared' | null) => {
    if (!code) return
    if (treatment === null) taxWaiting.set(code, 'unclassified_account')
    else if (taxWaiting.get(code) !== 'unclassified_account') taxWaiting.set(code, 'shared_account')
  }

  const netGroups = new Map<string, { plusCode: string; minusCode: string; members: ResultAccount[] }>()
  for (const account of resultAccounts) {
    const stored = inputs.accountTreatments[account.accountNumber] ?? null
    if (account.target.kind === 'field') {
      const code = account.target.code
      // 6.2: "Föreningen, stiftelsen eller trossamfundet ska alltid betala
      // skatt på serviceavgifter" (Skatteverket, Så fyller du i
      // Inkomstdeklaration 3): the whole amount is taxable, nothing to choose.
      const alwaysTaxable = code === INK3R_SERVICE_FEES
      const treatment = alwaysTaxable ? 'taxable' : stored
      // A cost is positive in its minus box, an income in its plus box.
      const amount = signOf.get(code) === '-' ? account.balance : -account.balance
      const twin = layout.taxableTwin.get(code) ?? null
      const line = { accountNumber: account.accountNumber, accountName: account.accountName, amount, treatment: twin ? treatment : null }
      addToBook(code, line)
      if (twin && alwaysTaxable) {
        addTo(taxSums, taxLines, twin, line)
      } else if (twin) {
        classifiable.push({ accountNumber: account.accountNumber, accountName: account.accountName, ruta: rutaOf(code), amount: truncateToWholeKronor(amount), treatment })
        if (treatment === 'taxable') addTo(taxSums, taxLines, twin, line)
        else if (treatment !== 'exempt') markWaiting(twin, treatment)
      }
    } else {
      const key = `${account.target.plusCode}|${account.target.minusCode}`
      const group = netGroups.get(key) ?? { plusCode: account.target.plusCode, minusCode: account.target.minusCode, members: [] }
      group.members.push(account)
      netGroups.set(key, group)
    }
  }

  for (const group of netGroups.values()) {
    const net = sumOre(group.members.map((m) => -m.balance))
    const toPlus = net >= 0
    const bookCode = toPlus ? group.plusCode : group.minusCode
    const plusTwin = layout.taxableTwin.get(group.plusCode) ?? null
    const minusTwin = layout.taxableTwin.get(group.minusCode) ?? null
    const ruta = rutaOf(group.plusCode) === rutaOf(group.minusCode)
      ? rutaOf(group.plusCode)
      : `${rutaOf(group.plusCode)}/${rutaOf(group.minusCode)}`
    for (const m of group.members) {
      const treatment = inputs.accountTreatments[m.accountNumber] ?? null
      addToBook(bookCode, {
        accountNumber: m.accountNumber,
        accountName: m.accountName,
        amount: toPlus ? -m.balance : m.balance,
        treatment,
      })
      classifiable.push({ accountNumber: m.accountNumber, accountName: m.accountName, ruta, amount: truncateToWholeKronor(-m.balance), treatment })
      if (treatment === null || treatment === 'shared') {
        markWaiting(plusTwin, treatment)
        markWaiting(minusTwin, treatment)
      }
    }
    const taxable = group.members.filter((m) => inputs.accountTreatments[m.accountNumber] === 'taxable')
    if (taxable.length > 0) {
      const taxNet = sumOre(taxable.map((m) => -m.balance))
      const taxCode = taxNet >= 0 ? plusTwin : minusTwin
      if (taxCode) {
        for (const m of taxable) {
          addTo(taxSums, taxLines, taxCode, {
            accountNumber: m.accountNumber,
            accountName: m.accountName,
            amount: taxNet >= 0 ? -m.balance : m.balance,
            treatment: 'taxable',
          })
        }
      }
    }
  }

  // ── INK3SUF from the exempt accounts (INK3SUF_FROM_INK3R) ────────────
  const sufSources = new Map(INK3SUF_FROM_INK3R.filter(([suf, book]) => table.byCode.has(suf) && table.byCode.has(book)))
  const sufSums = new Map<string, number>()
  const sufLines = new Map<string, Ink3AccountLine[]>()
  const sufWaiting = new Map<string, Ink3NeedsInputReason>()
  for (const [sufCode, bookCode] of sufSources) {
    // 6.1 has no taxable column: medlemsavgifter are never taxed.
    const exemptByLaw = !layout.taxableTwin.get(bookCode)
    for (const line of bookRawLines.get(bookCode) ?? []) {
      if (exemptByLaw || line.treatment === 'exempt') addTo(sufSums, sufLines, sufCode, line)
      else if (line.treatment === null) sufWaiting.set(sufCode, 'unclassified_account')
      else if (line.treatment === 'shared' && sufWaiting.get(sufCode) !== 'unclassified_account') {
        sufWaiting.set(sufCode, 'shared_account')
      }
    }
  }

  // ── Fields, in Skatteverket's order ──────────────────────────────────
  const overrides = inputs.fieldOverrides
  const unknownOverrides = Object.keys(overrides).filter((code) => !table.byCode.has(code) || INK3_DERIVED_CODES.has(code))
  if (unknownOverrides.length > 0) {
    warnings.push(`Sparade värden för fältkod ${unknownOverrides.join(', ')} används inte: koden finns inte för ${table.beskattningsperiod} eller är en summa.`)
  }

  const fields = new Map<string, Ink3Field>()
  const taxableTwins = new Set([...layout.taxableTwin.values()].filter((c): c is string => c !== null))
  const bookCodes = new Set([...layout.assetCodes, ...layout.equityLiabilityCodes, ...layout.incomeStatement.map((r) => r.code)])

  // 7.5a: schablonintäkt on the fonder at the start of the year, "justeras i
  // motsvarande mån" for a year longer or shorter than twelve months (IL 30
  // kap. 6 a § andra stycket). The rule is INK2S 4.6a's
  // (schablonintaktForTaxYear in lib/reports/ink2/schablonintakt.ts), with
  // its fail-closed cases: the ruta waits for the user's figure instead.
  let schablon: number | null
  const closingYear = parseInt(input.periodEnd.slice(0, 4), 10)
  const base = sumOre(input.fonder.map((f) => Math.max(0, f.opening_balance)))
  try {
    const rate = resolveSchablonintaktRate(closingYear, input.fonder)
    const year = rate === 0 ? null : schablonintaktForTaxYear(base, input.periodStart, input.periodEnd, () => rate)
    if (year === null) {
      schablon = 0
    } else if (!year.settled) {
      schablon = null
      warnings.push(
        year.reason === 'not_whole_months'
          ? 'Schablonintäkten på periodiseringsfonder räknas bara ut när räkenskapsåret börjar den första dagen i en månad, slutar den sista dagen i en månad och är högst 18 månader. Ange beloppet i ruta 7.5a själv.'
          : 'Schablonintäkten räknas inte ut för räkenskapsår som började före 2019. Ange beloppet i ruta 7.5a själv.',
      )
    } else {
      schablon = year.amount
      if (year.months !== 12 && schablon > 0) {
        warnings.push(
          `Schablonintäkten i ruta 7.5a är justerad för ett räkenskapsår på ${year.months} månader (${year.months}/12 av helårsbeloppet). Kontrollera beloppet.`,
        )
      }
    }
  } catch (err) {
    if (!(err instanceof SchablonintaktRateNotConfiguredError)) throw err
    schablon = null
    warnings.push(
      `Räntesatsen för schablonintäkt på periodiseringsfonder för ${closingYear} är inte inlagd. Ange beloppet i ruta 7.5a själv.`,
    )
  }
  if (input.fonder.some((f) => f.balance < f.opening_balance - 0.005)) {
    warnings.push(
      'En periodiseringsfond har återförts under året. Kontrollera om ett uppräknat belopp ska tas upp i ruta 7.5c.',
    )
  }

  const valueOf = (code: string): number => {
    const v = fields.get(code)?.value
    return typeof v === 'number' ? v : 0
  }

  for (const def of table.fields) {
    const override = INK3_DERIVED_CODES.has(def.code) ? undefined : overrides[def.code]
    let computed: number | null = null
    let source: Ink3FieldSource = 'input'
    let accounts: Ink3AccountLine[] = []
    let waiting: Ink3NeedsInputReason | null = null

    if (bookCodes.has(def.code)) {
      computed = truncateToWholeKronor(bookSums.get(def.code) ?? 0)
      accounts = bookLines.get(def.code) ?? []
      source = 'books'
    } else if (taxableTwins.has(def.code)) {
      computed = truncateToWholeKronor(taxSums.get(def.code) ?? 0)
      accounts = taxLines.get(def.code) ?? []
      source = 'books'
      waiting = taxWaiting.get(def.code) ?? null
    } else if (def.code === INK3S_PFOND_SCHABLON) {
      computed = schablon
      source = 'computed'
      waiting = schablon === null ? 'not_computable' : null
    } else if (sufSources.has(def.code)) {
      computed = truncateToWholeKronor(sufSums.get(def.code) ?? 0)
      accounts = sufLines.get(def.code) ?? []
      source = 'books'
      waiting = sufWaiting.get(def.code) ?? null
    } else if (INK3_DERIVED_CODES.has(def.code)) {
      source = 'computed'
      computed = 0 // filled below, once the parts are known
    }

    const hasOverride = override !== undefined
    const value: Ink3FieldValue | null = hasOverride ? override : computed
    fields.set(def.code, {
      code: def.code,
      blankett: def.blankett,
      ruta: def.ruta,
      label: def.label,
      column: def.column,
      sign: def.sign,
      datatyp: def.datatyp,
      value,
      computed,
      source: hasOverride ? (source === 'input' ? 'input' : 'override') : source,
      overridable: !INK3_DERIVED_CODES.has(def.code),
      needsInput: !hasOverride && waiting !== null,
      needsInputReason: hasOverride ? null : waiting,
      accounts,
    })
  }

  const setSum = (code: string, amount: number) => {
    const field = fields.get(code)
    if (field) {
      field.value = amount
      field.computed = amount
    }
  }

  // 6.20: årets resultat enligt bokföringen, from the final bookkeeping boxes.
  const bookkeepingResult = layout.incomeStatement.reduce(
    (sum, row) => sum + (row.sign === '+' ? valueOf(row.code) : -valueOf(row.code)),
    0,
  )
  setSum(INK3R_BOOKKEEPING_RESULT.profit, Math.max(bookkeepingResult, 0))
  setSum(INK3R_BOOKKEEPING_RESULT.loss, Math.max(-bookkeepingResult, 0))

  // 6.21: the taxable column's result, carried to 7.1/7.2.
  const taxableResult = layout.incomeStatement.reduce((sum, row) => {
    const twin = layout.taxableTwin.get(row.code)
    if (!twin) return sum
    return sum + (row.sign === '+' ? valueOf(twin) : -valueOf(twin))
  }, 0)
  setSum(INK3R_TAXABLE_RESULT.profit, Math.max(taxableResult, 0))
  setSum(INK3R_TAXABLE_RESULT.loss, Math.max(-taxableResult, 0))
  setSum(INK3S_CARRIED_RESULT.profit, Math.max(taxableResult, 0))
  setSum(INK3S_CARRIED_RESULT.loss, Math.max(-taxableResult, 0))

  // 7.9/7.10: rows 7.1-7.8 by their printed sign.
  const taxableSurplus = layout.surplusTerms.reduce((sum, term) => sum + term.factor * valueOf(term.code), 0)
  setSum(INK3S_SURPLUS.profit, Math.max(taxableSurplus, 0))
  setSum(INK3S_SURPLUS.loss, Math.max(-taxableSurplus, 0))

  // ── Checks ───────────────────────────────────────────────────────────
  const totalAssets = layout.assetCodes.reduce((sum, code) => sum + valueOf(code), 0)
  const totalEquityLiabilities = layout.equityLiabilityCodes.reduce((sum, code) => sum + valueOf(code), 0)

  // The result the books give, before any override, for the balance and
  // årets resultat checks: from the rows as they are filed, and from the same
  // rows with their öre, which is what the checks compare.
  const resultOf = (amountOf: (code: string) => number): number =>
    layout.incomeStatement.reduce((sum, row) => sum + (row.sign === '+' ? amountOf(row.code) : -amountOf(row.code)), 0)
  const bookSum = (code: string): number => bookSums.get(code) ?? 0
  const booksResult = resultOf((code) => truncateToWholeKronor(bookSum(code)))
  const booksResultWithOre = resultOf(bookSum)
  // A row as it is filed, with its öre: the books' amount and what a figure
  // the user entered changes it by. Entered in whole kronor, it changes no öre.
  const rowWithOre = (code: string): number => bookSum(code) + valueOf(code) - truncateToWholeKronor(bookSum(code))
  const { unclosedResult, resultTransferred, partTransferred, needsEquityVerifikat } = resultInEquity(
    input.closedRows,
    input.preClosingRows,
    input.equityVerifikat,
  )
  const resultClosedIntoEquity =
    Math.abs(unclosedResult) <= ROUNDING_TOLERANCE_KR && (resultTransferred || input.hasLinkedClosingEntry)
  const resultNotInEquity = resultTransferred ? unclosedResult : booksResultWithOre
  const adjustedEquityLiabilities = resultTransferred
    ? totalEquityLiabilities + truncateToWholeKronor(unclosedResult)
    : totalEquityLiabilities + booksResult

  if (!input.isClosed) {
    warnings.push('Räkenskapsåret är inte stängt; underlaget kan tas fram, men siffrorna kan ändras om fler bokföringar görs.')
  } else if (partTransferred === null) {
    const resultLeft = resultLeftWarning(unclosedResult)
    if (resultLeft) warnings.push(resultLeft)
  }
  if (input.closedRows.every((r) => !isNonZero((Number(r.closing_debit) || 0) - (Number(r.closing_credit) || 0)))
    && input.preClosingRows.every((r) => !isNonZero((Number(r.closing_debit) || 0) - (Number(r.closing_credit) || 0)))) {
    warnings.push('Inga bokförda transaktioner hittades för perioden.')
  }
  const emptied = emptiedIncomeStatement(input.preClosingRows, input.equityVerifikat)
  const emptiedWarning = emptiedIncomeStatementWarning(emptied, input.closingAccount)
  if (emptiedWarning) warnings.push(emptiedWarning)
  // A resultatavslut that moved another amount than the result: the balance
  // sheet ties on what it left, so this says what is wrong, open year or not.
  if (partTransferred !== null) {
    const partialTransfer = partialTransferWarning(partTransferred, unclosedResult)
    warnings.push(partialTransfer)
    ink3rBlockers.push(partialTransfer)
  }
  const balanceWarning = checkBalanceWarning(
    layout.assetCodes.reduce((sum, code) => sum + rowWithOre(code), 0),
    layout.equityLiabilityCodes.reduce((sum, code) => sum + rowWithOre(code), 0) + resultNotInEquity,
  )
  if (balanceWarning) {
    // Only with the stop: a figure the user entered can have put right what class 9 holds.
    const class9 = class9Warning(input.closedRows)
    if (class9) {
      warnings.push(class9)
      ink3rBlockers.push(class9)
    }
    warnings.push(balanceWarning)
    ink3rBlockers.push(balanceWarning)
  }
  const booked = -(balanceSheetBalances.get(input.closingAccount) ?? 0)
  // 6.20 as filed, the user's own figures included: they can put right
  // what the accounts alone miss, or break what they give.
  const resultFiled = resultOf(rowWithOre)
  const resultWarning = resultClosedIntoEquity ? checkResultWarning(resultFiled, booked, input.closingAccount) : null
  if (resultWarning) {
    // 5.12 is one row for all of eget kapital, so a result booked to 2067, or
    // to a 2069 that still holds last year's, is filed right all the same. An
    // emptied income statement lacks amounts, wherever the result went.
    const moved =
      input.equityVerifikat && !emptied
        ? resultMovedToEquity(input.equityVerifikat, { closingAccount: input.closingAccount, equityAccounts: EQUITY_ROW_ACCOUNTS })
        : null
    if (moved !== null && agreesInBooks(resultFiled, moved)) {
      warnings.push(closingAccountWarning(resultFiled, booked, input.closingAccount))
    } else {
      // The closing of another system may have counted class 9 in the result it booked.
      const internal = internalAccountingNet(input.preClosingRows, (row) => (Number(row.closing_credit) || 0) - (Number(row.closing_debit) || 0))
      const class9 = agreesInBooks(resultFiled + internal, booked) ? class9Warning(input.preClosingRows) : null
      if (class9 && !warnings.includes(class9)) {
        warnings.push(class9)
        ink3rBlockers.push(class9)
      }
      warnings.push(resultWarning)
      ink3rBlockers.push(resultWarning)
    }
  }

  for (const field of fields.values()) {
    if (field.datatyp === 'Numeriskt_B' && typeof field.value === 'number' && field.value < 0) {
      warnings.push(
        `Ruta ${field.ruta ?? field.code} (fältkod ${field.code}) blir ${field.value} kr, men rutan tar bara belopp från 0. Kontrollera kontona bakom rutan.`,
      )
    }
  }
  for (const [a, b] of INK3_EXCLUSIVE_PAIRS) {
    if (fields.get(a)?.value === true && fields.get(b)?.value === true) {
      warnings.push(`Fältkod ${a} och ${b} kan inte båda vara ikryssade.`)
    }
  }

  // A figure saved on an income row replaces the books. An account BAS couples
  // to that row that now sits on another one (3980-3989 and 3993 on 6.3, or
  // moved by the company's SRU code) may still be inside a figure saved before
  // it moved, and would then count twice.
  const movedOffSavedRow = new Map<string, string[]>()
  for (const account of resultAccounts) {
    if (account.target.kind !== 'field') continue
    const bas = ink3BasAccountTarget(account.accountNumber)
    if (bas?.kind !== 'field' || bas.code === account.target.code) continue
    if (!INK3R_COMPANY_COUPLED_INCOME_CODES.includes(bas.code)) continue
    const twin = layout.taxableTwin.get(bas.code) ?? null
    if (overrides[bas.code] === undefined && (twin === null || overrides[twin] === undefined)) continue
    movedOffSavedRow.set(bas.code, [
      ...(movedOffSavedRow.get(bas.code) ?? []),
      `${account.accountNumber} (ruta ${rutaOf(account.target.code)})`,
    ])
  }
  for (const [code, moved] of movedOffSavedRow) {
    const one = moved.length === 1
    warnings.push(
      `Ruta ${rutaOf(code)} har ett sparat belopp. ${one ? 'Konto' : 'Kontona'} ${moved.join(', ')} hör till ${rutaOf(code)} i BAS kopplingstabell men redovisas i en annan ruta: kontrollera att det sparade beloppet inte också räknar med ${one ? 'kontot' : 'dem'}.`,
    )
  }

  const sufApplicable = inputs.allmannyttig === true
  // Taxable activity: an account in the taxable column (6.2 always), an
  // account not classified exempt, periodiseringsfonder, or an amount the
  // user entered on INK3S, in the taxable column or on 6.2 (serviceavgifter
  // are always taxed). Until every account is classified the answer is not
  // known, so INK3R and INK3S stay.
  const serviceFees = fields.get(INK3R_SERVICE_FEES)?.value
  const taxableActivity =
    [...taxLines.values()].some((lines) => lines.length > 0)
    || (typeof serviceFees === 'number' && serviceFees !== 0)
    || classifiable.some((a) => a.treatment !== 'exempt')
    || input.fonder.some((f) => f.opening_balance > 0)
    || [...fields.values()].some(
      (f) =>
        (f.blankett === 'INK3S' || f.column === 'skattepliktig')
        && (f.source === 'input' || f.source === 'override')
        && typeof f.value === 'number'
        && f.value !== 0,
    )
  // "Om föreningen eller trossamfundet uppfyller kraven för att vara
  // allmännyttig och bara har skattefri verksamhet ska du bara lämna in
  // bilagan särskild uppgift tillsammans med deklarationens första sida."
  const onlyExemptActivity = sufApplicable && !taxableActivity
  const blanketter: Ink3Blankett[] = onlyExemptActivity
    ? ['INK3SUF']
    : sufApplicable
      ? ['INK3R', 'INK3S', 'INK3SUF']
      : ['INK3R', 'INK3S']
  const filed = (field: Ink3Field) => blanketter.includes(field.blankett)

  // What the förening has left to fill in.
  const incomplete: string[] = []
  const waitingFields = ink3FieldsAwaitingInput([...fields.values()], blanketter)
  if (waitingFields.length > 0) {
    incomplete.push(
      `${waitingFields.length} ${waitingFields.length === 1 ? 'ruta behöver' : 'rutor behöver'} din bedömning: konton som är delade eller inte klassade, eller ett belopp som inte kan räknas fram.`,
    )
  }
  if (inputs.allmannyttig === null) {
    incomplete.push('Ange om föreningen är allmännyttig. Bedömningen är föreningens egen; den avgör om INK3SUF ska lämnas.')
  }

  // INK3SUF: "Här fyller du i föreningen eller trossamfundets ändamål enligt
  // stadgarna. Du kan fylla i ett eller flera alternativ."
  const purposeStated = table.fields.some(
    (f) => f.blankett === 'INK3SUF' && f.datatyp === 'Str_X' && fields.get(f.code)?.value === true,
  )
  if (sufApplicable && !purposeStated) {
    incomplete.push('Kryssa i föreningens ändamål enligt stadgarna på särskild uppgift (INK3SUF).')
  }

  const filing: Record<string, number | string> = {}
  for (const field of fields.values()) {
    if (!filed(field)) continue
    if (typeof field.value === 'number' && field.value !== 0) filing[field.code] = field.value
    else if (field.value === true) filing[field.code] = 'X'
    else if (typeof field.value === 'string' && field.value.trim() !== '') filing[field.code] = field.value
  }

  classifiable.sort((a, b) => a.accountNumber.localeCompare(b.accountNumber))

  const firstPage = computeInk3FirstPage({
    edition: input.table.beskattningsperiod,
    surplus: { profit: fields.get(INK3S_SURPLUS.profit), loss: fields.get(INK3S_SURPLUS.loss) },
    preClosingRows: input.preClosingRows,
    entered: inputs.firstPage ?? {},
  })
  warnings.push(...firstPage.warnings)
  warnings.push(...outsideUnderlagWarnings(input.closedRows, input.preClosingRows, firstPage.fields))
  const ink3k = ink3kWarning([...fields.values()])
  if (ink3k) warnings.push(ink3k)

  // INK3SUF alone carries no balance sheet or result to hold to the books.
  const blockers = [...(blanketter.includes('INK3R') ? ink3rBlockers : []), ...incomplete]

  return {
    fields: [...fields.values()],
    filing,
    firstPage: firstPage.fields,
    accounts: classifiable,
    totals: {
      totalAssets,
      totalEquityLiabilities: adjustedEquityLiabilities,
      bookkeepingResult,
      taxableResult,
      taxableSurplus,
    },
    complete: incomplete.length === 0,
    sufApplicable,
    blanketter,
    // What stops the send comes first, as on the INK2.
    warnings: [...blockers, ...warnings.filter((warning) => !blockers.includes(warning))],
    blockers,
    resultNotInEquity: sumOre([resultNotInEquity]),
    needsEquityVerifikat: resultWarning !== null || emptied !== null || needsEquityVerifikat,
  }
}

/** Generate the INK3 underlag for a räkenskapsår of an ideell förening. */
export async function generateInk3Underlag(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<Ink3Underlag> {
  const periodRead = await supabase
    .from('fiscal_periods')
    .select('id, name, period_start, period_end, is_closed, closing_entry_id, opening_balance_entry_id')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .single()
  const period = requireFiscalPeriod(periodRead)

  const { data: settings } = await supabase
    .from('company_settings')
    .select('company_name, org_number, entity_type')
    .eq('company_id', companyId)
    .maybeSingle()
  const entityType = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  if (filesIncomeReturn(entityType) !== 'INK3') throw new Ink3WrongLegalFormError()

  const table = resolveInk3FieldTable(period.period_end as string)

  const [inputs, closed, preClosing, chartAccounts, registeredForm] = await Promise.all([
    loadInk3Inputs(supabase, companyId, fiscalPeriodId),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' }),
    generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'exclude-final' }),
    // The company's own coupling of income accounts to 6.1-6.5 (BAS note 1).
    fetchAllRows<{ account_number: string; sru_code: string | null }>(({ from, to }) =>
      supabase
        .from('chart_of_accounts')
        .select('account_number, sru_code')
        .eq('company_id', companyId)
        .order('account_number', { ascending: true })
        .range(from, to),
    ),
    // The register names a form whose return is not INK3 (an aktiebolag set up as an ideell förening).
    readRegisteredFormNotice(supabase, companyId, settings?.org_number, entityType),
  ])

  const input: Ink3EngineInput = {
    table,
    inputs,
    closedRows: closed.rows,
    preClosingRows: preClosing.rows,
    closingAccount: resultClosingAccounts(entityType).closing,
    // The fonder as the closed books' trial balance opens and closes them,
    // the year's IB in it however the year got one.
    fonder: existingFonderFromTrialBalance(closed.rows, period.period_end as string),
    periodStart: period.period_start as string,
    periodEnd: period.period_end as string,
    isClosed: Boolean(period.is_closed),
    hasLinkedClosingEntry: Boolean(period.closing_entry_id),
    equityVerifikat: null,
    accountSruCodes: new Map(chartAccounts.map((a) => [a.account_number, a.sru_code])),
  }
  let result = computeInk3Underlag(input)
  if (result.needsEquityVerifikat) {
    result = computeInk3Underlag({ ...input, equityVerifikat: await loadEquityVerifikat(supabase, companyId, period) })
  }

  return {
    fiscalYear: {
      id: period.id as string,
      name: period.name as string,
      start: period.period_start as string,
      end: period.period_end as string,
      isClosed: Boolean(period.is_closed),
    },
    beskattningsperiod: ink3Beskattningsperiod(period.period_end as string),
    fieldTable: {
      beskattningsperiod: table.beskattningsperiod,
      files: table.source.files.map((f) => f.file),
    },
    companyInfo: {
      companyName: settings?.company_name || 'Okänt företag',
      orgNumber: settings?.org_number || null,
    },
    allmannyttig: inputs.allmannyttig,
    sufApplicable: result.sufApplicable,
    blanketter: result.blanketter,
    fields: result.fields,
    filing: result.filing,
    firstPage: result.firstPage,
    accounts: result.accounts,
    totals: result.totals,
    complete: result.complete,
    // The register's form stops the send only where both forms' profiles settle
    // it; otherwise its text leads the warnings that follow the reasons.
    warnings: !registeredForm
      ? result.warnings
      : registeredForm.stops
        ? [registeredForm.text, ...result.warnings]
        : [...result.blockers, registeredForm.text, ...result.warnings.filter((warning) => !result.blockers.includes(warning))],
    blockers: registeredForm?.stops ? [registeredForm.text, ...result.blockers] : result.blockers,
    resultNotInEquity: result.resultNotInEquity,
  }
}

