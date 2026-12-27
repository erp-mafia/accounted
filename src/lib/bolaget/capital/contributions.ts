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
 *
 * One that is in the ledger already (already_booked: an imported ingående
 * balans, an earlier verifikat) enters the register with nothing posted, so
 * that a repayment has something to point at. It has no verifikat of its own
 * to correct, so one entered wrong is taken out again
 * (removeLedgerContribution).
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre, sumOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { formatCurrency } from '@/lib/utils'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { checkPartyRef, ensureRegisterParty, findRegisterPersonByName, loadRegisterParties, type PartyRef } from '../people'
import { checkFreeEquity } from './free-equity'
import { contributionLines, contributionRepaymentLines } from './postings'
import { entryStates, postStep, releaseUnpostedStep, stepInLedger, stepRefusal, unnamedVouchers, unpostedEntries, wroteRow, type Refusal, type StepName } from './steps'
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
  /** Null for one that was in the ledger already: what it was booked against is not known here. */
  counter_account: string | null
  journal_entry_id: string | null
  status: 'registered' | 'booked' | 'cancelled'
  /** ledger: in the ledger before it was entered here, nothing posted for it. */
  origin: 'register' | 'ledger'
  note: string | null
  created_at: string
  updated_at: string
}

const CONTRIBUTION_COLUMNS =
  'id, party_id, kind, repays_contribution_id, promised_on, amount, conditional, decided_on, decided_by, decision_id, document_id, counter_account, journal_entry_id, status, origin, note, created_at, updated_at'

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
  /** In the ledger already: enter it in the register and post nothing. */
  already_booked?: boolean | null
  /** The same tillskott or repayment booked already, that this one comes on top of: without them it is refused as booked. */
  besides_contribution_ids?: string[] | null
  note?: string | null
}

