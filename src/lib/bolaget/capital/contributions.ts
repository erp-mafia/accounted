/**
 * Aktieägartillskott (K2 15.5-15.6, BFNAR 2016:10 as amended by 2025:2).
 *
 * A tillskott, villkorat or ovillkorat, is booked to balanserat resultat
 * when the utfästelse is received (K2 15.5): here on 2093 Erhållna
 * aktieägartillskott, the BAS account in that group (the booking template
 * shareholder_contribution, D 1930 / K 2093, holds for both kinds). Paid at
 * once, the debit is the bank account; promised and not yet paid, it is
 * 1685 Kortfristiga fordringar hos delägare.
 *
 * A villkorat tillskott may be repaid out of distributable equity when the
 * stämma decides it (K2 15.6). The repayment is a value transfer (ABL 17:1,
 * RÅ 2009 ref. 47): it needs a stämma decision and full coverage in fritt
 * eget kapital on the latest adopted balance sheet as it stood on the
 * decision day, less the transfers decided since (ABL 17:3, 17:4). Without
 * either the repayment (D 2093 / K bank) is refused, as a dividend above the
 * fritt eget kapital is; a booked repayment counts as a later transfer in
 * every check after it (free-equity.ts).
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { checkPartyRef, ensureRegisterParty, findRegisterPersonByName, loadRegisterParties, type PartyRef } from '../people'
import { checkFreeEquity } from './free-equity'
import { contributionLines, contributionRepaymentLines } from './postings'
import { entryStates, postStep, releaseUnpostedStep, stepInLedger, stepRefusal, unnamedVouchers, unpostedEntries, type Refusal, type StepName } from './steps'
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { CONTRIBUTION_ACCOUNT, type CapitalDecidedBy, type ContributionKind } from './types'

export interface ContributionRow {
  id: string
  party_id: string
  kind: ContributionKind
  repays_contribution_id: string | null
  promised_on: string
  amount: number
  conditional: boolean
  decided_on: string | null
  decided_by: CapitalDecidedBy | null
  decision_id: string | null
  document_id: string | null
  counter_account: string
  journal_entry_id: string | null
  status: 'registered' | 'booked' | 'cancelled'
  note: string | null
  created_at: string
  updated_at: string
}

const CONTRIBUTION_COLUMNS =
  'id, party_id, kind, repays_contribution_id, promised_on, amount, conditional, decided_on, decided_by, decision_id, document_id, counter_account, journal_entry_id, status, note, created_at, updated_at'

/** The tillskott and repayments, attempts whose verifikat was never posted left out. */
export async function loadContributions(ctx: OperationContext): Promise<ContributionRow[]> {
  return (await loadAttempts(ctx)).filter((c) => !c.unposted)
}

/** Every attempt that was not taken back, and whether its verifikat was never posted (steps.ts). */
async function loadAttempts(ctx: OperationContext): Promise<Array<ContributionRow & { unposted: boolean }>> {
  const read = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
    ctx.supabase
      .from('shareholder_contributions')
      .select(CONTRIBUTION_COLUMNS)
      .eq('company_id', ctx.companyId)
      .neq('status', 'cancelled')
      .order('promised_on', { ascending: false })
      .order('id')
      .range(from, to),
  )
  const rows = read.map((r) => ({ ...(r as unknown as ContributionRow), amount: Number(r.amount) }))
  const unposted = await unpostedEntries(ctx.supabase, ctx.companyId, rows.map((r) => r.journal_entry_id))
  return rows.map((r) => ({ ...r, unposted: r.status === 'registered' || (r.journal_entry_id !== null && unposted.has(r.journal_entry_id)) }))
}

export interface ContributionInput {
  /** The shareholder: an existing party, or a new one by name. Ignored for a repayment (the tillskott's holder). */
  holder?: PartyRef | null
  kind?: ContributionKind | null
  /** The utfästelse (contribution) or the payment day (repayment). */
  promised_on: string
  amount: number
  /** Villkorat (may be repaid) or ovillkorat. A repayment inherits it from the tillskott. */
  conditional?: boolean | null
  /** Repayment: the villkorat tillskott repaid. */
  repays_contribution_id?: string | null
  decided_on?: string | null
  decided_by?: CapitalDecidedBy | null
  decision_id?: string | null
  document_id?: string | null
  /** The bank account (19xx), or 1685 for a tillskott promised and not yet paid. */
  counter_account?: string | null
  /** The same tillskott or repayment booked already, that this one comes on top of: without them it is refused as booked. */
  besides_contribution_ids?: string[] | null
  note?: string | null
}

export interface ContributionCreated {
  shareholder_contribution_id: string
  kind: ContributionKind
  party_id: string
  amount: number
  journal_entry_id: string
}

function warning(code: string, sv: string, en: string): OperationWarning {
  return { code, message_sv: sv, message_en: en }
}

