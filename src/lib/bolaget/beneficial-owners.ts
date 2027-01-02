/**
 * Verkliga huvudmän (LRVH 2017:631), derived from the aktiebok.
 *
 * The proposal: every natural person holding MORE than 25 % of the votes
 * (LRVH 1:3); a company holding more than 25 % is listed for the person to
 * investigate who controls it (indirect ownership), never turned into a
 * person by us. Close family holdings counted together (1:5) and control by
 * agreement (1:3-4) are questions only the company can answer: the person
 * confirms them, and the confirmation is the LRVH 2:1 record (date, basis,
 * conclusion, who), kept append-only. A confirmed set that differs from the
 * one before raises a deadline to file the change with Bolagsverket "utan
 * dröjsmål" (2:3) through its e-service (there is no API).
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createServiceClient } from '@/lib/supabase/server'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { hasLegalForm } from '@/lib/parties/ledger-key'
import { ownExtent, type BoGround } from './beneficial-owner-grounds'
import { bolagetFailure } from './errors'
import { activeOn, dayBefore, existingPartyId } from './roles'
import { loadShareRegisterData, type ShareRegisterData } from './share-register'
import { checkPartyRef, createRegisterParty, loadRegisterParties, personNameWords } from './people'
import { replayShareRegister, summarizeHoldings, type HoldingsSummary } from './register-state'
import type { CompanyRole, RegisterParty } from './types'

/** Bolagsverket's e-service for verkliga huvudmän (not on verksamt.se). */
export const BENEFICIAL_OWNER_FILING_URL = 'https://bolagsverket.se/sjalvservice/etjanster/verklighuvudman/anmalverklighuvudman.3083.html'

export const BO_CONTROL_KINDS = ['votes', 'indirect', 'agreement', 'board_appointment', 'other'] as const
export type BoControlKind = (typeof BO_CONTROL_KINDS)[number]

export interface BoCandidate {
  party_id: string
  name: string
  kind: 'person' | 'company'
  votes_pct: number
  capital_pct: number
  /** A sentence for the record: "60 % av rösterna och 60 % av kapitalet genom eget ägande." */
  extent: string
}

export interface BoProposal {
  as_of: string
  /** Natural persons with more than 25 % of the votes. */
  owners: BoCandidate[]
  /** Companies with more than 25 % of the votes: who controls them must be found out. */
  indirect: BoCandidate[]
  /**
   * companies_to_investigate: no person holds more than 25 %, but a company
   * does. Whoever controls that company is a verklig huvudman (LRVH 1:4
   * second paragraph), so the aktiebok alone never says there is none.
   */
  conclusion: 'owners_identified' | 'companies_to_investigate' | 'no_beneficial_owner'
}

/** The proposal from the holdings on a date. Pure. */
export function proposeBeneficialOwners(summary: HoldingsSummary, parties: ReadonlyMap<string, RegisterParty>, asOf: string): BoProposal {
  const owners: BoCandidate[] = []
  const indirect: BoCandidate[] = []
  for (const h of summary.holders) {
    // More than a quarter, compared exactly: 25,00 % is not enough.
    if (!(summary.total_votes > 0 && h.votes * 4 > summary.total_votes)) continue
    const party = parties.get(h.party_id)
    const candidate: BoCandidate = {
      party_id: h.party_id,
      name: party?.name ?? 'Okänd',
      kind: party?.kind ?? 'person',
      votes_pct: h.votes_pct,
      capital_pct: h.capital_pct,
      extent: ownExtent(h),
    }
    if (candidate.kind === 'company') indirect.push(candidate)
    else owners.push(candidate)
  }
  const conclusion = owners.length > 0 ? 'owners_identified' : indirect.length > 0 ? 'companies_to_investigate' : 'no_beneficial_owner'
  return { as_of: asOf, owners, indirect, conclusion }
}

/** What share_classes_note_change enters in the aktiebok when the votes per share of a class change (pinned in bolaget-registers.pg.test.ts). */
const VOTES_CHANGED_NOTE = 'röstvärdet ändrat'