export interface ContributionCreated {
  shareholder_contribution_id: string
  kind: ContributionKind
  party_id: string
  amount: number
  /** Null for one entered as already booked. */
  journal_entry_id: string | null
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

/** Moves one entered as already booked to cancelled: nothing was posted for it. */
function withdrawLedger(ctx: OperationContext, id: string) {
  return ctx.supabase.from('shareholder_contributions').update({ status: 'cancelled' }).eq('company_id', ctx.companyId).eq('id', id).eq('origin', 'ledger').eq('status', 'booked')
}

/** Withdraws the row this call inserted and has drafted nothing for. Left behind it counts as nothing, and a new try takes it back; one entered as already booked counts, and a new try names it. */
async function withdrawOwn(ctx: OperationContext, id: string, alreadyBooked: boolean): Promise<void> {
  const { error } = await (alreadyBooked ? withdrawLedger(ctx, id) : withdraw(ctx, id, null))
  if (error) ctx.log.error('[bolaget] a contribution that was not booked could not be withdrawn', new Error(error.message), { companyId: ctx.companyId, contributionId: id })
}

/**
 * What was entered before of the same tillskott or repayment. An attempt whose
 * verifikat was never posted is taken back (a dry run only answers the same),
 * and a verifikat that no row names is refused, unless this one is entered as
 * already booked and may be that verifikat. One that is booked already is
 * most often this one, asked for again because its answer was lost: the dry
 * run names it, and it is booked again only by a caller that says it has seen
 * it (besides_contribution_ids).
 */
async function enteredBefore(
  ctx: OperationContext,
  wanted: SameContribution,
  holder: PartyRef,
  besides: readonly string[],
  { dryRun, alreadyBooked }: { dryRun: boolean; alreadyBooked: boolean },
): Promise<{ refusal: Refusal } | { seen: ReadonlySet<string>; booked: string[]; warnings: OperationWarning[] }> {
  const same = await sameAttempts(ctx, await loadAttempts(ctx), wanted, holder)
  const what = contributionName(wanted)
  const states = await entryStates(ctx.supabase, ctx.companyId, same.flatMap((a) => a.journal_entry_id ?? []))
  const standing = same.flatMap((attempt): Array<{ id: string; voucher: string | null }> => {
    const entry = attempt.journal_entry_id === null ? undefined : states.get(attempt.journal_entry_id)
    // Booked from here on top of the one in the ledger and reversed since: the register has it all the same, and it can be repaid.
    if (attempt.origin === 'ledger' || (alreadyBooked && entry?.status === 'reversed')) return [{ id: attempt.id, voucher: null }]
    return entry?.status === 'posted' ? [{ id: attempt.id, voucher: formatVoucher(entry) }] : []
  })
  const vouchersOf = (rows: typeof standing) => rows.flatMap((s) => s.voucher ?? []).join(', ')
  const unseen = standing.filter((s) => !besides.includes(s.id))
  if (unseen.length > 0 && !dryRun) {
    const vouchers = vouchersOf(unseen)
    return {
      refusal: {
        ok: false,
        code: 'CONTRIBUTION_ALREADY_BOOKED',
        details: { vouchers, shareholder_contribution_ids: standing.map((s) => s.id) },
        ...(vouchers
          ? {
              messageSv: `${what.sv} finns redan i bokföringen, i verifikat ${vouchers}. Inget bokförs en gång till. Gäller det ytterligare en betalning med samma belopp och dag, förhandsgranska igen och bokför den därifrån.`,
              messageEn: `${what.en} is in the ledger already, in voucher ${vouchers}. Nothing is booked a second time. If this is another payment of the same amount and day, preview it again and book it from there.`,
            }
          : {
              messageSv: `${what.sv} finns redan i registret som bokfört sedan tidigare. Inget läggs till en gång till. Gäller det ytterligare en betalning med samma belopp och dag, förhandsgranska igen och fortsätt därifrån.`,
              messageEn: `${what.en} is in the register already, entered as booked before. Nothing is added a second time. If this is another payment of the same amount and day, preview it again and continue from there.`,
            }),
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
  const unnamed = alreadyBooked ? [] : await unnamedContributions(ctx, wanted)
  if (unnamed.length > 0) {
    return {
      refusal: {
        ...stepInLedger(what, unnamed),
        messageSv: `${what.sv} ser ut att redan finnas i bokföringen, i ${unnamed.join(', ')}, men utan koppling hit. Inget bokförs en gång till. Kontrollera verifikatet och lägg sedan in det här som redan bokfört.`,
        messageEn: `${what.en} seems to be in the ledger already, in ${unnamed.join(', ')}, but with no link to it here. Nothing is booked a second time. Check the voucher and then enter it here as already booked.`,
      },
    }
  }
  const vouchers = vouchersOf(standing)
  return {
    seen: new Set(same.map((a) => a.id)),
    booked: standing.map((s) => s.id),
    // For the preview: the one who books has said it is another payment.
    warnings: standing.length > 0 && dryRun
      ? [vouchers
          ? warning(
              'CONTRIBUTION_SAME_BOOKED',
              `Samma ägare, dag och belopp är redan bokfört i verifikat ${vouchers}. Bokför bara om det gäller ytterligare en betalning.`,
              `The same shareholder, day and amount is booked already in voucher ${vouchers}. Book only if this is another payment.`,
            )
          : warning(
              'CONTRIBUTION_SAME_BOOKED',
              'Samma ägare, dag och belopp finns redan i registret som bokfört sedan tidigare. Fortsätt bara om det gäller ytterligare en betalning.',
              'The same shareholder, day and amount is in the register already, entered as booked before. Continue only if this is another payment.',
            )]
      : [],
  }
}

/**
 * No verifikat proves one entered as already booked, so what the register
 * holds is compared with the balance on 2093: with the one being entered, or
 * (null) before one of them is repaid. More than the account has is most often
 * a wrong amount or a repayment not entered yet. A warning only: a company may
 * have moved its tillskott on to 2091.
 */
async function aboveLedger(ctx: OperationContext, entering: SameContribution | null): Promise<OperationWarning[]> {
  const signed = (c: SameContribution) => (c.kind === 'repayment' ? -c.amount : c.amount)
  const registered = sumOre([...(await loadContributions(ctx)), ...(entering ? [entering] : [])].map(signed))
  const balance = await accountBalanceThrough(ctx.supabase, ctx.companyId, CONTRIBUTION_ACCOUNT, todayIsoStockholm())
  if (balance === null || registered <= roundOre(-balance)) return []
  const inRegister = formatCurrency(registered)
  const inLedger = formatCurrency(roundOre(-balance))
  if (!entering) {
    return [warning(
      'CONTRIBUTION_ABOVE_LEDGER',
      `Registret har ${inRegister} i tillskott, efter återbetalningar, men konto ${CONTRIBUTION_ACCOUNT} har ${inLedger}. Har en del återbetalats tidigare, lägg först in den återbetalningen som redan bokförd, så att den räknas av. Har tillskottet flyttats till 2091 är skillnaden väntad.`,
      `The register holds ${inRegister} in contributions, less repayments, but account ${CONTRIBUTION_ACCOUNT} has ${inLedger}. If part of it was repaid before, enter that repayment as already booked first, so that it is deducted. If the contribution was moved to 2091 the difference is expected.`,
    )]
  }
  return [warning(
    'CONTRIBUTION_ABOVE_LEDGER',
    `Registret får då ${inRegister} i tillskott, efter återbetalningar, men konto ${CONTRIBUTION_ACCOUNT} har ${inLedger}. Kontrollera beloppet, och om en återbetalning saknas här. Har tillskottet flyttats till 2091 är skillnaden väntad.`,
    `The register will then hold ${inRegister} in contributions, less repayments, but account ${CONTRIBUTION_ACCOUNT} has ${inLedger}. Check the amount, and whether a repayment is missing here. If the contribution was moved to 2091 the difference is expected.`,
  )]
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
  const alreadyBooked = input.already_booked === true
  const counter = alreadyBooked ? null : input.counter_account ?? (await resolvePrimaryBankAccount(ctx.supabase, ctx.companyId, ctx.log))
  if (counter !== null && (!/^(19\d\d|1685)$/.test(counter) || (kind === 'repayment' && counter === '1685'))) {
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
  const before = await enteredBefore(ctx, wanted, partyRef, input.besides_contribution_ids ?? [], { dryRun, alreadyBooked })
  if ('refusal' in before) return before.refusal
  warnings.push(...before.warnings)

  if (original) {
    const repaid = sumOre((await loadContributions(ctx)).filter((c) => c.kind === 'repayment' && c.repays_contribution_id === wanted.repays_contribution_id && c.status === 'booked').map((c) => c.amount))
    const left = roundOre(original.amount - repaid)
    if (amount > left) return { ok: false, code: 'CONTRIBUTION_REPAYMENT_EXCEEDS', details: { left }, messageSv: `Det återstår ${left} kr av tillskottet att återbetala.` }
    const stamma = input.decided_by === 'arsstamma' || input.decided_by === 'extra_stamma'
    if (!stamma || !input.decided_on) return { ok: false, code: 'CONTRIBUTION_REPAYMENT_DECISION_MISSING' }
    if (input.decided_on > input.promised_on) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Återbetalningen kan inte ligga före stämmans beslut.' }
  }
  if (alreadyBooked || original?.origin === 'ledger') warnings.push(...(await aboveLedger(ctx, alreadyBooked ? wanted : null)))
  // A repayment in the ledger already is not decided here: it is not checked, and counts as a later transfer in every check after it.
  if (original && input.decided_on && !alreadyBooked) {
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

  const lines = counter === null ? [] : kind === 'repayment' ? contributionRepaymentLines(counter, amount) : contributionLines(counter, amount, conditional)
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
        already_booked: alreadyBooked,
        // No verifikat to read the day from.
        ...(alreadyBooked ? { date: input.promised_on } : {}),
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
    origin: alreadyBooked ? 'ledger' : 'register',
    status: alreadyBooked ? 'booked' : 'registered',
    note: input.note?.trim() || null,
    created_by: ctx.userId,
  })
  if (inserted.error) {
    // One entered as already booked is not withdrawn: saved all the same, the next try finds it and says so.
    if (!alreadyBooked) await withdrawOwn(ctx, id, false)
    throw new Error(`shareholder_contributions insert failed: ${inserted.error.message}`)
  }
  const created = (entryId: string | null): OperationOutcome<ContributionCreated> => ({
    ok: true,
    data: { shareholder_contribution_id: id, kind, party_id: partyId, amount, journal_entry_id: entryId },
    created: true,
    ...(warnings.length > 0 ? { warnings } : {}),
  })
  const now = await loadAttempts(ctx)
  // Taken out of the register while it was being repaid. From here on the repayment's row stops that.
  if (original && !now.some((a) => a.id === original.id)) {
    await withdrawOwn(ctx, id, alreadyBooked)
    return { ok: false, code: 'CONTRIBUTION_NOT_FOUND' }
  }
  // Two approvals racing each other both see the other's row here, and neither posts.
  const rivals = (await sameAttempts(ctx, now, wanted, partyRef)).filter((a) => a.id !== id && !before.seen.has(a.id))
  if (rivals.length > 0) {
    await withdrawOwn(ctx, id, alreadyBooked)
    return { ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' }
  }
  if (alreadyBooked) return created(null)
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
  return created(entry.id)
}

export interface ContributionRemoved {
  shareholder_contribution_id: string
  status: 'cancelled'
}

/**
 * Takes a tillskott or repayment entered as already booked out of the register
 * again. Nothing was posted for it, so the ledger stays as it is. One the
 * register booked is corrected in the books instead, and a tillskott that a
 * repayment points at stays until that is gone.
 */
export async function removeLedgerContribution(ctx: OperationContext, id: string): Promise<OperationOutcome<ContributionRemoved>> {
  const attempts = await loadAttempts(ctx)
  const row = attempts.find((a) => a.id === id)
  if (!row) return { ok: false, code: 'CONTRIBUTION_NOT_FOUND' }
  if (row.origin !== 'ledger') return { ok: false, code: 'CONTRIBUTION_FROZEN' }
  if (attempts.some((a) => a.repays_contribution_id === id)) return { ok: false, code: 'CONTRIBUTION_HAS_REPAYMENTS' }
  if (!wroteRow('shareholder_contributions', await withdrawLedger(ctx, id).select('id'))) return { ok: false, code: 'CONTRIBUTION_NOT_FOUND' }
  return { ok: true, data: { shareholder_contribution_id: id, status: 'cancelled' } }
}
