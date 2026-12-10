/**
 * Uppskjuten skatt for one K3 fiscal year (BFNAR 2012:1 kap. 29): the
 * user's inputs, the proposal the year-end wizard shows, the posting, and the
 * posted items per kind. The K3 årsredovisning holds the balance sheet
 * against the closing the step computes for the year now
 * (computeDeferredTaxItems; arsredovisning/k3-deferred-tax.ts). The
 * arithmetic is in deferred-tax.ts.
 *
 * The temporary differences:
 *   - a tax loss carried forward (the year's closing underskott from the
 *     bolagsskatt computation), only when the user has judged it
 *     recoverable and said why (29.29: convincing factors after losses);
 *   - temporary differences entered by hand (an item whose book and tax
 *     values differ that the register does not compute).
 *   - buildings and markanläggningar with a tax plan: their carrying amount
 *     against their tax value on that plan (IL 19-20 kap.,
 *     building-tax.ts).
 *
 * K3 years only: a K2 company books no deferred tax (K2 has no kap. 29), so
 * a K2 year gets no proposal and the posting refuses one.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { frameworkForYear } from '@/lib/bokslut/framework-for-year'
import { yearEndDispositionBusinessEvent } from '@/lib/bokslut/dispositions-business-event'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { codedRefusal } from '@/lib/errors/refusal'
import { roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { ProposedDisposition } from '../types'
import { BOLAGSSKATT_RATE } from './bolagsskatt-calculator'
import {
  closingDeferredTax,
  DEFERRED_TAX_ASSET_ACCOUNT,
  DEFERRED_TAX_LIABILITY_ACCOUNT,
  deferredTaxItem,
  deferredTaxPosting,
  lossCarryforwardDifference,
  type DeferredTaxBalances,
  type DeferredTaxItem,
  type DeferredTaxKind,
  type TemporaryDifferenceInput,
} from './deferred-tax'
import { deferredTaxPostingYears } from './deferred-tax-postings'
import { listAssets } from '@/lib/bokslut/assets/asset-service'
import {
  loadBuildingTemporaryDifferences,
  reachableRealPropertyWithLaterTaxPlan,
  realPropertyAwaitingTaxPlan,
} from '@/lib/bokslut/assets/building-tax-service'
import type { MissingClosingRate } from '@/lib/bookkeeping/currency-revaluation'
import type { Asset, FiscalPeriod, JournalEntry } from '@/types'

export const ManualDifferenceSchema = z.object({
  label: z.string().trim().min(1).max(200),
  nature: z.enum(['asset', 'liability']),
  carrying_amount: z.number().min(-1_000_000_000_000).max(1_000_000_000_000),
  tax_value: z.number().min(-1_000_000_000_000).max(1_000_000_000_000),
})

export type ManualDifference = z.infer<typeof ManualDifferenceSchema>

/** The inputs' fields, for a schema that adds its own (an operation's fiscal_period_id). */
export const DeferredTaxAssessmentFields = z.object({
  loss_recognised: z.boolean(),
  loss_reason: z.string().trim().max(2000).nullable().optional(),
  manual_items: z.array(ManualDifferenceSchema).max(100),
})

/** A recognised loss carried forward needs the 29.29 judgement written down. */
export function requireLossReason(
  value: { loss_recognised: boolean; loss_reason?: string | null },
  ctx: z.RefinementCtx,
): void {
  if (value.loss_recognised && !value.loss_reason?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['loss_reason'],
      message: 'Beskriv vad som övertygande talar för att underskottet kan utnyttjas (K3 29.29).',
    })
  }
}

export const DeferredTaxAssessmentSchema = DeferredTaxAssessmentFields.superRefine(requireLossReason)

export type DeferredTaxAssessmentInput = z.infer<typeof DeferredTaxAssessmentSchema>

export interface DeferredTaxAssessment {
  loss_recognised: boolean
  loss_reason: string | null
  manual_items: ManualDifference[]
}

const EMPTY_ASSESSMENT: DeferredTaxAssessment = { loss_recognised: false, loss_reason: null, manual_items: [] }

export class DeferredTaxNotApplicableError extends Error {
  readonly code = 'DEFERRED_TAX_NOT_APPLICABLE'
  constructor() {
    super('DEFERRED_TAX_NOT_APPLICABLE')
    this.name = 'DeferredTaxNotApplicableError'
  }
}

