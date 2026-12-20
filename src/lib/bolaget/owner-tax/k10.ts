/**
 * The K10 underlag per delägare and inkomstår, from what the company's
 * books and registers hold and what each owner entered (k10_owner_inputs):
 *
 *   - shares at the start of the year: the aktiebok replayed to 31 December
 *     the year before by the day each event happened, not the day it was
 *     entered (IL 57:11: the gränsbelopp goes to whoever owns the share at
 *     the start of the beskattningsår);
 *   - dividend received in the year: the dividend register's split per
 *     holder, booked or paid, with a betalningsdag in the year (the rule
 *     KU31 uses); a payout booked on 2898 in the year that no dividend in
 *     the register is linked to has no recipient, so the year names it and
 *     the PDF waits until it is linked. It waits for a dividend of the year
 *     still only decided too, and a payout straight from eget kapital that no
 *     dividend names is warned about: what KU31 does with them (ku31.ts);
 *   - löneunderlag: the payroll's cash pay the year before (payroll.ts), or
 *     what the owner entered by hand; when the year has no payroll runs
 *     but salary costs in the ledger (BAS 7000-7299), or the company holds
 *     andelar i koncernföretag (1310-1318, whose pay counts, IL 57:17), the
 *     owner is asked for it;
 *     for a share held only part of that year the pay paid from the day
 *     the aktiebok says it was acquired (IL 57:16 a, holding-periods.ts);
 *   - the cash pay of the 50 times cap: the payroll employees with the
 *     owner's name, or with their spouse's when both are delägare and the
 *     spouse was paid more: the highest single pay, not the sum (IL 57:16
 *     tredje stycket, as Skatteverket's example for makar reads it);
 *   - makar: the pair an owner names (k10_owner_inputs.spouse_party_id, on
 *     both rows) share one lönebaserat utrymme (IL 57:16 andra stycket);
 *   - omkostnadsbelopp: the aktiebok prices plus ovillkorade tillskott
 *     (cost-basis.ts), or the owner's own figure;
 *   - fåmansföretag: the answer confirmed for KU31, else what the aktiebok
 *     suggests. An aktiebok with no shares at the start of the year tells
 *     neither: the K10 says the aktiebok is missing. K10 applies to shares
 *     in a fåmansföretag only (IL 57:2): for a company that is not one, no
 *     owner is computed;
 *   - kvalificerade andelar (IL 57:4): the owner's answer; unanswered, an
 *     owner who (or whose spouse) had cash pay from the company the year
 *     before counts as qualified, and otherwise the PDF waits for the
 *     answer. No K10 for shares that are not qualified;
 *   - the takbelopp (90 IBB) is for the owner and the närstående in the
 *     same närståendekrets together, per company and year (IL 57:20 a):
 *     each underlag gives its owner the whole of it, so makar who both take
 *     dividend in tjänst and together pass it are warned, without a split
 *     being guessed;
 *   - a minskning av aktiekapitalet för återbetalning registered in the
 *     year is not counted yet: each owner's underlag says so, with
 *     Skatteverket's rule (../capital/repayment-reporting.ts).
 *
 * Only natural persons file K10; a company holder is left out. The
 * computation is k10-math.ts. Names and masked identities only.
 */
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { roundOre } from '@/lib/money'
import { loadContributions } from '../capital/contributions'
import { countedAsReceivedIn, dividendsUnpaidAtYearEnd, equityPayoutsAwaitingRecipients, equityPayoutsSv, loadDistributions, loadDividends, payoutsNotCountedAsReceived, unbookedDividendsSv, unbookedIn, unpaidDividendsSv, type LedgerPayout } from '../capital/dividends'
import { deriveFamansforetag } from '../capital/famans'
import { loadKu31Settings } from '../capital/ku31'
import { loadRegisteredRepayments, registeredRepaymentSv } from '../capital/repayment-reporting'
import { loadRegisterParties } from '../people'
import { loadShareRegisterData } from '../share-register'
import { COST_BASIS_GAP_TEXT_SV, costBasisFromRegister, type CostBasisResult } from './cost-basis'
import { holdingPeriodsInYear, transfersOutInYear } from './holding-periods'
import { k10Blankett, type K10Blankett } from './k10-blankett'
import { computeK10, payrollShareOf, type K10Figure, type K10HoldingPayroll, type K10Input, type K10Result, type K10Spouse } from './k10-math'
import { K10_FIRST_YEAR, k10Parameters, serviceCeiling, supportedK10Years, type K10Parameters } from './k10-parameters'
import { accountRangeBalance, accountRangeMovement } from './ledger'
import { ownerTaxFailure } from './loans'
import { boardFeesFromPayroll, evenlyPaidFrom, loadPayrollCashPay, ownPayFromPayroll, payrollPaidFrom, type PayrollYear } from './payroll'

export interface K10OwnerInputs {
  saved_dividend_space: number
  cost_basis_override: number | null
  payroll_base_override: number | null
  own_pay_override: number | null
  /**
   * The owner's kvalificerade andelar in other fåmansföretag, holdings summed
   * in percent (IL 57:11 a: one grundbelopp in all, split by the holdings);
   * null when they hold none.
   */
  other_holdings_pct: number | null
  /** Saved before other_holdings_pct existed: false said the grundbelopp is used in another company, without the holdings. */
  uses_basic_amount: boolean
  /** The other delägare the owner was married to at the start of the year (IL 57:16 andra stycket). */
  spouse_party_id: string | null
  /** Whether the owner's shares are kvalificerade andelar (IL 57:4); null while unanswered. */
  qualified: boolean | null
  note: string | null
  updated_at: string | null
}