/** What makes two entries the same tillskott, or the same repayment, but for the shareholder. */
type SameContribution = Pick<ContributionRow, 'kind' | 'promised_on' | 'amount' | 'conditional' | 'repays_contribution_id'>

const isSame = (a: SameContribution, b: SameContribution) =>
  a.kind === b.kind && a.promised_on === b.promised_on && roundOre(a.amount) === roundOre(b.amount) && a.conditional === b.conditional && a.repays_contribution_id === b.repays_contribution_id

const contributionText = (c: SameContribution) =>
  c.kind === 'repayment' ? 'Återbetalning av villkorat aktieägartillskott' : c.conditional ? 'Villkorat aktieägartillskott' : 'Ovillkorat aktieägartillskott'

const contributionName = (c: SameContribution): StepName =>
  c.kind === 'repayment' ? { sv: 'Återbetalningen', en: 'The repayment' } : { sv: 'Tillskottet', en: 'The contribution' }

/**
 * The same entry by the same shareholder: the party chosen, or the one a name
 * or org number stands for as ensureRegisterParty reads it. It makes a new
 * party for a name it cannot place, so there the same name is the same holder.
 */
async function sameAttempts<T extends ContributionRow>(ctx: OperationContext, attempts: T[], wanted: SameContribution, holder: PartyRef): Promise<T[]> {
  const like = attempts.filter((a) => isSame(a, wanted))
  if (like.length === 0 || holder.party_id) return like.filter((a) => a.party_id === holder.party_id)
  const isCompany = holder.kind === 'company' || Boolean(holder.org_number)
  const person = isCompany ? null : await findRegisterPersonByName(ctx.supabase, ctx.companyId, holder.name ?? '')
  if (person) return like.filter((a) => a.party_id === person.party_id)
  const parties = await loadRegisterParties(ctx.companyId, like.map((a) => a.party_id))
  const nameKey = (name: string | null | undefined) => (name ?? '').trim().toLocaleLowerCase('sv')
  const org = normalizeOrgNumber(holder.org_number)
  return like.filter((a) => {
    const party = parties.get(a.party_id)
    if (!party || (party.kind === 'company') !== isCompany) return false
    const theirs = normalizeOrgNumber(party.org_number)
    return org && theirs ? org === theirs : nameKey(party.name) === nameKey(holder.name)
  })
}

/** Posted verifikat that may be this tillskott or repayment though no row names them: its text, amount and day. */
function unnamedContributions(ctx: OperationContext, wanted: SameContribution): Promise<string[]> {
  return unnamedVouchers(ctx, {
    account: CONTRIBUTION_ACCOUNT,
    side: wanted.kind === 'repayment' ? 'debit' : 'credit',
    on: wanted.promised_on,
    isLike: (v) => v.description === contributionText(wanted) && roundOre(v.amount) === roundOre(wanted.amount),
    named: async () => new Set((await loadAttempts(ctx)).map((a) => a.journal_entry_id).filter((id): id is string => id !== null)),
  })
}

/** Moves an attempt to cancelled, when it names the draft given (null: none yet). */
function withdraw(ctx: OperationContext, id: string, draftId: string | null) {
  const undone = ctx.supabase.from('shareholder_contributions').update({ status: 'cancelled' }).eq('company_id', ctx.companyId).eq('id', id)
  return draftId === null ? undone.eq('status', 'registered').is('journal_entry_id', null) : undone.eq('status', 'booked').eq('journal_entry_id', draftId)
}

/** Withdraws the row this call inserted and has drafted nothing for. Left behind it counts as nothing, and a new try takes it back. */
async function withdrawOwn(ctx: OperationContext, id: string): Promise<void> {
  const { error } = await withdraw(ctx, id, null)
  if (error) ctx.log.error('[bolaget] a contribution that was not booked could not be withdrawn', new Error(error.message), { companyId: ctx.companyId, contributionId: id })
}

/**
 * What was entered before of the same tillskott or repayment. An attempt whose
 * verifikat was never posted is taken back (a dry run only answers the same),
 * and a verifikat that no row names is refused. One that is booked already is
 * most often this one, asked for again because its answer was lost: the dry
 * run names it, and it is booked again only by a caller that says it has seen
 * it (besides_contribution_ids).
 */