/**
 * The deferred tax refused while a closing rate the close needs is missing
 * (requireClosingRatesForDeferredTax), before anything is posted. The
 * Swedish names each currency and the balansdag; messageEn is the English.
 */
export class DeferredTaxClosingRateMissingError extends Error {
  readonly code = 'DEFERRED_TAX_CLOSING_RATE_MISSING'
  readonly messageEn: string
  constructor(readonly missingRates: readonly MissingClosingRate[]) {
    super(closingRateMissingSv(missingRates))
    this.messageEn = closingRateMissingEn(missingRates)
    this.name = 'DeferredTaxClosingRateMissingError'
  }
}

/**
 * Said in the dispositions proposal while a closing rate is missing
 * (closingRatesMissingForDeferredTax): the deferred tax shown leaves out the
 * revaluation of that currency, and the step posts it once the rate is
 * published (DeferredTaxClosingRateMissingError).
 */
export function deferredTaxClosingRateWarning(missing: readonly MissingClosingRate[]): string {
  const currencies = missing.map((rate) => rate.currency).join(', ')
  const one = missing.length === 1
  return `Ingen valutakurs från Riksbanken finns för ${missingRatesSv(missing)}, så den uppskjutna skatten i förslaget räknas utan omräkningen av poster i ${currencies} (K3 30.3). Den kan bokföras först när ${one ? 'kursen är publicerad' : 'kurserna är publicerade'}.`
}

/** Each missing closing rate as "EUR per 2025-12-31". */
function missingRatesSv(missing: readonly MissingClosingRate[]): string {
  return missing.map((rate) => `${rate.currency} per ${rate.date}`).join(', ')
}

function closingRateMissingSv(missing: readonly MissingClosingRate[]): string {
  const rates = missingRatesSv(missing)
  const one = missing.length === 1
  return `Ingen valutakurs från Riksbanken finns för ${rates}. Bokslutet räknar om poster i utländsk valuta till ${one ? 'den kursen' : 'de kurserna'} (K3 30.3) och kan inte göras utan ${one ? 'den' : 'dem'}, och den uppskjutna skatten räknas med det underskott som bokslutet lämnar. Ingenting har bokförts: försök igen när ${one ? 'kursen är publicerad' : 'kurserna är publicerade'}.`
}

function closingRateMissingEn(missing: readonly MissingClosingRate[]): string {
  const rates = missing.map((rate) => `${rate.currency} on ${rate.date}`).join(', ')
  const one = missing.length === 1
  return `No Riksbanken exchange rate is available for ${rates}. The year-end close revalues items in foreign currency at ${one ? 'that rate' : 'those rates'} (K3 30.3) and cannot run without ${one ? 'it' : 'them'}, and the deferred tax is computed with the tax loss the close leaves. Nothing was posted: try again once Riksbanken has published ${one ? 'it' : 'them'}.`
}

