/**
 * Changes of the aktiekapital: nyemission (ABL 13 kap.), fondemission
 * (12 kap.) and minskning (20 kap.), from the decision to Bolagsverket's
 * registration.
 *
 *   Nyemission: the allotted shares go into the aktiebok genast (13:18) as
 *   nyemission entries carrying the decision; a nyemission the board decided
 *   enters them only once the stämma approved or authorised it (13:32,
 *   13:35: stamma_approved_on), never on a day before; the payment is booked on
 *   2082 Ej registrerat aktiekapital (kvotvärde) and the överkurs as the
 *   decision splits it (13:4 third paragraph, SFS 2020:985): 2087 Bunden
 *   överkursfond and 2097 Fri överkursfond, all fri unless stated; only the
 *   fri part is fritt eget kapital. Full payment comes before registration (13:28); on
 *   registration the capital moves to 2081 (13:29). The decision is filed
 *   within six months (13:27).
 *   Fondemission: filed genast; on registration the fund (12:1) moves to
 *   2081 and new shares, if any, go into the aktiebok (12:10).
 *   Minskning: filed within four months (20:19); effective on registration
 *   (20:20), when 2081 moves to 2091 (loss cover, free fund) or to 2890
 *   (repayment owed to the holders); the cancelled shares are struck from
 *   the aktiebok genast (20:21) and their holders told by post (20:18).
 *
 * Each date the law sets becomes a deadline (deadlines.ts). Aktiebok entries
 * other than a nyemission's allotment are made in Aktiebok, which
 * holds the share numbers; the warnings say when.
 */
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { addDaysIso, addMonthsIso, todayIsoStockholm } from '@/lib/dates/iso'
import { dbError } from '@/lib/errors/db-error'
import { multiplyOre, roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { checkPartyRef, type PartyRef } from '../people'
import { registerShareEvent } from '../share-register'
import { completeCapitalDeadlines, upsertCapitalDeadline } from './deadlines'
import { fondemissionLines, minskningLines, nyemissionPaymentLines, nyemissionRegistrationLines, type CapitalLine } from './postings'
import { repaymentReportingSv, repaymentReportingWarning } from './repayment-reporting'
import { postStep, releaseUnpostedStep, stepInLedger, stepRefusal, unnamedVouchers, unpostedEntries, wroteRow, type StepName } from './steps'
import {
  CAPITAL_CHANGE_LABELS_SV,
  minskningTargetAccount,
  SHARE_CAPITAL_ACCOUNT,
  UNREGISTERED_SHARE_CAPITAL_ACCOUNT,
  type CapitalChangeKind,
  type CapitalChangeStatus,
  type CapitalDecidedBy,
  type FondemissionSourceAccount,
  type MinskningPurpose,
} from './types'

export interface Allotment {
  party_id: string | null
  name?: string | null
  share_count: number
  amount: number
  share_register_event_id: string | null
}

export interface CapitalChangeRow {
  id: string
  kind: CapitalChangeKind
  decided_on: string
  decided_by: CapitalDecidedBy
  decision_id: string | null
  document_id: string | null
  share_class_id: string | null
  share_count: number
  share_capital_amount: number
  price_per_share: number | null
  premium_amount: number
  /** Of the överkurs, the part to the bunden överkursfond (2087); the rest is fri (2097). */
  premium_bound_amount: number
  subscription_start: string | null
  subscription_end: string | null
  source_account: FondemissionSourceAccount | null
  purpose: MinskningPurpose | null
  target_account: string | null
  allotments: Allotment[]
  registered_on: string | null
  /** A nyemission the board decided: the day the stämma approved (ABL 13:31-32) or authorised (13:35) it. */
  stamma_approved_on: string | null
  payment_entry_id: string | null
  registration_entry_id: string | null
  status: CapitalChangeStatus
  note: string | null
  created_at: string
  updated_at: string
  /** The step a booking has claimed and not yet named a verifikat for. */
  booking_claim: CapitalStep | null
}

/** payment: a nyemission's subscription money; registration: Bolagsverket registered the decision. */
export type CapitalStep = 'payment' | 'registration'

const CHANGE_COLUMNS =
  'id, kind, decided_on, decided_by, decision_id, document_id, share_class_id, share_count, share_capital_amount, price_per_share, premium_amount, premium_bound_amount, subscription_start, subscription_end, source_account, purpose, target_account, allotments, registered_on, stamma_approved_on, payment_entry_id, registration_entry_id, status, note, created_at, updated_at, booking_claim'

function normalise(row: Record<string, unknown>): CapitalChangeRow {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return {
    ...(row as unknown as CapitalChangeRow),
    share_count: Number(row.share_count),
    share_capital_amount: Number(row.share_capital_amount),
    price_per_share: num(row.price_per_share),
    premium_amount: Number(row.premium_amount ?? 0),
    premium_bound_amount: Number(row.premium_bound_amount ?? 0),
    allotments: Array.isArray(row.allotments) ? (row.allotments as Allotment[]) : [],
  }
}

/** The changes as their posted verifikat leave them: a step that posted nothing is not done. */
export async function loadCapitalChanges(ctx: OperationContext): Promise<CapitalChangeRow[]> {
  const { data, error } = await ctx.supabase.from('capital_changes').select(CHANGE_COLUMNS).eq('company_id', ctx.companyId).order('decided_on', { ascending: false })
  if (error) throw new Error(`capital_changes read failed: ${error.message}`)
  const changes = ((data ?? []) as Record<string, unknown>[]).map(normalise)
  const unposted = await unpostedEntries(ctx.supabase, ctx.companyId, changes.flatMap((c) => [c.payment_entry_id, c.registration_entry_id]))
  return changes.map((c) => {
    const step = unpostedStep(c, unposted)
    return step ? withoutStep(c, step.step) : c
  })
}

async function loadCapitalChange(ctx: OperationContext, id: string): Promise<CapitalChangeRow | null> {
  const { data, error } = await ctx.supabase.from('capital_changes').select(CHANGE_COLUMNS).eq('company_id', ctx.companyId).eq('id', id).maybeSingle()
  if (error) throw new Error(`capital_changes read failed: ${error.message}`)
  return data ? normalise(data as Record<string, unknown>) : null
}

// ── A step and its verifikat (steps.ts) ─────────────────────────────

/** The step a change has claimed that has no posted verifikat, and its draft. */
function unpostedStep(change: CapitalChangeRow, unposted: ReadonlySet<string>): { step: CapitalStep; draftId: string | null } | null {
  if (change.registration_entry_id && unposted.has(change.registration_entry_id)) return { step: 'registration', draftId: change.registration_entry_id }
  if (change.payment_entry_id && unposted.has(change.payment_entry_id)) return { step: 'payment', draftId: change.payment_entry_id }
  return change.booking_claim ? { step: change.booking_claim, draftId: null } : null
}

const withoutStep = (change: CapitalChangeRow, step: CapitalStep): CapitalChangeRow =>
  step === 'payment'
    ? { ...change, payment_entry_id: null, booking_claim: null }
    : { ...change, registration_entry_id: null, registered_on: null, status: 'decided', booking_claim: null }

/** Moves a claimed step back, when it names the draft given (null: none yet). */
function takeStepBack(ctx: OperationContext, changeId: string, step: CapitalStep, draftId: string | null) {
  const changes = ctx.supabase.from('capital_changes')
  const undone =
    step === 'payment'
      ? changes.update({ payment_entry_id: null, booking_claim: null }).eq('company_id', ctx.companyId).eq('id', changeId)
      : changes.update({ registration_entry_id: null, registered_on: null, status: 'decided', booking_claim: null }).eq('company_id', ctx.companyId).eq('id', changeId)
  const column = step === 'payment' ? 'payment_entry_id' : 'registration_entry_id'
  return draftId === null ? undone.eq('booking_claim', step).is(column, null) : undone.eq(column, draftId)
}

const stepName = (step: CapitalStep): StepName =>
  step === 'payment' ? { sv: 'Inbetalningen', en: 'The payment' } : { sv: 'Registreringen', en: 'The registration' }

/** The verifikat text of a step, up to the date a registration adds. */
const stepText = (change: CapitalChangeRow, step: CapitalStep) => `${CAPITAL_CHANGE_LABELS_SV[change.kind]}: ${step === 'payment' ? 'inbetalning' : 'registrerad'}`

/** Posted verifikat that may be a step of a change, though no change names them: its text, and its amount on the aktiekapital account. */
function unnamedSteps(ctx: OperationContext, change: CapitalChangeRow, step: CapitalStep): Promise<string[]> {
  return unnamedVouchers(ctx, {
    account: step === 'payment' ? UNREGISTERED_SHARE_CAPITAL_ACCOUNT : SHARE_CAPITAL_ACCOUNT,
    side: step === 'registration' && change.kind === 'minskning' ? 'debit' : 'credit',
    since: change.created_at,
    isLike: (v) => roundOre(v.amount) === roundOre(change.share_capital_amount) && Boolean(v.description?.startsWith(stepText(change, step))),
    named: async () => {
      const rows = await fetchAllRows<{ payment_entry_id: string | null; registration_entry_id: string | null }>(({ from, to }) =>
        ctx.supabase.from('capital_changes').select('id, payment_entry_id, registration_entry_id').eq('company_id', ctx.companyId).order('id').range(from, to),
      )
      return new Set(rows.flatMap((r) => [r.payment_entry_id, r.registration_entry_id]).filter((id): id is string => Boolean(id)))
    },
  })
}

/** Kvotvärde from the company settings (aktiekapital / antal aktier), or null when either is missing. */
async function quotaValue(ctx: OperationContext): Promise<number | null> {
  const { data, error } = await ctx.supabase.from('company_settings').select('aktiekapital, antal_aktier').eq('company_id', ctx.companyId).maybeSingle()
  if (error) throw dbError(error, 'company_settings read failed')
  const row = data as { aktiekapital: number | string | null; antal_aktier: number | string | null } | null
  const capital = Number(row?.aktiekapital ?? 0)
  const shares = Number(row?.antal_aktier ?? 0)
  return capital > 0 && shares > 0 ? capital / shares : null
}

function warning(code: string, sv: string, en: string): OperationWarning {
  return { code, message_sv: sv, message_en: en }
}

export interface CapitalChangeInput {
  kind: CapitalChangeKind
  decided_on: string
  decided_by: CapitalDecidedBy
  decision_id?: string | null
  document_id?: string | null
  share_class_id?: string | null
  /** New shares (emission) or cancelled shares (minskning); 0 when only the kvotvärde changes. */
  share_count: number
  /** The change of aktiekapital; kvotvärde x share_count when absent. */
  share_capital_amount?: number | null
  /** Nyemission: the subscription price per share. */
  price_per_share?: number | null
  /** Nyemission: of the överkurs, the part the decision puts in the bunden överkursfond (ABL 13:4); 0, all fri, when absent. */
  premium_bound_amount?: number | null
  subscription_start?: string | null
  subscription_end?: string | null
  /** Fondemission: the fund drawn on (ABL 12:1); 2091 when absent. */
  source_account?: FondemissionSourceAccount | null
  /** Minskning: the purpose (ABL 20:1). */
  purpose?: MinskningPurpose | null
  /** Nyemission: who was allotted how many shares; entered in the aktiebok genast (13:18). */
  allotments?: Array<PartyRef & { share_count: number }> | null
  /** The allotment day; the decision day, or the stämma's approval when later, when absent. */
  allotted_on?: string | null
  /**
   * A nyemission the board decided: the day the bolagsstämma approved the
   * decision (ABL 13:31) or authorised it (13:35). Without it the allotment
   * is not entered in the aktiebok (13:32).
   */
  stamma_approved_on?: string | null
  note?: string | null
}

export interface CapitalChangeCreated {
  capital_change_id: string
  kind: CapitalChangeKind
  share_capital_amount: number
  premium_amount: number
  premium_bound_amount: number
  share_register_event_ids: string[]
}

function deadlineDrafts(id: string, kind: CapitalChangeKind, decidedOn: string) {
  const key = `bolaget:capital:${id}`
  if (kind === 'nyemission') {
    return [{
      sourceKey: `${key}:registration`,
      title: 'Anmäl nyemissionen till Bolagsverket',
      dueOn: addMonthsIso(decidedOn, 6),
      priority: 'critical' as const,
      notes: `Nyemission beslutad ${decidedOn}. Beslutet ska anmälas för registrering inom sex månader, annars faller det (13 kap. 27 och 30 §§ ABL). Aktierna ska vara fullt betalda innan registrering (13 kap. 28 §).`,
    }]
  }
  if (kind === 'fondemission') {
    return [{
      sourceKey: `${key}:registration`,
      title: 'Anmäl fondemissionen till Bolagsverket',
      dueOn: addDaysIso(decidedOn, 7),
      priority: 'important' as const,
      notes: `Fondemission beslutad ${decidedOn}. Beslutet ska genast anmälas för registrering (12 kap. 10 § ABL).`,
    }]
  }
  return [
    {
      sourceKey: `${key}:registration`,
      title: 'Anmäl minskningen av aktiekapitalet till Bolagsverket',
      dueOn: addMonthsIso(decidedOn, 4),
      priority: 'critical' as const,
      notes: `Minskning av aktiekapitalet beslutad ${decidedOn}. Beslutet ska anmälas för registrering inom fyra månader, annars faller det (20 kap. 19 § ABL).`,
    },
    {
      sourceKey: `${key}:notice`,
      title: 'Underrätta ägarna vars aktier dras in',
      dueOn: addDaysIso(decidedOn, 7),
      priority: 'important' as const,
      notes: `Minskning av aktiekapitalet beslutad ${decidedOn}. Ägare vars aktier dras in ska underrättas skriftligen per post (20 kap. 18 § ABL).`,
    },
  ]
}

export async function createCapitalChange(
  ctx: OperationContext,
  input: CapitalChangeInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<CapitalChangeCreated>> {
  const today = todayIsoStockholm()
  if (input.decided_on > today) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Beslutsdagen kan inte ligga i framtiden.' }
  if (!Number.isInteger(input.share_count) || input.share_count < 0) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange antalet aktier.' }
  const warnings: OperationWarning[] = []
  const quota = await quotaValue(ctx)
  const capital = input.share_capital_amount != null ? roundOre(input.share_capital_amount) : quota !== null ? roundOre(quota * input.share_count) : null
  if (!capital || capital <= 0) {
    return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange hur mycket aktiekapitalet ändras (kvotvärdet saknas i företagsinställningarna).' }
  }

  let premium = 0
  let premiumBound = 0
  const allotments: Array<PartyRef & { share_count: number }> = input.allotments ?? []
  if (input.kind === 'nyemission') {
    if (input.share_count < 1) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'En nyemission ger ut minst en aktie.' }
    if (!(input.price_per_share && input.price_per_share > 0)) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange teckningskursen per aktie.' }
    const paid = multiplyOre(input.price_per_share, input.share_count)
    if (paid < capital) {
      return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Teckningskursen kan inte vara lägre än kvotvärdet.' }
    }
    premium = roundOre(paid - capital)
    premiumBound = roundOre(input.premium_bound_amount ?? 0)
    if (premiumBound < 0 || premiumBound > premium) {
      return { ok: false, code: 'VALIDATION_ERROR', messageSv: `Den bundna överkursfonden kan få högst hela överkursen (${premium} kr).` }
    }
    if (allotments.length > 0) {
      const allotted = allotments.reduce((n, a) => n + a.share_count, 0)
      if (allotted !== input.share_count) {
        return { ok: false, code: 'VALIDATION_ERROR', messageSv: `Tilldelningen (${allotted} aktier) stämmer inte med emissionen (${input.share_count} aktier).` }
      }
      for (const a of allotments) checkPartyRef(a, 'tecknaren')
    } else {
      warnings.push(warning(
        'CAPITAL_ALLOTMENT_MISSING',
        'Ange tilldelningen så förs de nya aktierna in i aktieboken genast (13 kap. 18 § ABL).',
        'Give the allotment so the new shares are entered in the share register at once (ABL 13:18).',
      ))
    }
    if (input.decided_by === 'styrelse') {
      const approvedOn = input.stamma_approved_on ?? null
      if (approvedOn && approvedOn > today) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Stämmans godkännande kan inte ligga i framtiden.' }
      // New shares from a board decision enter the aktiebok only once the stämma approved it (ABL 13:32 second paragraph).
      if (allotments.length > 0 && !approvedOn) return { ok: false, code: 'CAPITAL_BOARD_APPROVAL_MISSING' }
      if (!approvedOn) {
        warnings.push(warning(
          'CAPITAL_BOARD_DECISION',
          'Ett styrelsebeslut om nyemission kräver bolagsstämmans bemyndigande eller godkännande; utan godkännande förs inget in i aktieboken (13 kap. 32 § ABL). För in aktierna under Aktiebok när stämman har godkänt beslutet.',
          'A board decision on a new issue needs the general meeting\'s authorisation or approval; nothing enters the share register before it (ABL 13:32). Enter the shares under Aktiebok once the meeting approved it.',
        ))
      }
    }
  } else if (input.premium_bound_amount) {
    return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Bara en nyemission har överkurs.' }
  }
  if (input.kind === 'fondemission') {
    warnings.push(warning(
      'CAPITAL_REGISTER_AFTER_REGISTRATION',
      'Nya aktier från fondemissionen förs in i aktieboken när Bolagsverket har registrerat beslutet (12 kap. 10 § ABL), under Aktiebok.',
      'New bonus shares are entered in the share register once Bolagsverket has registered the decision (ABL 12:10).',
    ))
  } else if (input.kind === 'minskning') {
    if (!input.purpose) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange ändamålet med minskningen.' }
    warnings.push(warning(
      'CAPITAL_REGISTER_AFTER_REGISTRATION',
      'Aktier som dras in stryks ur aktieboken genast när minskningen registrerats (20 kap. 21 § ABL), under Aktiebok.',
      'Cancelled shares are struck from the share register as soon as the reduction is registered (ABL 20:21).',
    ))
    // The repayment is reported to Skatteverket (KU31 or KU32), which Accounted does not do yet.
    if (input.purpose === 'aterbetalning') warnings.push(repaymentReportingWarning(input.share_count))
  }
  const source = input.kind === 'fondemission' ? input.source_account ?? '2091' : null
  const target = input.kind === 'minskning' && input.purpose ? minskningTargetAccount(input.purpose) : null

  // Every allotment must fit the aktiebok before anything is written.
  const approvedOn = input.kind === 'nyemission' && input.decided_by === 'styrelse' ? input.stamma_approved_on ?? null : null
  const allottedOn = input.allotted_on ?? (approvedOn && approvedOn > input.decided_on ? approvedOn : input.decided_on)
  if (approvedOn && allotments.length > 0 && allottedOn < approvedOn && approvedOn > input.decided_on) {
    return { ok: false, code: 'CAPITAL_BOARD_APPROVAL_MISSING', messageSv: `Aktierna kan inte föras in i aktieboken före stämmans godkännande ${approvedOn} (13 kap. 32 § ABL).` }
  }
  const priceTotal = (count: number) => multiplyOre(input.price_per_share ?? 0, count)
  for (const a of allotments) {
    const check = await registerShareEvent(
      ctx,
      { kind: 'nyemission', event_date: allottedOn, share_class_id: input.share_class_id ?? null, to_party_id: a.party_id ?? null, to_name: a.name ?? null, to_kind: a.kind ?? null, to_org_number: a.org_number ?? null, share_count: a.share_count, price_total: priceTotal(a.share_count), decision_id: input.decision_id ?? null },
      { dryRun: true },
    )
    if (!check.ok) return check
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        kind: input.kind,
        kind_label: CAPITAL_CHANGE_LABELS_SV[input.kind],
        decided_on: input.decided_on,
        decided_by: input.decided_by,
        share_count: input.share_count,
        share_capital_amount: capital,
        premium_amount: premium,
        premium_bound_amount: premiumBound,
        source_account: source,
        target_account: target,
        allotments: allotments.map((a) => ({ party_id: a.party_id ?? null, name: a.name ?? null, share_count: a.share_count })),
        allotted_on: allotments.length > 0 ? allottedOn : null,
        stamma_approved_on: approvedOn,
        deadlines: deadlineDrafts('preview', input.kind, input.decided_on).map((d) => ({ title: d.title, due_on: d.dueOn })),
        warnings: warnings.map((w) => w.message_sv),
      },
    }
  }

  const created: Allotment[] = []
  for (const a of allotments) {
    const outcome = await registerShareEvent(
      ctx,
      { kind: 'nyemission', event_date: allottedOn, share_class_id: input.share_class_id ?? null, to_party_id: a.party_id ?? null, to_name: a.name ?? null, to_kind: a.kind ?? null, to_org_number: a.org_number ?? null, share_count: a.share_count, price_total: priceTotal(a.share_count), decision_id: input.decision_id ?? null, created_via: ctx.pendingOperationId ? 'mcp' : 'app' },
      { dryRun: false },
    )
    if (!outcome.ok || outcome.dryRun) {
      return outcome.ok ? { ok: false, code: 'UNKNOWN_ERROR' } : { ...outcome, details: { ...(outcome.details ?? {}), entered: created.map((c) => c.share_register_event_id) } }
    }
    created.push({ party_id: outcome.data.to_party_id, share_count: a.share_count, amount: priceTotal(a.share_count), share_register_event_id: outcome.data.share_register_event_id })
  }

  const { data, error } = await ctx.supabase
    .from('capital_changes')
    .insert({
      company_id: ctx.companyId,
      kind: input.kind,
      decided_on: input.decided_on,
      decided_by: input.decided_by,
      decision_id: input.decision_id ?? null,
      document_id: input.document_id ?? null,
      share_class_id: input.share_class_id ?? null,
      share_count: input.share_count,
      share_capital_amount: capital,
      price_per_share: input.kind === 'nyemission' ? input.price_per_share : null,
      premium_amount: premium,
      premium_bound_amount: premiumBound,
      subscription_start: input.subscription_start ?? null,
      subscription_end: input.subscription_end ?? null,
      source_account: source,
      purpose: input.kind === 'minskning' ? input.purpose : null,
      target_account: target,
      allotments: created,
      stamma_approved_on: approvedOn,
      status: 'decided',
      note: input.note?.trim() || null,
      created_by: ctx.userId,
    })
    .select('id')
    .single()
  if (error) throw new Error(`capital_changes insert failed: ${error.message}`)
  const id = (data as { id: string }).id
  for (const draft of deadlineDrafts(id, input.kind, input.decided_on)) await upsertCapitalDeadline(ctx, draft)
  return {
    ok: true,
    data: {
      capital_change_id: id,
      kind: input.kind,
      share_capital_amount: capital,
      premium_amount: premium,
      premium_bound_amount: premiumBound,
      share_register_event_ids: created.map((c) => c.share_register_event_id).filter((x): x is string => Boolean(x)),
    },
    created: true,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

export interface BookCapitalChangeInput {
  capital_change_id: string
  step: CapitalStep
  /** The day the money came in, or the registration day. */
  date: string
  bank_account?: string | null
}

export interface CapitalChangeBooked {
  capital_change_id: string
  step: CapitalStep
  journal_entry_id: string
  status: CapitalChangeStatus
}

export async function bookCapitalChange(
  ctx: OperationContext,
  input: BookCapitalChangeInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<CapitalChangeBooked>> {
  const loaded = await loadCapitalChange(ctx, input.capital_change_id)
  if (!loaded) return { ok: false, code: 'CAPITAL_CHANGE_NOT_FOUND' }
  const unposted = unpostedStep(loaded, await unpostedEntries(ctx.supabase, ctx.companyId, [loaded.payment_entry_id, loaded.registration_entry_id]))
  if (unposted) {
    const why = await releaseUnpostedStep(
      ctx,
      {
        table: 'capital_changes',
        id: loaded.id,
        draftId: unposted.draftId,
        updatedAt: loaded.updated_at,
        vouchers: () => unnamedSteps(ctx, loaded, unposted.step),
        takeBack: () => takeStepBack(ctx, loaded.id, unposted.step, unposted.draftId).eq('updated_at', loaded.updated_at).select('id'),
      },
      dryRun,
    )
    if (why) return stepRefusal(stepName(unposted.step), why)
  }
  const change = unposted ? withoutStep(loaded, unposted.step) : loaded
  if (change.status !== 'decided') return { ok: false, code: 'CAPITAL_CHANGE_STATUS_INVALID', details: { status: change.status } }
  if (input.date > todayIsoStockholm()) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Datumet kan inte ligga i framtiden.' }
  if (input.date < change.decided_on) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Datumet kan inte ligga före beslutet.' }
  const bank = input.bank_account ?? (await resolvePrimaryBankAccount(ctx.supabase, ctx.companyId, ctx.log))
  if (!/^19\d\d$/.test(bank)) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange ett bankkonto (19xx).' }

  let lines: CapitalLine[]
  if (input.step === 'payment') {
    if (change.kind !== 'nyemission') return { ok: false, code: 'CAPITAL_CHANGE_STATUS_INVALID', messageSv: 'Bara en nyemission betalas in.' }
    if (change.payment_entry_id) return { ok: false, code: 'CAPITAL_CHANGE_STATUS_INVALID', messageSv: 'Inbetalningen är redan bokförd.' }
    lines = nyemissionPaymentLines(bank, change.share_capital_amount, change.premium_amount, change.premium_bound_amount)
  } else {
    // Full payment comes before registration (ABL 13:28).
    if (change.kind === 'nyemission' && !change.payment_entry_id) return { ok: false, code: 'CAPITAL_CHANGE_NOT_PAID' }
    lines =
      change.kind === 'nyemission'
        ? nyemissionRegistrationLines(change.share_capital_amount)
        : change.kind === 'fondemission'
          ? fondemissionLines(change.source_account ?? '2091', change.share_capital_amount)
          : minskningLines(change.target_account ?? '2091', change.share_capital_amount)
  }

  if (unposted?.step !== input.step) {
    const vouchers = await unnamedSteps(ctx, change, input.step)
    if (vouchers.length > 0) return stepInLedger(stepName(input.step), vouchers)
  }

  // A registered minskning för återbetalning is paid to the holders and reported to Skatteverket, which Accounted does not do yet.
  const repayment = input.step === 'registration' && change.kind === 'minskning' && change.purpose === 'aterbetalning'
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        capital_change_id: change.id,
        kind: change.kind,
        step: input.step,
        entry_date: input.date,
        lines: lines.map((l) => ({ account_number: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
        warnings: repayment ? [repaymentReportingSv(change.share_count)] : [],
      },
    }
  }

  // Claim the step before posting, so two approvals racing each other cannot both post (as dividends do).
  const entryColumn = input.step === 'payment' ? 'payment_entry_id' : 'registration_entry_id'
  const claim = await ctx.supabase
    .from('capital_changes')
    .update({ booking_claim: input.step })
    .eq('company_id', ctx.companyId)
    .eq('id', change.id)
    .eq('status', 'decided')
    .is('booking_claim', null)
    .is(entryColumn, null)
    .select('updated_at')
  if (!wroteRow('capital_changes', claim)) {
    return { ok: false, code: 'CAPITAL_CHANGE_STATUS_INVALID', messageSv: 'Kapitaländringen bokförs redan, eller är redan bokförd.' }
  }
  const claimedAt = (claim.data as Array<{ updated_at: string }>)[0]!.updated_at
  const entry = await postStep(ctx, {
    table: 'capital_changes',
    id: change.id,
    entry: {
      entryDate: input.date,
      description: input.step === 'payment' ? stepText(change, 'payment') : `${stepText(change, 'registration')} ${input.date}`,
      lines,
      category: null,
    },
    // Named in the state the change has when the step is done.
    name: (draftId) =>
      (input.step === 'payment'
        ? ctx.supabase.from('capital_changes').update({ payment_entry_id: draftId, booking_claim: null })
        : ctx.supabase.from('capital_changes').update({ registration_entry_id: draftId, registered_on: input.date, status: 'registered', booking_claim: null })
      )
        .eq('company_id', ctx.companyId)
        .eq('id', change.id)
        .eq('booking_claim', input.step)
        .eq('updated_at', claimedAt)
        .select('id'),
    takeBack: (draftId) => {
      const back = takeStepBack(ctx, change.id, input.step, draftId)
      return (draftId === null ? back.eq('updated_at', claimedAt) : back).select('id')
    },
  })
  if (!entry) return { ok: false, code: 'CAPITAL_STEP_IN_PROGRESS' }
  if (input.step === 'registration') await completeCapitalDeadlines(ctx, `bolaget:capital:${change.id}:registration`)
  return {
    ok: true,
    data: { capital_change_id: change.id, step: input.step, journal_entry_id: entry.id, status: input.step === 'registration' ? 'registered' : 'decided' },
    ...(repayment ? { warnings: [repaymentReportingWarning(change.share_count)] } : {}),
  }
}