export const EMPTY_K10_INPUTS: K10OwnerInputs = {
  saved_dividend_space: 0,
  cost_basis_override: null,
  payroll_base_override: null,
  own_pay_override: null,
  other_holdings_pct: null,
  uses_basic_amount: true,
  spouse_party_id: null,
  qualified: null,
  note: null,
  updated_at: null,
}

export interface K10OwnerView {
  party_id: string
  name: string
  /** Masked personnummer, never the full one. */
  identity: string | null
  shares_at_start: number
  dividend_received: number
  inputs: K10OwnerInputs
  inputs_saved: boolean
  /** The spouse the lönebaserat utrymme is computed with, when both held shares at the start of the year. */
  spouse: { party_id: string; name: string } | null
  /**
   * Kvalificerade andelar (IL 57:4): the owner's answer (owner), or counted
   * as qualified because the owner or their spouse had cash pay from the
   * company the year before (pay); null while unknown.
   */
  qualified: { value: boolean | null; source: 'owner' | 'pay' | null }
  cost_basis: Pick<CostBasisResult, 'register_amount' | 'contributions_amount' | 'amount' | 'complete' | 'gaps'> & { gaps_sv: string[] }
  own_pay_employees: Array<{ employee_id: string; name: string; amount: number }>
  /** Null when the shares are not kvalificerade: no K10 for them. */
  result: K10Result | null
  /** The result laid out as blankett K10, in hela kronor; null without a result or a published edition for the year. */
  blankett: K10Blankett | null
  warnings: Array<{ code: string; message_sv: string }>
}

export interface K10YearView {
  income_year: number
  supported: boolean
  supported_years: number[]
  /** Why there is no underlag for the year (unsupported), in Swedish. */
  unsupported_reason_sv: string | null
  parameters: K10Parameters | null
  start_date: string
  /** value null: no answer confirmed and an aktiebok with no shares at the start of the year. */
  famansforetag: { value: boolean | null; confirmed: boolean; top_four_votes_pct: number }
  /** Whether K10 applies to the company's shares this year: an aktiebok with shares, and a fåmansföretag. */
  applies: boolean
  /** Why it does not: the aktiebok has no shares at the start of the year, or the company is not a fåmansföretag. */
  not_applicable: 'aktiebok_missing' | 'not_famansforetag' | null
  /** The same, in Swedish. */
  not_applicable_reason_sv: string | null
  total_shares_at_start: number
  payroll: { year: number; total: number; runs: number; opening_balance_amount: number; employees: number }
  /**
   * Pay the payroll here may not hold: salary costs booked the year before
   * when it has no payroll runs (null: not read or could not be), and the
   * andelar i koncernföretag at its end.
   */
  payroll_ledger: { salary_cost: number | null; group_shares: number | null }
  owners: K10OwnerView[]
  /** Dividends with a betalningsdag in the year that are still only decided (unbookedIn): they count 0 kr, so the K10 underlag waits for them. */
  unbooked_dividends: number
  /** Payouts on 2898 in the year that no dividend in the register accounts for (payoutsNotCountedAsReceived): the K10 underlag waits for them. */
  unlinked_dividend_payouts: LedgerPayout[]
  /** Company holders at the start of the year: no K10 for them. */
  company_holders: Array<{ party_id: string; name: string; shares: number }>
}

function normaliseInputs(row: Record<string, unknown>): K10OwnerInputs {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return {
    saved_dividend_space: Number(row.saved_dividend_space ?? 0),
    cost_basis_override: num(row.cost_basis_override),
    payroll_base_override: num(row.payroll_base_override),
    own_pay_override: num(row.own_pay_override),
    other_holdings_pct: num(row.other_holdings_pct),
    uses_basic_amount: row.uses_basic_amount !== false,
    spouse_party_id: (row.spouse_party_id as string | null) ?? null,
    qualified: typeof row.qualified === 'boolean' ? row.qualified : null,
    note: (row.note as string | null) ?? null,
    updated_at: (row.updated_at as string | null) ?? null,
  }
}

export async function loadK10Inputs(ctx: OperationContext, year: number): Promise<Map<string, K10OwnerInputs>> {
  const { data, error } = await ctx.supabase
    .from('k10_owner_inputs')
    .select('party_id, saved_dividend_space, cost_basis_override, payroll_base_override, own_pay_override, other_holdings_pct, uses_basic_amount, spouse_party_id, qualified, note, updated_at')
    .eq('company_id', ctx.companyId)
    .eq('income_year', year)
  if (error) throw new Error(`k10_owner_inputs read failed: ${error.message}`)
  return new Map(((data ?? []) as Array<Record<string, unknown>>).map((r) => [r.party_id as string, normaliseInputs(r)]))
}

/**
 * The spouse of each owner who named one, or was named by one: the pair is
 * written on both rows, and a row written on one side only still pairs.
 */