/** The year's inputs, and whether the user has saved any for the year. */
export async function readDeferredTaxAssessment(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{ assessment: DeferredTaxAssessment; saved: boolean }> {
  const { data, error } = await supabase
    .from('deferred_tax_assessments')
    .select('loss_recognised, loss_reason, manual_items')
    .eq('company_id', companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .maybeSingle()
  if (error) throw new Error(`Kunde inte läsa underlaget för uppskjuten skatt: ${error.message}`)
  if (!data) return { assessment: EMPTY_ASSESSMENT, saved: false }
  const row = data as { loss_recognised: boolean; loss_reason: string | null; manual_items: unknown }
  const parsed = z.array(ManualDifferenceSchema).safeParse(row.manual_items)
  return {
    assessment: {
      loss_recognised: row.loss_recognised,
      loss_reason: row.loss_reason,
      manual_items: parsed.success ? parsed.data : [],
    },
    saved: true,
  }
}

export async function loadDeferredTaxAssessment(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<DeferredTaxAssessment> {
  return (await readDeferredTaxAssessment(supabase, companyId, fiscalPeriodId)).assessment
}

export async function saveDeferredTaxAssessment(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  fiscalPeriodId: string,
  input: DeferredTaxAssessmentInput,
  /** dryRun: the same checks; answers the inputs as they would be saved. */
  options: { dryRun?: boolean } = {},
): Promise<DeferredTaxAssessment> {
  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('id, is_closed, locked_at, closing_entry_id')
    .eq('company_id', companyId)
    .eq('id', fiscalPeriodId)
    .maybeSingle()
  if (periodError) throw new Error(`Kunde inte läsa räkenskapsåret: ${periodError.message}`)
  if (!period) throw codedRefusal('PERIOD_NOT_FOUND', 'Fiscal period not found')
  const open = period as { is_closed: boolean; locked_at: string | null; closing_entry_id: string | null }
  if (open.is_closed || open.locked_at || open.closing_entry_id) {
    throw codedRefusal('PERIOD_LOCKED', 'The fiscal period is locked or closed')
  }
  if ((await frameworkForYear(supabase, companyId, fiscalPeriodId)) !== 'k3') {
    throw new DeferredTaxNotApplicableError()
  }
  if (options.dryRun) {
    return {
      loss_recognised: input.loss_recognised,
      loss_reason: input.loss_reason?.trim() || null,
      manual_items: input.manual_items,
    }
  }
  const { error } = await supabase.from('deferred_tax_assessments').upsert(
    {
      company_id: companyId,
      fiscal_period_id: fiscalPeriodId,
      loss_recognised: input.loss_recognised,
      loss_reason: input.loss_reason?.trim() || null,
      manual_items: input.manual_items,
      updated_by: userId,
    },
    { onConflict: 'company_id,fiscal_period_id' },
  )
  if (error) throw new Error(`Kunde inte spara underlaget för uppskjuten skatt: ${error.message}`)
  return loadDeferredTaxAssessment(supabase, companyId, fiscalPeriodId)
}

/** The ledger's deferred tax at the balansdag, before this year's posting. */
export async function deferredTaxBalances(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<DeferredTaxBalances & { openingLiability: number; openingAsset: number }> {
  const trialBalance = await generateTrialBalance(supabase, companyId, fiscalPeriodId, { closingEntry: 'include' })
  const row = (account: string) => trialBalance.rows.find((candidate) => candidate.account_number === account)
  const liability = row(DEFERRED_TAX_LIABILITY_ACCOUNT)
  const asset = row(DEFERRED_TAX_ASSET_ACCOUNT)
  return {
    liability: roundOre((liability?.closing_credit ?? 0) - (liability?.closing_debit ?? 0)),
    asset: roundOre((asset?.closing_debit ?? 0) - (asset?.closing_credit ?? 0)),
    openingLiability: roundOre((liability?.opening_credit ?? 0) - (liability?.opening_debit ?? 0)),
    openingAsset: roundOre((asset?.opening_debit ?? 0) - (asset?.opening_credit ?? 0)),
  }
}

/** What the year's deferred tax is computed from, for the wizard. */
export interface DeferredTaxSnapshot {
  rate: number
  /** The year's closing underskott from the bolagsskatt computation, as the close leaves it (closingDeficitAfterClose). */
  closingDeficit: number
  assessment: DeferredTaxAssessment
  items: DeferredTaxItem[]
  /** Net deferred tax the ledger holds now and at the balansdag after the posting. */
  opening: number
  closing: number
  change: number
  /**
   * The ledger holds deferred tax (2240/1370) and nobody has saved the
   * year's inputs: nothing is proposed. The items are only what the app can
   * see (the buildings, the year's underskott), so a posting would take
   * every other difference behind that balance (an SIE import, a voucher
   * booked by hand, last year's loss) back through 8940 unasked.
   */
  needsInputs: boolean
  /**
   * The register's buildings, förbättringsutgifter på annans fastighet and
   * markanläggningar held on the balansdag with no tax plan stated, in a
   * year a plan stated now reaches, by name: left out of the items, since
   * their tax value is not known (realPropertyAwaitingTaxPlan). The K3
   * årsredovisning refuses the year while any is (eligibility.ts).
   */
  withoutTaxPlan: string[]
  /**
   * The same kinds of asset whose stated tax plan starts after the year, in
   * a year a plan stated now reaches (reachableRealPropertyWithLaterTaxPlan),
   * by name: the year is computed without the plan. A warning only, in the
   * year-end and in the K3 årsredovisning (laterTaxPlanWarning).
   */
  laterTaxPlan: string[]
}

/**
 * The year's closing underskott from the bolagsskatt computation: a negative
 * taxable result after the deficit brought forward (INK2S 4.14 a) rolls into
 * the next year (IL 40 kap.). The deferred tax reads it as the close leaves
 * it, through closingDeficitAfterClose.
 */
export function closingDeficitOf(bolagsskatt: ProposedDisposition | null | undefined): number {
  const taxable = Number((bolagsskatt?.computation as { taxableResult?: unknown } | undefined)?.taxableResult)
  return Number.isFinite(taxable) && taxable < 0 ? roundOre(-taxable) : 0
}

/**
 * The year-end's word, before anything is booked, on the assets the deferred
 * tax leaves out for want of a tax plan (DeferredTaxSnapshot.withoutTaxPlan):
 * the K3 årsredovisning refuses the year while any waits on one. A plan
 * stated once the year is closed, locked or behind the lock date reaches
 * only a later year, and the year is declared without it.
 */
export function deferredTaxWithoutTaxPlanWarning(names: readonly string[]): string {
  const them = names.length === 1 ? 'tillgången' : 'tillgångarna'
  return `Skattemässig avskrivningsplan saknas för ${names.join(', ')}, så ${them} ingår inte i den uppskjutna skatten: utan planen är det skattemässiga värdet okänt (K3 29.15 och 29.17), och med det den temporära skillnaden (29.14). Ange planen på tillgången under Anläggningstillgångar innan dispositionerna bokförs. En plan som anges efter att räkenskapsåret har stängts, låsts eller hamnat bakom låsdatumet gäller först från ett senare räkenskapsår.`
}

/** The temporary differences of the year (see the module comment). */
export function deferredTaxItems(
  assessment: DeferredTaxAssessment,
  closingDeficit: number,
  rate: number = BOLAGSSKATT_RATE,
  /** Differences the register computes: the buildings on their tax plan. */
  computed: readonly TemporaryDifferenceInput[] = [],
): DeferredTaxItem[] {
  const items: DeferredTaxItem[] = computed.map((difference) => deferredTaxItem(difference, rate))
  if (assessment.loss_recognised && closingDeficit > 0.005) {
    items.push(deferredTaxItem(lossCarryforwardDifference(closingDeficit, assessment.loss_reason), rate))
  }
  for (const manual of assessment.manual_items) {
    items.push(
      deferredTaxItem(
        {
          kind: 'manual',
          label: manual.label,
          nature: manual.nature,
          carryingAmount: manual.carrying_amount,
          taxValue: manual.tax_value,
        },
        rate,
      ),
    )
  }
  return items.filter((item) => Math.abs(item.deferred_tax) >= 0.005)
}

/**
 * The year's deferred tax items as the step computes them, before the
 * ledger: the register's real property on its tax plan, a recognised loss
 * and the differences entered by hand (deferredTaxItems), and their net
 * closing. buildDeferredTaxProposal measures the change against the ledger;
 * the K3 årsredovisning holds the balance sheet against the closing
 * (arsredovisning/k3-deferred-tax.ts). Without the year, the register adds
 * nothing.
 */
export async function computeDeferredTaxItems(
  supabase: SupabaseClient,
  companyId: string,
  period: Pick<FiscalPeriod, 'id' | 'period_start' | 'period_end'> | null,
  input: { assessment: DeferredTaxAssessment; closingDeficit: number; assets: readonly Asset[] },
): Promise<{ closingDeficit: number; items: DeferredTaxItem[]; closing: number }> {
  const buildings = period
    ? await loadBuildingTemporaryDifferences(supabase, companyId, period, { assets: input.assets })
    : []
  const closingDeficit = roundOre(Math.max(0, input.closingDeficit))
  const items = deferredTaxItems(
    input.assessment,
    closingDeficit,
    BOLAGSSKATT_RATE,
    buildings.map((building) => ({
      kind: 'building' as const,
      label: building.name,
      nature: 'asset' as const,
      carryingAmount: building.carryingAmount,
      taxValue: building.taxValue,
    })),
  )
  return { closingDeficit, items, closing: closingDeferredTax(items) }
}

/**
 * The deferred tax disposition for the year, or null in a K2 year. The
 * proposal carries the snapshot so the wizard can show the items; a zero
 * change still answers the snapshot (nothing to post).
 *
 * The closing deferred tax is what the year's inputs state; the change is
 * measured against what the ledger holds. Until the user has saved the
 * year's inputs, a ledger balance is not explained by anything here, so no
 * proposal is made (needsInputs) and nothing can be posted, from any door.
 */
export async function buildDeferredTaxProposal(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
  /** closingDeficit: the year's closing underskott as the close leaves it (closingDeficitAfterClose), read for a K3 year only. */
  options: { closingDeficit: () => Promise<number> },
): Promise<{ proposal: ProposedDisposition | null; snapshot: DeferredTaxSnapshot } | null> {
  if ((await frameworkForYear(supabase, companyId, fiscalPeriodId)) !== 'k3') return null
  const [{ assessment, saved }, balances, period, yearDeficit] = await Promise.all([
    readDeferredTaxAssessment(supabase, companyId, fiscalPeriodId),
    deferredTaxBalances(supabase, companyId, fiscalPeriodId),
    supabase
      .from('fiscal_periods')
      .select('id, period_start, period_end')
      .eq('id', fiscalPeriodId)
      .eq('company_id', companyId)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) throw new Error(`Kunde inte läsa räkenskapsåret: ${error.message}`)
        return data as { id: string; period_start: string; period_end: string } | null
      }),
    options.closingDeficit(),
  ])
  const assets = period ? await listAssets(supabase, companyId) : []
  const [{ closingDeficit, items, closing }, awaitingPlan, laterPlan] = await Promise.all([
    computeDeferredTaxItems(supabase, companyId, period, { assessment, closingDeficit: yearDeficit, assets }),
    period ? realPropertyAwaitingTaxPlan(supabase, companyId, period, assets) : Promise.resolve([]),
    period ? reachableRealPropertyWithLaterTaxPlan(supabase, companyId, period, assets) : Promise.resolve([]),
  ])
  const posting = deferredTaxPosting(balances, closing)
  const ledgerHolds = Math.abs(balances.liability) >= 0.005 || Math.abs(balances.asset) >= 0.005
  const snapshot: DeferredTaxSnapshot = {
    rate: BOLAGSSKATT_RATE,
    closingDeficit,
    assessment,
    items,
    opening: posting.opening,
    closing: posting.closing,
    change: posting.change,
    needsInputs: !saved && ledgerHolds,
    withoutTaxPlan: awaitingPlan.map((asset) => asset.name),
    laterTaxPlan: laterPlan.map((asset) => asset.name),
  }
  if (snapshot.needsInputs || posting.lines.length === 0) return { proposal: null, snapshot }
  return {
    snapshot,
    proposal: {
      kind: 'uppskjuten_skatt_kap29',
      label: 'Uppskjuten skatt',
      description:
        posting.change >= 0
          ? `Uppskjuten skatt ökar med ${posting.change} kr (K3 kap. 29): kostnad på 8940 mot uppskjuten skatt i balansräkningen.`
          : `Uppskjuten skatt minskar med ${-posting.change} kr (K3 kap. 29): intäkt på 8940 mot uppskjuten skatt i balansräkningen.`,
      amount: Math.abs(posting.change),
      signedAmount: posting.change,
      lines: posting.lines,
      warnings: [],
      computation: {
        rate: snapshot.rate,
        opening: snapshot.opening,
        closing: snapshot.closing,
        change: snapshot.change,
        items: items as unknown as Record<string, unknown>[],
      },
    },
  }
}

/**
 * Post the year's deferred tax: a year_end voucher on 8940/2240/1370 and the
 * items it was computed from, in one transaction (commit_deferred_tax).
 * Null when there is nothing to post.
 */
export async function postDeferredTax(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  period: { id: string; period_end: string },
  options: { closingDeficit: () => Promise<number> },
): Promise<JournalEntry | null> {
  const built = await buildDeferredTaxProposal(supabase, companyId, period.id, options)
  if (!built) throw new DeferredTaxNotApplicableError()
  const { proposal, snapshot } = built
  if (!proposal) return null
  const draft = await postingPort.draftJournalEntry({
    supabase,
    companyId,
    userId,
    event: () =>
      yearEndDispositionBusinessEvent({
        disposition: 'uppskjuten_skatt_kap29',
        fiscalPeriodId: period.id,
        periodEnd: period.period_end,
        amount: proposal.amount,
        linkBasis: linkBasisColumns('user_created'),
      }),
    input: {
      fiscal_period_id: period.id,
      entry_date: period.period_end,
      description: `Bokslutsdisposition: ${proposal.label}`,
      source_type: 'year_end',
      lines: proposal.lines,
    },
  })
  const { entry } = await postingPort.commitSqlPosting({
    supabase,
    companyId,
    userId,
    fn: 'commit_deferred_tax',
    args: [draft, { closing: snapshot.closing, change: snapshot.change, items: snapshot.items }],
  })
  return entry
}

/** Opening, change and closing of one deferred tax account or kind. */
export interface DeferredTaxMovement {
  opening: number
  change: number
  closing: number
}

/** The deferred tax per kind the posted items hold at the start and at the end of a year. */
export type DeferredTaxByKind = Array<{ kind: DeferredTaxKind; opening: number; closing: number }>

/**
 * The year's movements in deferred tax: 2240 and 1370 from the ledger, and
 * per kind from the posted items (postedDeferredTaxByKind). The amounts and
 * changes a större företag discloses (ÅRL 5 kap. 36 §, K3 29.34-29.35).
 */
export async function deferredTaxMovements(
  supabase: SupabaseClient,
  companyId: string,
  fiscalPeriodId: string,
): Promise<{
  liability: DeferredTaxMovement
  asset: DeferredTaxMovement
  byKind: DeferredTaxByKind
}> {
  const balances = await deferredTaxBalances(supabase, companyId, fiscalPeriodId)
  const { data: period, error: periodError } = await supabase
    .from('fiscal_periods')
    .select('period_start')
    .eq('id', fiscalPeriodId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (periodError) throw new Error(`Kunde inte läsa räkenskapsåret: ${periodError.message}`)
  const periodStart = (period as { period_start: string } | null)?.period_start ?? ''
  const movement = (opening: number, closing: number): DeferredTaxMovement => ({
    opening,
    change: roundOre(closing - opening),
    closing,
  })
  return {
    liability: movement(balances.openingLiability, balances.liability),
    asset: movement(balances.openingAsset, balances.asset),
    byKind: await postedDeferredTaxByKind(supabase, companyId, { id: fiscalPeriodId, period_start: periodStart }),
  }
}

/**
 * The deferred tax per kind the posted deferred tax vouchers carry
 * (deferred_tax_items, written with the voucher by commit_deferred_tax): at
 * the start of the year the items of the latest earlier year with a
 * posting (deferredTaxPostingYears); at the end this year's when it has
 * one, else those same earlier ones (the deferred tax did not move). A
 * posting with no items closed the deferred tax at zero. A kind with nothing
 * at either end is left out. Positive is a liability, negative an asset.
 */
export async function postedDeferredTaxByKind(
  supabase: SupabaseClient,
  companyId: string,
  period: { id: string; period_start: string },
): Promise<DeferredTaxByKind> {
  type Row = {
    kind: DeferredTaxKind
    deferred_tax: number | string
    fiscal_period_id: string
    fiscal_period: { period_end: string } | { period_end: string }[] | null
    journal_entry: { status: string } | { status: string }[] | null
  }
  const [rows, postingYears] = await Promise.all([
    fetchAllRows<Row>(({ from, to }) =>
      supabase
        .from('deferred_tax_items')
        .select('kind, deferred_tax, fiscal_period_id, fiscal_period:fiscal_periods!deferred_tax_items_fiscal_period_id_fkey(period_end), journal_entry:journal_entries!deferred_tax_items_journal_entry_id_fkey(status)')
        .eq('company_id', companyId)
        .order('id', { ascending: true })
        .range(from, to),
    ),
    deferredTaxPostingYears(supabase, companyId),
  ])
  const one = <T,>(value: T | T[] | null): T | null => (Array.isArray(value) ? value[0] ?? null : value)
  const posted = rows.filter((row) => one(row.journal_entry)?.status === 'posted')
  // A posted item is a posting of its year too, whatever its voucher looks like.
  for (const row of posted) {
    const end = one(row.fiscal_period)?.period_end
    if (end && !postingYears.has(row.fiscal_period_id)) postingYears.set(row.fiscal_period_id, end)
  }
  const earlier = [...postingYears]
    .filter(([, end]) => end < period.period_start)
    .sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0))
  const openingYear = earlier.length > 0 ? earlier[earlier.length - 1][0] : null
  const closingYear = postingYears.has(period.id) ? period.id : openingYear
  const sumBy = (year: string | null, kind: DeferredTaxKind) =>
    roundOre(
      posted
        .filter((row) => year !== null && row.fiscal_period_id === year && row.kind === kind)
        .reduce((sum, row) => sum + (Number(row.deferred_tax) || 0), 0),
    )
  const kinds: DeferredTaxKind[] = ['loss_carryforward', 'building', 'manual']
  return kinds
    .map((kind) => ({ kind, opening: sumBy(openingYear, kind), closing: sumBy(closingYear, kind) }))
    .filter((row) => row.opening !== 0 || row.closing !== 0)
}