async function enteredBefore(
  ctx: OperationContext,
  wanted: SameContribution,
  holder: PartyRef,
  besides: readonly string[],
  dryRun: boolean,
): Promise<{ refusal: Refusal } | { seen: ReadonlySet<string>; booked: string[]; warnings: OperationWarning[] }> {
  const same = await sameAttempts(ctx, await loadAttempts(ctx), wanted, holder)
  const what = contributionName(wanted)
  const states = await entryStates(ctx.supabase, ctx.companyId, same.flatMap((a) => a.journal_entry_id ?? []))
  const standing = same.flatMap((attempt) => {
    const entry = attempt.journal_entry_id === null ? undefined : states.get(attempt.journal_entry_id)
    return entry?.status === 'posted' ? [{ id: attempt.id, voucher: formatVoucher(entry) }] : []
  })
  const unseen = standing.filter((s) => !besides.includes(s.id)).map((s) => s.voucher).join(', ')
  if (unseen && !dryRun) {
    return {
      refusal: {
        ok: false,
        code: 'CONTRIBUTION_ALREADY_BOOKED',
        details: { vouchers: unseen, shareholder_contribution_ids: standing.map((s) => s.id) },
        messageSv: `${what.sv} finns redan i bokföringen, i verifikat ${unseen}. Inget bokförs en gång till. Gäller det ytterligare en betalning med samma belopp och dag, förhandsgranska igen och bokför den därifrån.`,
        messageEn: `${what.en} is in the ledger already, in voucher ${unseen}. Nothing is booked a second time. If this is another payment of the same amount and day, preview it again and book it from there.`,
      },
    }
  }
  for (const attempt of same.filter((a) => a.unposted)) {
    const why = await releaseUnpostedStep(
      ctx,
      {
        table: 'shareholder_contributions',
        id: attempt.id,
        draftId: attempt.journal_entry_id,
        updatedAt: attempt.updated_at,
        vouchers: async () => [],
        takeBack: () => withdraw(ctx, attempt.id, attempt.journal_entry_id).eq('updated_at', attempt.updated_at).select('id'),
      },
      dryRun,
    )
    if (why) return { refusal: stepRefusal(what, why) }
  }
  const unnamed = await unnamedContributions(ctx, wanted)
  if (unnamed.length > 0) return { refusal: stepInLedger(what, unnamed) }
  const vouchers = standing.map((s) => s.voucher).join(', ')
  return {
    seen: new Set(same.map((a) => a.id)),
    booked: standing.map((s) => s.id),
    // For the preview: the one who books has said it is another payment.
    warnings: vouchers && dryRun
      ? [warning(
          'CONTRIBUTION_SAME_BOOKED',
          `Samma ägare, dag och belopp är redan bokfört i verifikat ${vouchers}. Bokför bara om det gäller ytterligare en betalning.`,
          `The same shareholder, day and amount is booked already in voucher ${vouchers}. Book only if this is another payment.`,
        )]
      : [],
  }
}