export function spousePairs(inputs: ReadonlyMap<string, Pick<K10OwnerInputs, 'spouse_party_id'>>): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const [partyId, row] of inputs) {
    if (!row.spouse_party_id || row.spouse_party_id === partyId) continue
    if (!pairs.has(partyId)) pairs.set(partyId, row.spouse_party_id)
    if (!pairs.has(row.spouse_party_id)) pairs.set(row.spouse_party_id, partyId)
  }
  return pairs
}

function unsupportedReason(year: number): string {
  if (year < K10_FIRST_YEAR) {
    return `K10-underlaget beräknas med 3:12-reglerna från inkomstår ${K10_FIRST_YEAR} (SFS 2025:1361). För ${year} gäller de tidigare reglerna; använd Skatteverkets K10 för det året.`
  }
  return `Inkomstbasbelopp och statslåneränta för inkomstår ${year} är inte inlagda ännu. Underlaget finns för ${supportedK10Years().join(', ')}.`
}

function krText(n: number): string {
  return `${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 }).format(n).replace(/\u00a0/g, ' ')} kr`
}

/** The holdings elsewhere the grundbelopp is split by: an old 'used elsewhere' with no holdings given is unanswered. */
function otherHoldings(inputs: K10OwnerInputs): number | null | 'unanswered' {
  if (inputs.other_holdings_pct !== null) return inputs.other_holdings_pct
  return inputs.uses_basic_amount ? null : 'unanswered'
}

/** Salary accounts (BAS 70-72: löner, semester- och sjuklöner, arvoden) and andelar i koncernföretag. */
const SALARY_ACCOUNTS = { first: '7000', last: '7299' }
const GROUP_SHARE_ACCOUNTS = { first: '1310', last: '1318' }
/** Erhållna offentliga bidrag för personal (BAS 3988), where lönebidrag is booked. */
const PERSONNEL_GRANT_ACCOUNTS = { first: '3988', last: '3988' }

function figure(amount: number, source: K10Figure['source'], detail_sv: string): K10Figure {
  return { amount: roundOre(amount), source, detail_sv }
}

function payrollDetail(payroll: PayrollYear): string {
  if (payroll.runs === 0 && payroll.opening_balance_amount === 0) return `Inga lönekörningar med betalningsdag ${payroll.year} i Accounted`
  const parts = [`Kontant bruttolön i ${payroll.runs} lönekörningar ${payroll.year} i Accounted`]
  if (payroll.opening_balance_amount > 0) parts.push('med ingående saldon från tidigare lönesystem')
  const boardFees = roundOre(payroll.board_fees.reduce((n, e) => n + e.amount, 0))
  if (boardFees > 0) parts.push(`utan styrelsearvode till styrelseledamöter (${krText(boardFees)})`)
  return parts.join(', ')
}