/** Every holder with their share of the votes, not rounded to a percentage: one share decides whether someone holds more than a quarter. */
function votesByHolder(summary: HoldingsSummary): string {
  return summary.holders.map((h) => `${h.party_id} ${(h.votes / summary.total_votes).toFixed(12)}`).sort().join()
}

/**
 * Whether the votes in the aktiebok are divided otherwise than when the
 * assessment was made: the entries made by then, as of the day assessed. Every
 * holder counts, not only those above 25 %: a relative or a company with less
 * can be what an assessment rests on. A class keeps only its votes per share
 * of today, so a change to them is read from its note: one entered after the
 * assessment, or dated after the day assessed when that lies further back.
 */
function votesChangedSince(assessment: Pick<BoAssessment, 'assessed_on' | 'created_at'>, register: ShareRegisterData): boolean {
  const madeAt = Date.parse(assessment.created_at)
  const known = register.events.filter((e) => Date.parse(e.created_at) <= madeAt)
  const then = summarizeHoldings(replayShareRegister(known, assessment.assessed_on, { notes: 'collect' }).ranges, register.classes)
  return (
    votesByHolder(then) !== votesByHolder(register.summary) ||
    register.events.some(
      (e) =>
        e.kind === 'anteckning' &&
        e.event_date <= register.as_of &&
        (Date.parse(e.created_at) > madeAt || e.event_date > assessment.assessed_on) &&
        (e.note ?? '').includes(VOTES_CHANGED_NOTE),
    )
  )
}

export interface BoAssessment {
  beneficial_owner_assessment_id: string
  assessed_on: string
  basis: string
  conclusion: 'owners_identified' | 'no_beneficial_owner'
  owners: Array<{ party_id: string; name: string; extent: string | null; control: string | null; votes_pct: number | null; capital_pct: number | null }>
  family_aggregation_checked: boolean
  family_note: string | null
  control_agreements: boolean
  control_note: string | null
  changed: boolean
  /** A change that was filed: its "Anmäl verklig huvudman" reminder is marked done. */
  filed?: boolean
  created_at: string
}

export interface BoView {
  proposal: BoProposal
  /** The verkliga huvudmän confirmed and in force on as_of. */
  confirmed: Array<{
    company_role_id: string
    party_id: string
    name: string
    /** The nature and extent of the interest as the latest assessment says it, every ground together. */
    extent: string | null
    grounds: BoGround[]
    valid_from: string | null
  }>
  assessments: BoAssessment[]
  /**
   * A new assessment is due: a proposed person is not confirmed, the persons
   * in force are not the ones the latest assessment names, or a person
   * confirmed on other grounds than their own shares (through a company, with
   * relatives, by agreement) was assessed before the votes in the aktiebok
   * were divided as they are now.
   */
  differs: boolean
  /** The votes in the aktiebok are divided otherwise than at the latest assessment: what its grounds say about votes is out of date. */
  votes_changed: boolean
  /** The aktiebok holds no shares yet: there are no owners to conclude "no verklig huvudman" from. */
  register_empty: boolean
  /** The newest aktiebok entry this was read with: an assessment sends it back as expected_last_event_number. */
  last_event_number: number
  filing_url: string
}

async function loadBoRoles(ctx: OperationContext): Promise<CompanyRole[]> {
  const { data, error } = await ctx.supabase
    .from('company_roles')
    .select('id, party_id, role, valid_from, valid_to, source, decision_id, registered_at, details, created_at')
    .eq('company_id', ctx.companyId)
    .eq('role', 'verklig_huvudman')
  if (error) throw new Error(`company_roles read failed: ${error.message}`)
  return (data ?? []) as CompanyRole[]
}