export async function createShareholderContribution(
  ctx: OperationContext,
  input: ContributionInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<ContributionCreated>> {
  const kind: ContributionKind = input.kind ?? 'contribution'
  if (input.promised_on > todayIsoStockholm()) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Datumet kan inte ligga i framtiden.' }
  const amount = roundOre(input.amount)
  if (!(amount > 0)) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange ett belopp över noll.' }
  const counter = input.counter_account ?? (await resolvePrimaryBankAccount(ctx.supabase, ctx.companyId, ctx.log))
  if (!/^(19\d\d|1685)$/.test(counter) || (kind === 'repayment' && counter === '1685')) {
    return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange ett bankkonto (19xx), eller 1685 för ett tillskott som utlovats men inte betalats.' }
  }
  const warnings: OperationWarning[] = []
  let partyRef: PartyRef = input.holder ?? {}
  let conditional = input.conditional === true

  let original: ContributionRow | null = null
  if (kind === 'repayment') {
    if (!input.repays_contribution_id) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange vilket villkorat tillskott som återbetalas.' }
    original = (await loadContributions(ctx)).find((c) => c.id === input.repays_contribution_id) ?? null
    if (!original || original.kind !== 'contribution' || original.status !== 'booked') return { ok: false, code: 'CONTRIBUTION_NOT_FOUND' }
    if (!original.conditional) return { ok: false, code: 'CONTRIBUTION_NOT_CONDITIONAL' }
    partyRef = { party_id: original.party_id }
    conditional = true
  } else {
    checkPartyRef(partyRef, 'aktieägaren')
    if (counter === '1685') {
      warnings.push(warning(
        'CONTRIBUTION_PROMISED',
        'Tillskottet bokförs som en fordran på aktieägaren (1685) tills det betalas.',
        'The contribution is booked as a receivable from the shareholder (1685) until paid.',
      ))
    }
  }

  const wanted: SameContribution = { kind, promised_on: input.promised_on, amount, conditional, repays_contribution_id: original?.id ?? null }
  const before = await enteredBefore(ctx, wanted, partyRef, input.besides_contribution_ids ?? [], dryRun)
  if ('refusal' in before) return before.refusal
  warnings.push(...before.warnings)

  if (original) {
    const repaid = sumOre((await loadContributions(ctx)).filter((c) => c.kind === 'repayment' && c.repays_contribution_id === wanted.repays_contribution_id && c.status === 'booked').map((c) => c.amount))
    const left = roundOre(original.amount - repaid)
    if (amount > left) return { ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS', details: { left }, messageSv: `Det återstår ${left} kr av tillskottet att återbetala.` }
    const stamma = input.decided_by === 'arsstamma' || input.decided_by === 'extra_stamma'
    if (!stamma || !input.decided_on) return { ok: false, code: 'CONTRIBUTION_REPAYMENT_DECISION_MISSING' }
    if (input.decided_on > input.promised_on) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Återbetalningen kan inte ligga före stämmans beslut.' }
    const check = await checkFreeEquity(ctx.supabase, ctx.companyId, input.decided_on, amount)
    if (check.basis === 'unavailable') return { ok: false, code: 'CAPITAL_EQUITY_UNCHECKED', details: { balance_date: check.balance_date } }
    if (check.exceeds) {
      return {
        ok: false,
        code: 'CONTRIBUTION_REPAYMENT_EXCEEDS_FREE_EQUITY',
        details: { amount: check.amount, available: check.available, free_equity: check.free_equity, later_transfers: check.later_transfers, balance_date: check.balance_date },
        messageSv: `Återbetalningen (${amount} kr) överstiger det fria egna kapitalet som fanns kvar på beslutsdagen (${check.available} kr). En återbetalning får bara ske ur fritt eget kapital (17 kap. 3 § ABL).`,
      }
    }
    if (!check.adopted_on) {
      warnings.push(warning(
        'CONTRIBUTION_BALANCE_SHEET_NOT_ADOPTED',
        `Inget datum för årsstämman är registrerat för balansräkningen per ${check.balance_date}. En återbetalning får bara ske på grundval av en fastställd balansräkning (17 kap. 3 § ABL).`,
        `No årsstämma date is recorded for the balance sheet at ${check.balance_date}. A repayment rests on an adopted balance sheet (ABL 17:3).`,
      ))
    }
  }

  const lines = kind === 'repayment' ? contributionRepaymentLines(counter, amount) : contributionLines(counter, amount, conditional)
  if (dryRun) {
    const name = partyRef.party_id ? (await loadRegisterParties(ctx.companyId, [partyRef.party_id])).get(partyRef.party_id)?.name ?? null : partyRef.name ?? null
    return {
      ok: true,
      dryRun: true,
      preview: {
        kind,
        holder: { party_id: partyRef.party_id ?? null, name },
        entry_date: input.promised_on,
        amount,
        conditional,
        lines: lines.map((l) => ({ account_number: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
        ...(before.booked.length > 0 ? { same_booked_contribution_ids: before.booked } : {}),
        warnings: warnings.map((w) => w.message_sv),
      },
    }
  }

  const partyId = await ensureRegisterParty(ctx, partyRef)
  // The row comes first, so a verifikat never stands without one that names it. Its id is made here: an insert whose answer is lost can still be withdrawn.
  const id = globalThis.crypto.randomUUID()
  const inserted = await ctx.supabase.from('shareholder_contributions').insert({
    id,
    company_id: ctx.companyId,
    party_id: partyId,
    kind,
    promised_on: input.promised_on,
    amount,
    conditional,
    repays_contribution_id: wanted.repays_contribution_id,
    decided_on: input.decided_on ?? null,
    decided_by: input.decided_by ?? null,
    decision_id: input.decision_id ?? null,
    document_id: input.document_id ?? null,
    counter_account: counter,
    status: 'registered',
    note: input.note?.trim() || null,
    created_by: ctx.userId,
  })
  if (inserted.error) {
    await withdrawOwn(ctx, id)
    throw new Error(`shareholder_contributions insert failed: ${inserted.error.message}`)
  }
  // Two approvals racing each other both see the other's row here, and neither posts.
  const rivals = (await sameAttempts(ctx, await loadAttempts(ctx), wanted, partyRef)).filter((a) => a.id !== id && !before.seen.has(a.id))
  if (rivals.length > 0) {
    await withdrawOwn(ctx, id)
    return { ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' }
  }
  const entry = await postStep(ctx, {
    table: 'shareholder_contributions',
    id,
    entry: { entryDate: input.promised_on, description: contributionText(wanted), lines, category: 'owner.transfer' },
    name: (draftId) =>
      ctx.supabase
        .from('shareholder_contributions')
        .update({ journal_entry_id: draftId, status: 'booked' })
        .eq('company_id', ctx.companyId)
        .eq('id', id)
        .eq('status', 'registered')
        .is('journal_entry_id', null)
        .select('id'),
    takeBack: (draftId) => withdraw(ctx, id, draftId).select('id'),
  })
  if (!entry) return { ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' }
  return {
    ok: true,
    data: { shareholder_contribution_id: id, kind, party_id: partyId, amount, journal_entry_id: entry.id },
    created: true,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}