export async function loadK10Year(ctx: OperationContext, year: number): Promise<K10YearView> {
  const params = k10Parameters(year)
  const startDate = `${year - 1}-12-31`
  const dividendsRead = loadDividends(ctx.supabase, ctx.companyId)
  const [register, dividends, inputs, payroll, contributions, ku31, unlinkedPayouts, equityPayouts, unpaidDividends, repayments] = await Promise.all([
    // Who owned the shares at the start of the year, by the day each event happened (IL 57:11).
    loadShareRegisterData(ctx, startDate, { days: 'event' }),
    dividendsRead,
    loadK10Inputs(ctx, year),
    loadPayrollCashPay(ctx.supabase, ctx.companyId, year - 1),
    loadContributions(ctx),
    loadKu31Settings(ctx, year),
    // The 2898 payouts no dividend accounts for, matched as KU31 matches them: a dividend
    // paid with a transfer to each holder is no unlinked money, one only decided is.
    dividendsRead.then((all) => payoutsNotCountedAsReceived(ctx.supabase, ctx.companyId, year, all)),
    equityPayoutsAwaitingRecipients(ctx.supabase, ctx.companyId, year),
    dividendsRead.then((all) => dividendsUnpaidAtYearEnd(ctx.supabase, ctx.companyId, year, all)),
    // A minskning för återbetalning registered in the year: not in the underlag yet (OWNER-08).
    loadRegisteredRepayments(ctx, year),
  ])

  const ofYear = dividends.filter((d) => countedAsReceivedIn(d, year))
  const distributions = await loadDistributions(ctx.supabase, ctx.companyId, ofYear.map((d) => d.id))
  const received = new Map<string, number>()
  for (const list of distributions.values()) for (const row of list) received.set(row.party_id, roundOre((received.get(row.party_id) ?? 0) + row.amount))

  const holders = register.summary.holders
  const totalShares = register.summary.total_shares
  const partyIds = [...new Set([...holders.map((h) => h.party_id), ...received.keys()])]
  const parties = await loadRegisterParties(ctx.companyId, partyIds)
  const derivation = deriveFamansforetag(holders.map((h) => ({ party_id: h.party_id, votes: h.votes })))
  const confirmed = ku31?.famansforetag !== null && ku31?.famansforetag !== undefined
  // An aktiebok with no shares tells nothing: never read as "not a fåmansföretag".
  const famansValue: boolean | null = confirmed ? Boolean(ku31!.famansforetag) : derivation.holders > 0 ? derivation.derived : null
  const notApplicable: K10YearView['not_applicable'] = holders.length === 0 ? 'aktiebok_missing' : famansValue === false ? 'not_famansforetag' : null
  // Pay outside the payroll here: salary costs in a year without payroll runs, and subsidiaries' pay (57:17).
  const noPayroll = payroll.runs === 0 && payroll.opening_balance_amount === 0
  // Pay covered by statliga bidrag för lönekostnader is no löneunderlag (57:18): lönebidrag is credited on 3988.
  const yearBefore = { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` }
  const [salaryCost, groupShares, personnelGrants] =
    notApplicable === null && params
      ? await Promise.all([
          noPayroll ? accountRangeMovement(ctx.supabase, ctx.companyId, SALARY_ACCOUNTS, yearBefore) : Promise.resolve(null),
          accountRangeBalance(ctx.supabase, ctx.companyId, GROUP_SHARE_ACCOUNTS, `${year - 1}-12-31`),
          noPayroll ? Promise.resolve(null) : accountRangeMovement(ctx.supabase, ctx.companyId, PERSONNEL_GRANT_ACCOUNTS, yearBefore),
        ])
      : [null, null, null]
  const grantsReceived = personnelGrants === null ? 0 : roundOre(-personnelGrants)

  const owners: K10OwnerView[] = []
  const companyHolders: K10YearView['company_holders'] = []
  type Person = { name: string; shares: number; inputs: K10OwnerInputs; periods: K10HoldingPayroll[]; renumbered: boolean }
  const persons = new Map<string, Person>()
  for (const partyId of partyIds) {
    const party = parties.get(partyId)
    const holding = holders.find((h) => h.party_id === partyId)
    if (party?.kind === 'company') {
      if (holding) companyHolders.push({ party_id: partyId, name: party.name, shares: holding.shares })
      continue
    }
    const ownerInputs = inputs.get(partyId) ?? EMPTY_K10_INPUTS
    // IL 57:16 a: a share held part of the year before counts only the pay paid from the day it was acquired.
    const held = holdingPeriodsInYear({ partyId, held: holding?.ranges ?? [], events: register.events, year: year - 1 })
    const periods = held.periods.map((g) => ({
      shares: g.shares,
      from: g.from,
      payroll: ownerInputs.payroll_base_override !== null ? evenlyPaidFrom(ownerInputs.payroll_base_override, year - 1, g.from) : payrollPaidFrom(payroll, g.from),
    }))
    persons.set(partyId, { name: party?.name ?? '', shares: holding?.shares ?? 0, inputs: ownerInputs, periods, renumbered: held.renumbered })
  }
  const payrollFigure = (owner: K10OwnerInputs): K10Figure =>
    owner.payroll_base_override !== null
      ? figure(owner.payroll_base_override, 'owner', 'Angivet för hand (lön utanför lönekörningarna här, i dotterföretag eller utan lönebidrag)')
      : figure(payroll.total, 'payroll', payrollDetail(payroll))
  const payrollShare = (person: Person): number =>
    payrollShareOf({ shares: person.shares, total_shares: totalShares, payroll_base: payrollFigure(person.inputs).amount, periods: person.periods })
  const pairs = spousePairs(new Map([...persons].map(([id, p]) => [id, p.inputs])))

  for (const [partyId, person] of persons) {
    const party = parties.get(partyId)
    const holding = holders.find((h) => h.party_id === partyId)
    const ownerInputs = person.inputs
    const name = person.name
    const spouseId = pairs.get(partyId) ?? null
    const spousePerson = spouseId ? persons.get(spouseId) ?? null : null
    const spouse: K10Spouse | null =
      spouseId && spousePerson && spousePerson.shares > 0 && person.shares > 0
        ? { name: spousePerson.name, shares_at_start: spousePerson.shares, payroll_share: payrollShare(spousePerson) }
        : null
    const cost = costBasisFromRegister({
      partyId,
      held: holding?.ranges ?? [],
      events: register.events,
      asOf: startDate,
      contributions: contributions.map((c) => ({ party_id: c.party_id, kind: c.kind, conditional: c.conditional, status: c.status, promised_on: c.promised_on, amount: c.amount })),
    })
    // The 50 times cap reads the cash pay "som delägaren eller någon närstående
    // har fått" (IL 57:16 tredje stycket): the highest single pay, never the
    // sum. Skatteverket, Beräkna ditt gränsbelopp, "Lönebaserat utrymme för
    // makar": "Eftersom de är närstående och Amy hade högst kontant ersättning
    // (500 000 kronor) använder de Amys ersättning som underlag i beräkningen."
    const ownMatch = ownPayFromPayroll(payroll, name)
    const spouseMatch = spouse ? ownPayFromPayroll(payroll, spouse.name) : null
    const own = spouseMatch && spouseMatch.amount > ownMatch.amount ? spouseMatch : ownMatch
    const paidPeople = [
      { name, amount: ownMatch.amount },
      { name: spouse?.name ?? '', amount: spouseMatch?.amount ?? 0 },
    ].filter((p) => p.amount > 0)
    const dividend = received.get(partyId) ?? 0
    const warnings: K10OwnerView['warnings'] = []
    if (!cost.complete && ownerInputs.cost_basis_override === null && (holding?.shares ?? 0) > 0) {
      warnings.push({ code: 'K10_COST_BASIS_INCOMPLETE', message_sv: `Omkostnadsbeloppet kan inte räknas fram helt ur aktieboken. ${cost.gaps.map((g) => COST_BASIS_GAP_TEXT_SV[g]).join(' ')} Ange ditt omkostnadsbelopp.` })
    }
    const boardFees = boardFeesFromPayroll(payroll, name)
    if (own.employees.length === 0 && ownerInputs.own_pay_override === null && boardFees > 0) {
      warnings.push({ code: 'K10_OWN_PAY_BOARD_FEE', message_sv: `${name || 'Ägaren'} fick ${krText(boardFees)} i styrelsearvode genom lönekörningarna ${year - 1}. Styrelsearvode är ingen kontant lön i löneunderlaget och räknas inte i spärren på 50 gånger din eller närståendes lön (57 kap. 16-17 §§ IL). Ange den högsta kontanta lönen hos dig eller en närstående om ni hade annan lön från bolaget, annars blir det lönebaserade utrymmet 0 kr.` })
    } else if (own.employees.length === 0 && ownerInputs.own_pay_override === null && payroll.total > 0) {
      warnings.push({ code: 'K10_OWN_PAY_UNMATCHED', message_sv: `Ingen anställd i lönekörningarna ${year - 1} har namnet ${name || 'på ägaren'}. Ange den högsta kontanta lönen hos dig eller en närstående, annars blir det lönebaserade utrymmet 0 kr.` })
    }
    if (ownerInputs.payroll_base_override === null && person.shares > 0 && (salaryCost ?? 0) > 0) {
      warnings.push({ code: 'K10_PAYROLL_OUTSIDE', message_sv: `Det finns inga lönekörningar ${year - 1} i Accounted, men bokföringen har lönekostnader på ${krText(salaryCost!)} (konto 7000-7299). Ange löneunderlaget för hand, annars blir det lönebaserade utrymmet 0 kr.` })
    }
    if (ownerInputs.payroll_base_override === null && person.shares > 0 && payroll.total > 0 && grantsReceived > 0) {
      warnings.push({ code: 'K10_PAYROLL_GRANTS', message_sv: `Bokföringen har offentliga bidrag för personal på ${krText(grantsReceived)} ${year - 1} (konto 3988). Lön som täcks av statliga bidrag för lönekostnader, till exempel lönebidrag, räknas inte i löneunderlaget (57 kap. 18 § IL). Ange löneunderlaget för hand utan den lönen.` })
    }
    if (ownerInputs.payroll_base_override === null && person.shares > 0 && (groupShares ?? 0) > 0) {
      warnings.push({ code: 'K10_PAYROLL_SUBSIDIARIES', message_sv: `Bolaget äger andelar i koncernföretag (konto 1310-1318): kontant lön i dotterföretagen ingår i löneunderlaget (57 kap. 17 § IL). Ange löneunderlaget för hand med dotterföretagens löner.` })
    }
    if (otherHoldings(ownerInputs) === 'unanswered' && person.shares > 0) {
      warnings.push({ code: 'K10_OTHER_HOLDINGS_MISSING', message_sv: 'Grundbeloppet är 0 kr tills du anger dina innehav i andra fåmansföretag: du får ett grundbelopp totalt, delat efter innehaven (57 kap. 11 a § IL).' })
    }
    const partYear = person.periods.some((g) => g.from > `${year - 1}-01-01`)
    if (person.renumbered) {
      warnings.push({ code: 'K10_HOLDING_RENUMBERED', message_sv: `Aktierna delades eller lades samman under ${year - 1}, så aktieboken visar inte när varje aktie förvärvades: lönen för hela året räknas. Lön räknas bara för tiden du ägde aktierna (57 kap. 16 a § IL).` })
    }
    if (partYear && ownerInputs.payroll_base_override !== null) {
      warnings.push({ code: 'K10_PAYROLL_SPREAD', message_sv: `Löneunderlaget du angett gäller hela ${year - 1}: för aktier du ägde en del av året räknas det jämnt fördelat per dag.` })
    }
    if (spouseId && !spouse) {
      warnings.push({ code: 'K10_SPOUSE_NOT_HOLDER', message_sv: `${spousePerson?.name || 'Maken eller makan'} ägde inga aktier i bolaget vid årets ingång, så det lönebaserade utrymmet räknas för dig ensam.` })
    }
    if (!holding && dividend > 0) {
      warnings.push({ code: 'K10_NO_SHARES_AT_START', message_sv: `Utdelning utan aktier vid årets ingång: gränsbeloppet för ${year} går till den som ägde aktierna vid årets ingång (57 kap. 11 § IL), så utdelningen har inget gränsbelopp hos dig.` })
    }
    // IL 57:4: the owner's answer, else qualified when they or their spouse had cash pay from the company.
    const ownPayAmount = ownerInputs.own_pay_override ?? own.amount
    const qualified: K10OwnerView['qualified'] =
      ownerInputs.qualified !== null
        ? { value: ownerInputs.qualified, source: 'owner' }
        : ownPayAmount > 0
          ? { value: true, source: 'pay' }
          : { value: null, source: null }
    if (equityPayouts.length > 0) warnings.push({ code: 'K10_EQUITY_PAYOUT', message_sv: equityPayoutsSv(year, equityPayouts, 'K10-underlaget') })
    if (unpaidDividends) warnings.push({ code: 'K10_UNPAID_DIVIDEND', message_sv: unpaidDividendsSv(year, unpaidDividends, 'K10-underlaget') })
    for (const r of repayments) warnings.push({ code: 'K10_REPAYMENT_NOT_INCLUDED', message_sv: registeredRepaymentSv(r) })
    if (qualified.value === null && person.shares > 0) {
      warnings.push({ code: 'K10_QUALIFIED_UNANSWERED', message_sv: `Svara om dina aktier är kvalificerade andelar (57 kap. 4 § IL): K10 gäller bara kvalificerade andelar, och underlaget kan skrivas ut när frågan är besvarad.` })
    }
    const k10Input: K10Input | null = params && notApplicable === null
      ? {
          params,
          shares_at_start: holding?.shares ?? 0,
          total_shares_at_start: totalShares,
          other_holdings_pct: otherHoldings(ownerInputs),
          payroll_base: payrollFigure(ownerInputs),
          payroll_by_holding: person.periods,
          spouse,
          own_pay:
            ownerInputs.own_pay_override !== null
              ? figure(ownerInputs.own_pay_override, 'owner', 'Ditt belopp')
              : figure(
                  own.amount,
                  'payroll',
                  paidPeople.length > 1
                    ? `Den högsta av makarnas löner ${year - 1}: ${[...paidPeople].sort((a, b) => b.amount - a.amount).map((p) => `${p.name} ${krText(p.amount)}`).join(', ')}`
                    : own.employees.length > 0
                      ? `Lön till ${own.employees.map((e) => e.name).join(', ')} ${year - 1}`
                      : `Ingen lön med ditt namn ${year - 1}`,
                ),
          cost_basis:
            ownerInputs.cost_basis_override !== null
              ? figure(ownerInputs.cost_basis_override, 'owner', 'Ditt belopp')
              : figure(
                  cost.amount,
                  'register',
                  `Aktieboken ${roundOre(cost.register_amount)} kr${cost.contributions_amount > 0 ? ` och ovillkorade aktieägartillskott ${cost.contributions_amount} kr` : ''}${cost.complete ? '' : ' (ofullständigt)'}`,
                ),
          saved_dividend_space: figure(ownerInputs.saved_dividend_space, 'owner', `Från din K10 för ${year - 1}`),
          dividend: figure(dividend, 'ledger', dividend > 0 ? `Bokförd utdelning med betalningsdag ${year}` : `Ingen utdelning med betalningsdag ${year}`),
        }
      : null
    if (!k10Input) continue
    const computed = computeK10(k10Input)
    const result = qualified.value === false ? null : computed
    const blankett = result
      ? k10Blankett({
          input: k10Input,
          result,
          payroll_part_year: partYear || Boolean(spouse && spousePerson?.periods.some((g) => g.from > `${year - 1}-01-01`)),
          transfers_out: transfersOutInYear({ partyId, events: register.events, year }),
          has_subsidiaries: (groupShares ?? 0) > 0,
        })
      : null
    owners.push({
      party_id: partyId,
      name,
      identity: party?.personnummer_masked ?? party?.birth_date ?? null,
      shares_at_start: holding?.shares ?? 0,
      dividend_received: dividend,
      inputs: ownerInputs,
      inputs_saved: inputs.has(partyId),
      spouse: spouse && spouseId ? { party_id: spouseId, name: spouse.name } : null,
      qualified,
      cost_basis: { register_amount: cost.register_amount, contributions_amount: cost.contributions_amount, amount: cost.amount, complete: cost.complete, gaps: cost.gaps, gaps_sv: cost.gaps.map((g) => COST_BASIS_GAP_TEXT_SV[g]) },
      own_pay_employees: own.employees,
      result,
      blankett,
      // Shares that are not qualified get no K10: nothing to check in its figures.
      warnings: result ? warnings : [],
    })
  }
  // The takbelopp is shared in the närståendekrets, per company and year (IL 57:20 a). Skatteverket,
  // Utdelning från ditt fåmansföretag: "Den innebär att du och dina närstående inte ska betala skatt
  // för mer än 90 inkomstbasbelopp som inkomst av tjänst. Det kallas takbelopp för utdelning och
  // regeln gäller per år och företag." How makar split it is theirs to settle: only the fact is told.
  if (params) {
    const ceiling = serviceCeiling(params)
    for (const owner of owners) {
      const spouse = owner.spouse ? owners.find((o) => o.party_id === owner.spouse!.party_id) : undefined
      if (!owner.result || !spouse?.result) continue
      const together = roundOre(owner.result.dividend_service + spouse.result.dividend_service)
      if (owner.result.dividend_service > 0 && spouse.result.dividend_service > 0 && together > ceiling) {
        owner.warnings.push({
          code: 'K10_SERVICE_CEILING_SHARED',
          message_sv: `Du och ${spouse.name || 'din make eller maka'} tar båda upp utdelning från bolaget i tjänst, sammanlagt ${krText(together)} i underlagen. Takbeloppet, 90 inkomstbasbelopp (${krText(ceiling)} för ${year}), gäller för er tillsammans per år och företag (57 kap. 20 a § IL), men varje underlag här räknar med hela takbeloppet. Ni får sammanlagt ta upp högst ${krText(ceiling)} i tjänst (p. 2.3); resten av utdelningen tas upp som inkomst av kapital (p. 2.9).`,
        })
      }
    }
  }
  owners.sort((a, b) => b.shares_at_start - a.shares_at_start || a.name.localeCompare(b.name, 'sv'))

  return {
    income_year: year,
    supported: params !== null,
    supported_years: supportedK10Years(),
    unsupported_reason_sv: params ? null : unsupportedReason(year),
    parameters: params,
    start_date: startDate,
    famansforetag: { value: famansValue, confirmed, top_four_votes_pct: derivation.top_four_votes_pct },
    applies: notApplicable === null,
    not_applicable: notApplicable,
    not_applicable_reason_sv: k10NotApplicableReason({ income_year: year, not_applicable: notApplicable, famansforetag: { confirmed } }),
    total_shares_at_start: totalShares,
    payroll: { year: payroll.year, total: payroll.total, runs: payroll.runs, opening_balance_amount: payroll.opening_balance_amount, employees: payroll.employees.length },
    payroll_ledger: { salary_cost: salaryCost, group_shares: groupShares },
    owners,
    unbooked_dividends: dividends.filter((d) => unbookedIn(d, year)).length,
    unlinked_dividend_payouts: unlinkedPayouts,
    company_holders: companyHolders,
  }
}

/** Why K10 does not apply to the company's shares this year, in Swedish; null when it does. */
export function k10NotApplicableReason(view: Pick<K10YearView, 'income_year' | 'not_applicable'> & { famansforetag: { confirmed: boolean } }): string | null {
  if (view.not_applicable === 'aktiebok_missing') {
    return `Aktieboken saknas: den visar inga aktier vid ingången av ${view.income_year}. K10-underlaget räknas från vem som ägde aktierna då, så lägg in aktieboken under Bolaget, Aktiebok.`
  }
  if (view.not_applicable === 'not_famansforetag') {
    return view.famansforetag.confirmed
      ? `Bolaget är inte ett fåmansföretag ${view.income_year} (bekräftat under Kapital). K10 lämnas bara för kvalificerade andelar i fåmansföretag.`
      : `Enligt aktieboken är bolaget inte ett fåmansföretag ${view.income_year}: de fyra största ägarna har inte mer än hälften av rösterna. Närstående räknas som en ägare, så bekräfta svaret under Kapital, KU31. K10 lämnas bara för kvalificerade andelar i fåmansföretag.`
  }
  return null
}

/** Why one owner's K10 PDF waits, in Swedish; null when it can be printed. */
export function k10OwnerPdfBlockedReason(owner: Pick<K10OwnerView, 'qualified'>): string | null {
  if (owner.qualified.value === false) return 'Aktierna är inte kvalificerade andelar enligt ditt svar, så någon K10 lämnas inte för dem.'
  if (owner.qualified.value === null) return 'Svara om aktierna är kvalificerade andelar (57 kap. 4 § IL) innan K10-underlaget skrivs ut.'
  return null
}

/** Why the year's K10 PDF and SRU file wait, in Swedish, with the code they are refused with; null when they do not. */
export function k10PdfBlockedReason(
  view: Pick<K10YearView, 'income_year' | 'unbooked_dividends' | 'unlinked_dividend_payouts'>,
): { code: 'K10_DIVIDEND_UNBOOKED' | 'K10_DIVIDENDS_UNLINKED'; messageSv: string } | null {
  const payouts = view.unlinked_dividend_payouts
  if (payouts.length === 0) {
    if (view.unbooked_dividends === 0) return null
    const { which, fix } = unbookedDividendsSv(view.income_year, view.unbooked_dividends)
    return { code: 'K10_DIVIDEND_UNBOOKED', messageSv: `K10-underlaget kan inte skrivas ut än: ${which} och räknas som 0 kr. ${fix}` }
  }
  const list = payouts.map((p) => `${p.voucher} ${p.entry_date} (${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 }).format(p.amount).replace(/\u00a0/g, ' ')} kr)`).join(', ')
  return {
    code: 'K10_DIVIDENDS_UNLINKED',
    messageSv: `K10-underlaget kan inte skrivas ut än: utbetalningar på 2898 under ${view.income_year} är inte kopplade till någon utdelning (${list}). Finns utdelningen redan under Kapital, bokför beslutet om det inte är bokfört och koppla verifikatet under Markera utbetald. Är den redan markerad som utbetald, kontrollera dess belopp, betalningsdag och verifikat. Finns den inte där, ange vem som fick den under Kapital, Mer, Utdelning som redan är bokförd.`,
  }
}

// ── The owner's inputs ───────────────────────────────────────────────

export interface K10InputsInput {
  party_id: string
  income_year: number
  saved_dividend_space?: number | null
  cost_basis_override?: number | null
  payroll_base_override?: number | null
  own_pay_override?: number | null
  /** Holdings of kvalificerade andelar in other fåmansföretag, summed in percent; null: none. */
  other_holdings_pct?: number | null
  /** The other delägare the owner was married to at the start of the year; null clears it. */
  spouse_party_id?: string | null
  /** Whether the owner's shares are kvalificerade andelar (IL 57:4); null clears the answer. */
  qualified?: boolean | null
  note?: string | null
}

export interface K10InputsSaved {
  party_id: string
  income_year: number
  inputs: K10OwnerInputs
  result: K10Result | null
}

/**
 * Save what an owner enters for a year (an upsert: omitted fields keep
 * their value, null clears an override). The answer carries the K10
 * underlag recomputed with the new figures.
 */
export async function saveK10Inputs(ctx: OperationContext, input: K10InputsInput, { dryRun }: { dryRun: boolean }): Promise<OperationOutcome<K10InputsSaved>> {
  try {
    if (!k10Parameters(input.income_year)) return { ok: false, code: 'K10_YEAR_UNSUPPORTED', messageSv: unsupportedReason(input.income_year) }
    const view = await loadK10Year(ctx, input.income_year)
    const notApplicable = k10NotApplicableReason(view)
    if (notApplicable) return { ok: false, code: 'K10_NOT_APPLICABLE', messageSv: notApplicable }
    const owner = view.owners.find((o) => o.party_id === input.party_id)
    if (!owner) return { ok: false, code: 'K10_OWNER_NOT_FOUND' }
    const current = owner.inputs
    const pick = <K extends keyof K10OwnerInputs>(key: K, value: K10OwnerInputs[K] | undefined): K10OwnerInputs[K] => (value === undefined ? current[key] : value)
    const next: K10OwnerInputs = {
      saved_dividend_space: roundOre(input.saved_dividend_space ?? current.saved_dividend_space),
      cost_basis_override: pick('cost_basis_override', input.cost_basis_override === undefined ? undefined : input.cost_basis_override === null ? null : roundOre(input.cost_basis_override)),
      payroll_base_override: pick('payroll_base_override', input.payroll_base_override === undefined ? undefined : input.payroll_base_override === null ? null : roundOre(input.payroll_base_override)),
      own_pay_override: pick('own_pay_override', input.own_pay_override === undefined ? undefined : input.own_pay_override === null ? null : roundOre(input.own_pay_override)),
      other_holdings_pct: input.other_holdings_pct === undefined ? current.other_holdings_pct : input.other_holdings_pct === null ? null : roundOre(input.other_holdings_pct),
      // An answer on the holdings replaces the yes or no saved before it.
      uses_basic_amount: input.other_holdings_pct === undefined ? current.uses_basic_amount : true,
      spouse_party_id: input.spouse_party_id === undefined ? owner.spouse?.party_id ?? current.spouse_party_id : input.spouse_party_id,
      qualified: input.qualified === undefined ? current.qualified : input.qualified,
      note: input.note === undefined ? current.note : input.note?.trim() || null,
      updated_at: current.updated_at,
    }
    const previousSpouse = owner.spouse?.party_id ?? current.spouse_party_id
    if (input.spouse_party_id) {
      // Makar are two delägare of this company who held shares at the start of the year, each married to the other only.
      const spouse = view.owners.find((o) => o.party_id === input.spouse_party_id)
      const theirs = spouse ? spouse.spouse?.party_id ?? spouse.inputs.spouse_party_id : null
      if (input.spouse_party_id === input.party_id || !spouse || spouse.shares_at_start <= 0 || owner.shares_at_start <= 0 || (theirs !== null && theirs !== input.party_id)) {
        return { ok: false, code: 'K10_SPOUSE_INVALID' }
      }
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          party: { party_id: input.party_id, name: owner.name },
          income_year: input.income_year,
          before: { ...current, updated_at: undefined },
          after: { ...next, updated_at: undefined },
        },
      }
    }
    const { error } = await ctx.supabase.from('k10_owner_inputs').upsert(
      {
        company_id: ctx.companyId,
        party_id: input.party_id,
        income_year: input.income_year,
        saved_dividend_space: next.saved_dividend_space,
        cost_basis_override: next.cost_basis_override,
        payroll_base_override: next.payroll_base_override,
        own_pay_override: next.own_pay_override,
        other_holdings_pct: next.other_holdings_pct,
        uses_basic_amount: next.uses_basic_amount,
        spouse_party_id: next.spouse_party_id,
        qualified: next.qualified,
        note: next.note,
        updated_by: ctx.userId,
      },
      { onConflict: 'company_id,party_id,income_year' },
    )
    if (error) throw new Error(`k10_owner_inputs upsert failed: ${error.message}`)
    if (previousSpouse && previousSpouse !== next.spouse_party_id) {
      const { error: clearError } = await ctx.supabase
        .from('k10_owner_inputs')
        .update({ spouse_party_id: null, updated_by: ctx.userId })
        .eq('company_id', ctx.companyId)
        .eq('income_year', input.income_year)
        .eq('party_id', previousSpouse)
        .eq('spouse_party_id', input.party_id)
      if (clearError) throw new Error(`k10_owner_inputs update failed: ${clearError.message}`)
    }
    if (next.spouse_party_id) {
      // The pair stands on both rows: the spouse's other figures are left as they are.
      const { error: pairError } = await ctx.supabase
        .from('k10_owner_inputs')
        .upsert(
          { company_id: ctx.companyId, party_id: next.spouse_party_id, income_year: input.income_year, spouse_party_id: input.party_id, updated_by: ctx.userId },
          { onConflict: 'company_id,party_id,income_year' },
        )
      if (pairError) throw new Error(`k10_owner_inputs upsert failed: ${pairError.message}`)
    }
    const after = await loadK10Year(ctx, input.income_year)
    const saved = after.owners.find((o) => o.party_id === input.party_id)
    return { ok: true, data: { party_id: input.party_id, income_year: input.income_year, inputs: saved?.inputs ?? next, result: saved?.result ?? null } }
  } catch (error) {
    return ownerTaxFailure(error)
  }
}