export async function loadBoAssessments(ctx: OperationContext, limit = 20): Promise<BoAssessment[]> {
  const { data, error } = await ctx.supabase
    .from('beneficial_owner_assessments')
    .select('id, assessed_on, basis, conclusion, owners, family_aggregation_checked, family_note, control_agreements, control_note, changed, created_at')
    .eq('company_id', ctx.companyId)
    .order('assessed_on', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw new Error(`beneficial_owner_assessments read failed: ${error.message}`)
  return ((data ?? []) as Array<Omit<BoAssessment, 'beneficial_owner_assessment_id'> & { id: string }>).map(({ id, ...rest }) => ({
    beneficial_owner_assessment_id: id,
    ...rest,
  }))
}

/** The reminder a changed assessment files (confirmBeneficialOwners) carries this key. */
export function beneficialOwnerReminderKey(assessmentId: string): string {
  return `bolaget:verklig-huvudman:${assessmentId}`
}

/**
 * Mark the changed assessments whose reminder is done: the person filed the
 * change with Bolagsverket and said so on the deadline (or, for a company
 * set up from a formation, it was filed with the registration).
 */
export async function withFiled(ctx: OperationContext, assessments: BoAssessment[]): Promise<BoAssessment[]> {
  const keys = assessments.filter((a) => a.changed).map((a) => beneficialOwnerReminderKey(a.beneficial_owner_assessment_id))
  if (keys.length === 0) return assessments
  const { data, error } = await ctx.supabase
    .from('deadlines')
    .select('source_key')
    .eq('company_id', ctx.companyId)
    .in('source_key', keys)
    .eq('is_completed', true)
  if (error) throw new Error(`deadlines read failed: ${error.message}`)
  const done = new Set(((data ?? []) as Array<{ source_key: string }>).map((d) => d.source_key))
  return assessments.map((a) => (a.changed ? { ...a, filed: done.has(beneficialOwnerReminderKey(a.beneficial_owner_assessment_id)) } : a))
}

const lastEventNumber = ({ events }: ShareRegisterData) => events.reduce((max, e) => Math.max(max, e.event_number), 0)

/** A role cannot end before it began, so one an assessment replaced the day it began has that day as its last, though it holds on no day. */
const replacedSameDay = (r: CompanyRole, assessments: readonly BoAssessment[]) =>
  assessments.some((a) => a.beneficial_owner_assessment_id === r.details?.ended_by_assessment_id && r.valid_from !== null && a.assessed_on <= r.valid_from)

/** The proposal, the confirmed set and the record of earlier assessments. */
export async function loadBeneficialOwnerView(ctx: OperationContext, asOf: string | null = null): Promise<BoView> {
  const register = await loadShareRegisterData(ctx, asOf)
  const proposal = proposeBeneficialOwners(register.summary, register.parties, register.as_of)
  const [roles, assessments] = await Promise.all([loadBoRoles(ctx), loadBoAssessments(ctx)])
  const active = roles.filter((r) => activeOn(r, register.as_of) && !replacedSameDay(r, assessments))
  const names = await loadRegisterParties(ctx.companyId, active.map((r) => r.party_id))
  const latest = assessments.find((a) => a.assessed_on <= register.as_of)
  const confirmed = active.map((r) => {
    // The role keeps the words of the assessment that began it; a later one can say something else about the same person.
    const grounds = (latest?.owners ?? []).filter((o) => o.party_id === r.party_id).map((o) => ({ control: o.control ?? null, extent: o.extent ?? null }))
    const extent = grounds.flatMap((g) => g.extent ?? []).join(' ')
    return {
      company_role_id: r.id,
      party_id: r.party_id,
      name: names.get(r.party_id)?.name ?? 'Okänd',
      extent: extent || (typeof r.details?.extent === 'string' ? (r.details.extent as string) : null),
      grounds,
      valid_from: r.valid_from,
    }
  })
  const proposed = new Set(proposal.owners.map((o) => o.party_id))
  const current = new Set(confirmed.map((c) => c.party_id))
  // The aktiebok cannot name a person who controls the company through another
  // company, so confirming one is no difference. It stands while the votes
  // are divided as they were at the latest assessment, also for somebody who
  // has more than a quarter of their own beside it. A role ended or never
  // written since leaves other persons in force than that assessment names.
  const assessed = new Set(latest?.owners.map((o) => o.party_id))
  const beyondProposal = confirmed.some((c) => !proposed.has(c.party_id) || c.grounds.some((g) => g.control !== 'votes'))
  const votesChanged = latest !== undefined && votesChangedSince(latest, register)
  const differs =
    [...proposed].some((id) => !current.has(id)) ||
    assessed.size !== current.size ||
    [...assessed].some((id) => !current.has(id)) ||
    (beyondProposal && votesChanged) ||
    (assessments.length === 0 && register.summary.total_shares > 0)
  return {
    proposal,
    confirmed,
    assessments: await withFiled(ctx, assessments),
    differs,
    votes_changed: votesChanged,
    register_empty: register.summary.total_shares <= 0,
    last_event_number: lastEventNumber(register),
    filing_url: BENEFICIAL_OWNER_FILING_URL,
  }
}

export interface ConfirmBoInput {
  assessed_on: string
  conclusion: 'owners_identified' | 'no_beneficial_owner'
  /**
   * Each by party_id, or by name when the registers do not hold the person
   * yet (the one behind a holding company). is_new: the name is somebody
   * else than the register person it resembles. Somebody with two grounds
   * (own shares and a company) is given twice, and the record keeps both.
   */
  owners: Array<{ party_id?: string | null; name?: string | null; is_new?: boolean | null; extent?: string | null; control?: BoControlKind | null }>
  basis?: string | null
  family_aggregation_checked: boolean
  family_note?: string | null
  control_agreements: boolean
  control_note?: string | null
  /** The newest aktiebok entry the caller saw: with a newer one the percentages it speaks of can be out of date, and nothing is saved. */
  expected_last_event_number?: number | null
}

export interface ConfirmBoResult {
  beneficial_owner_assessment_id: string
  changed: boolean
  ended_role_ids: string[]
  added_role_ids: string[]
  deadline_source_key: string | null
  filing_url: string
}

/**
 * Record an assessment (dry-runnable): the LRVH 2:1 record, the
 * verklig_huvudman roles brought in line with it, and, when the set
 * changed, a deadline to file the change with Bolagsverket.
 */
export async function confirmBeneficialOwners(
  ctx: OperationContext,
  input: ConfirmBoInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<ConfirmBoResult>> {
  try {
    const today = todayIsoStockholm()
    if (input.assessed_on > today) return { ok: false, code: 'BOLAGET_DATES_INVALID' }
    if (input.conclusion === 'owners_identified' && input.owners.length === 0) return { ok: false, code: 'BENEFICIAL_OWNER_INVALID' }
    if (input.conclusion === 'no_beneficial_owner' && input.owners.length > 0) return { ok: false, code: 'BENEFICIAL_OWNER_INVALID' }
    for (const o of input.owners) checkPartyRef(o, 'den verkliga huvudmannen')

    const register = await loadShareRegisterData(ctx, input.assessed_on)
    const newest = lastEventNumber(register)
    if ((input.expected_last_event_number ?? newest) !== newest) {
      return {
        ok: false,
        code: 'SHARE_REGISTER_STALE',
        details: { last_event_number: newest },
        messageSv: 'Aktieboken har ändrats sedan du läste in de verkliga huvudmännen, och inget är sparat. Gå igenom dem igen innan du bekräftar.',
        messageEn: 'The share register has changed since you read the beneficial owners, and nothing was saved. Go through them again before you confirm.',
      }
    }
    // "No verklig huvudman" is concluded from the owners; with no shares in the aktiebok there are none to conclude it from.
    if (input.conclusion === 'no_beneficial_owner' && register.summary.total_shares <= 0) {
      return { ok: false, code: 'BENEFICIAL_OWNER_INVALID', messageSv: 'Det finns inga aktier i aktieboken än. Fyll i aktieboken innan bolaget bedömer att det saknar verklig huvudman.' }
    }
    const nameKey = (name: string) => personNameWords(name).join(' ')
    // A verklig huvudman is always a natural person (LRVH 1:2). A name is read as a company's before it is matched: "Anna Ek Holding AB" resembles Anna Ek.
    const isCompany = (name: string) => ({ ok: false as const, code: 'BENEFICIAL_OWNER_INVALID', messageSv: `${name} är ett företag. En verklig huvudman är alltid en fysisk person.` })
    const companies = new Set([...register.parties.values()].filter((p) => p.kind === 'company').map((p) => nameKey(p.name)))
    for (const o of input.owners) {
      if (!o.party_id && (hasLegalForm(o.name!) || companies.has(nameKey(o.name!)))) return isCompany(o.name!.trim())
    }
    const named: Array<ConfirmBoInput['owners'][number] & { party_id: string | null }> = []
    for (const o of input.owners) named.push({ ...o, party_id: o.is_new && !o.party_id ? null : await existingPartyId(ctx, o) })
    const knownIds = [...new Set(named.flatMap((o) => o.party_id ?? []))]
    const parties = await loadRegisterParties(ctx.companyId, knownIds)
    for (const id of knownIds) {
      const p = parties.get(id)
      if (!p) return { ok: false, code: 'BOLAGET_PARTY_NOT_FOUND' }
      if (p.kind !== 'person') return isCompany(p.name)
    }
    // A name that means somebody in the registers is that person, also one that only resembles theirs: said before and when it is saved.
    const matched = new Set(named.flatMap((o, i) => (o.party_id && !input.owners[i]!.party_id ? [parties.get(o.party_id)!.name] : [])))
    const warnings: OperationWarning[] = [...matched].map((name) => ({
      code: 'BOLAGET_PARTY_MATCHED_EXISTING',
      message_sv: `${name} finns redan i bolagets register och utredningen gäller den personen. Gäller det någon annan med ett liknande namn, lägg in personen som ny.`,
      message_en: `${name} is already in the company's registers and the assessment is about that person. If this is somebody else with a similar name, enter them as a new person.`,
    }))
    const roles = await loadBoRoles(ctx)
    // Somebody new is added to the registers last, when nothing above refused the assessment.
    // Each name is one person, never matched against the ones just added: a son is not his father.
    const created = new Map<string, string>()
    for (const o of dryRun ? [] : named) {
      if (o.party_id) continue
      const key = nameKey(o.name!)
      o.party_id = created.get(key) ?? (await createRegisterParty(ctx, { name: o.name }))
      created.set(key, o.party_id)
    }
    const holderById = new Map(register.summary.holders.map((h) => [h.party_id, h]))
    const proposal = proposeBeneficialOwners(register.summary, register.parties, register.as_of)
    const extentDefault = new Map(proposal.owners.map((o) => [o.party_id, o.extent]))
    /** The aktiebok's words are about own shares: of somebody given with two grounds they say nothing about the other one. */
    const fromAktiebok = (o: (typeof named)[number]) =>
      (o.control ?? 'votes') === 'votes' || named.filter((n) => n.party_id === o.party_id).length === 1 ? extentDefault.get(o.party_id ?? '') : undefined
    const owners = named.map((o) => {
      const h = o.party_id ? holderById.get(o.party_id) : undefined
      return {
        party_id: o.party_id,
        name: (o.party_id && parties.get(o.party_id)?.name) || o.name!.trim(),
        extent: o.extent?.trim() || fromAktiebok(o) || null,
        control: o.control ?? (h ? 'votes' : 'other'),
        votes_pct: h?.votes_pct ?? null,
        capital_pct: h?.capital_pct ?? null,
      }
    })
    // One role per person, with the first ground given; the assessment holds them all.
    const keys = owners.map((o) => o.party_id ?? nameKey(o.name))
    const persons = owners.filter((_, i) => keys.indexOf(keys[i]!) === i)

    const activeRoles = roles.filter((r) => r.valid_to === null)
    const before = new Set(activeRoles.map((r) => r.party_id))
    const after = new Set(owners.map((o) => o.party_id))
    const toEnd = activeRoles.filter((r) => !after.has(r.party_id))
    const toAdd = persons.filter((o) => o.party_id === null || !before.has(o.party_id))
    const changed = toEnd.length > 0 || toAdd.length > 0
    const basis = input.basis?.trim() || `Aktieboken per ${input.assessed_on}`

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          assessed_on: input.assessed_on,
          conclusion: input.conclusion,
          basis,
          owners: owners.map((o) => ({ party_id: o.party_id, name: o.name, control: o.control, extent: o.extent })),
          family_aggregation_checked: input.family_aggregation_checked,
          control_agreements: input.control_agreements,
          ends: toEnd.map((r) => r.party_id),
          adds: toAdd.map((o) => o.party_id ?? o.name),
          changed,
          files_with_bolagsverket: changed,
          // Send back as expected_last_event_number with the assessment itself.
          last_event_number: newest,
          warnings: warnings.map((w) => w.message_sv),
          warning_codes: warnings.map((w) => w.code),
        },
      }
    }

    const { data: assessment, error } = await ctx.supabase
      .from('beneficial_owner_assessments')
      .insert({
        company_id: ctx.companyId,
        assessed_on: input.assessed_on,
        basis,
        conclusion: input.conclusion,
        owners,
        family_aggregation_checked: input.family_aggregation_checked,
        family_note: input.family_note?.trim() || null,
        control_agreements: input.control_agreements,
        control_note: input.control_note?.trim() || null,
        changed,
        assessed_by: ctx.userId,
      })
      .select('id')
      .single()
    if (error) throw new Error(`beneficial_owner_assessments insert failed: ${error.message}`)
    const assessmentId = (assessment as { id: string }).id

    const endedIds: string[] = []
    for (const r of toEnd) {
      const end = r.valid_from && r.valid_from >= input.assessed_on ? r.valid_from : dayBefore(input.assessed_on)
      const { error: endError } = await ctx.supabase
        .from('company_roles')
        .update({ valid_to: end, details: { ...(r.details ?? {}), ended_by_assessment_id: assessmentId } })
        .eq('company_id', ctx.companyId)
        .eq('id', r.id)
        .is('valid_to', null)
      if (endError) throw new Error(`company_roles update failed: ${endError.message}`)
      endedIds.push(r.id)
    }
    const addedIds: string[] = []
    for (const o of toAdd) {
      const { data: inserted, error: insertError } = await ctx.supabase
        .from('company_roles')
        .insert({
          company_id: ctx.companyId,
          party_id: o.party_id,
          role: 'verklig_huvudman',
          valid_from: input.assessed_on,
          source: 'person',
          details: { extent: o.extent, control: o.control, votes_pct: o.votes_pct, capital_pct: o.capital_pct, assessment_id: assessmentId },
          created_by: ctx.userId,
        })
        .select('id')
        .single()
      if (insertError) throw new Error(`company_roles insert failed: ${insertError.message}`)
      addedIds.push((inserted as { id: string }).id)
    }

    let sourceKey: string | null = null
    if (changed) {
      sourceKey = beneficialOwnerReminderKey(assessmentId)
      const due = input.assessed_on < today ? today : input.assessed_on
      const { error: deadlineError } = await createServiceClient().from('deadlines').insert({
        company_id: ctx.companyId,
        user_id: null,
        title: 'Anmäl verklig huvudman till Bolagsverket',
        due_date: due,
        deadline_type: 'other',
        priority: 'important',
        is_completed: false,
        source: 'system',
        status: 'action_needed',
        status_changed_at: new Date().toISOString(),
        notes:
          `Uppgifterna om verkliga huvudmän ändrades vid utredningen ${input.assessed_on}. ` +
          `Ändringen ska anmälas till Bolagsverket utan dröjsmål (2 kap. 3 § lagen om registrering av verkliga huvudmän). ` +
          `En behörig företrädare anmäler i Bolagsverkets e-tjänst: ${BENEFICIAL_OWNER_FILING_URL}`,
        is_auto_generated: true,
        reminder_offsets: [7, 1, 0],
        source_key: sourceKey,
      })
      // The record stands without the reminder: log, do not fail.
      if (deadlineError) ctx.log.warn('[bolaget] beneficial owner deadline insert failed', { companyId: ctx.companyId, error: deadlineError.message })
    }

    return {
      ok: true,
      data: {
        beneficial_owner_assessment_id: assessmentId,
        changed,
        ended_role_ids: endedIds,
        added_role_ids: addedIds,
        deadline_source_key: sourceKey,
        filing_url: BENEFICIAL_OWNER_FILING_URL,
      },
      created: true,
      ...(warnings.length > 0 && { warnings }),
    }
  } catch (error) {
    return bolagetFailure(error)
  }
}
