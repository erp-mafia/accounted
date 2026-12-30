/**
 * The one approval after registration: turn a formation into an Accounted
 * company, set up as the formation's answers say.
 *
 * Steps, in order, each recorded in `company_formations.setup_state` when
 * it has run, so a retry after a failure continues where it stopped and
 * never writes anything twice. A step that stopped before it was recorded
 * asks the registers what it had written. Only one run at a time may make
 * the company (claimCompany).
 *   company      the company, its first räkenskapsår from registration day,
 *                chart of accounts, settings (createCompanyCore, the path
 *                onboarding, MCP and v1 share)
 *   people       the register's people, with their personnummer sealed
 *   aktiebok     one 'bildande' entry per founder, dated the deed date
 *   roles        board, deputies, chair, VD, auditor from registration day
 *   signatory    the signatory rule (firmateckning)
 *   owners       the beneficial-owner assessment
 *   voucher      the share capital on registration day, booked as the
 *                repository's own share_capital_deposit template says; named
 *                here while a draft and only then posted (lib/bolaget/capital/
 *                steps.ts), so a retry never posts it a second time
 *   documents    the founding documents archived as the company's documents
 * The Bolaget register writes go through the register services themselves
 * (lib/bolaget), the voucher through the capital posting path and the
 * engine, so every rule those enforce applies here too.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import { createCompanyCore } from '@/lib/company/create-company'
import { planCompanySetup } from '@/lib/company/onboarding-input'
import { registryAnswer } from '@/lib/company/registry-snapshot'
import { setActiveCompany } from '@/lib/company/context'
import { writeCompanySettings } from '@/lib/company/settings-writer'
import type { CompanyLookupResult } from '@/lib/company-lookup/types'
import { completeShareRegisterSetup, loadShareEvents, registerShareEvent } from '@/lib/bolaget/share-register'
import { voidedEventIds } from '@/lib/bolaget/register-state'
import { addCompanyRole, setSignatoryRule } from '@/lib/bolaget/roles'
import { confirmBeneficialOwners } from '@/lib/bolaget/beneficial-owners'
import { ensureRegisterParty, savePersonPrivate } from '@/lib/bolaget/people'
import type { CompanyRoleKind } from '@/lib/bolaget/types'
import { entryStates, postNamedDraft, postStep, unnamedVouchers } from '@/lib/bolaget/capital/steps'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { orgNumberKey } from '@/lib/invariants/org-number'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { multiplyOre, roundOre } from '@/lib/money'
import { codedRefusal } from '@/lib/errors/refusal'
import type { OperationContext } from '@/lib/operations/types'
import { type FormationAnswers, type FormationParty, type RoleKey, founders, primaryName, quotaValue } from './answers'
import { buildFormationDocument } from './documents'
import { signatoryRuleText } from './documents/signatory'
import { shareholderAgreementEnabled } from './flags'
import { firstFiscalYear } from './fiscal-year'
import { beneficialOwners, blockingIssues, isValidOrgNumber } from './rules'
import { type FormationRow, getFormation, openAnswers, parseStoredAnswers } from './store'

export interface SetupInput {
  orgNumber: string
  /** The registered name, as Bolagsverket registered it (one of the proposals, usually the first). */
  companyName: string
  /** ISO date Bolagsverket registered the company. */
  registrationDate: string
  /** The founders confirm the beneficial owners match what they reported. */
  beneficialOwnersConfirmed: boolean
  /**
   * The register's answer about the number, when the door has asked for it on
   * the server (the MCP door does, for its preview); null when it gave none.
   * Left out, the setup asks. Never what a client sent.
   */
  lookup?: CompanyLookupResult | null
}

export interface SetupState {
  /** When the run that is making the company took it on; gone once the company is recorded. */
  companyClaimedAt?: string
  companyId?: string
  parties?: Record<string, string>
  capitalSettings?: boolean
  aktiebok?: boolean
  roles?: boolean
  signatory?: boolean
  owners?: boolean
  voucher?: string
  documents?: Record<string, string>
}

export interface SetupResult {
  companyId: string
  state: SetupState
}

const ROLE_MAP: Record<RoleKey, CompanyRoleKind> = {
  ledamot: 'styrelseledamot',
  suppleant: 'styrelsesuppleant',
  ordforande: 'styrelseordforande',
  vd: 'vd',
}

/** The founding documents archived as the company's own documents. */
const ARCHIVED: readonly string[] = ['bolagsordning', 'stiftelseurkund', 'styrelseprotokoll', 'aktiebok', 'aktieagaravtal']

function isIsoDate(value: string): boolean {
  return isSaneDateString(value)
}

/** Another setup of the same formation that made a company of its own: its voucher is not this company's. */
const otherCompany = () => codedRefusal('FORMATION_SETUP_FAILED', 'Another setup of this formation set up a different company; this one stops.')

/** The voucher the formation names now, and the company it is for. */
async function storedVoucher(service: SupabaseClient, formation: FormationRow): Promise<{ voucher: string | null; companyId: unknown }> {
  const stored = (await getFormation(service, formation.user_id, formation.id))?.setup_state
  return { voucher: typeof stored?.voucher === 'string' ? stored.voucher : null, companyId: stored?.companyId }
}

/**
 * Records the steps that have run. The whole state is written, but never over
 * a voucher another run named since this one read it: that name is taken in,
 * when it is for this run's company.
 */
async function saveState(service: SupabaseClient, formation: FormationRow, state: SetupState, extra: Record<string, unknown> = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const write = service
      .from('company_formations')
      .update({ setup_state: state, ...extra })
      .eq('id', formation.id)
      .eq('user_id', formation.user_id)
    const { data, error } = await (state.voucher ? write.eq('setup_state->>voucher', state.voucher) : write.is('setup_state->>voucher', null)).select('id')
    if (error) throw error
    if ((data ?? []).length > 0) return
    const stored = await storedVoucher(service, formation)
    if (stored.voucher && stored.companyId !== state.companyId) throw otherCompany()
    state.voucher = stored.voucher ?? undefined
  }
  throw codedRefusal('FORMATION_SETUP_FAILED', 'The setup state changed under this run each time it was written.')
}

/** Longer than any request may run (the MCP door's 800 s), so it never lapses under a run that is still going. */
const COMPANY_CLAIM_MS = 15 * 60_000

const running = () => codedRefusal('FORMATION_SETUP_RUNNING', 'Another setup of this formation is making the company.')

/**
 * Takes on the making of the company, one run at a time: a founder whose
 * connection drops, or whose AI client stops waiting, starts the setup again
 * while the first run goes on, and two runs made two companies. Returns what
 * the row then holds until recordCompany or releaseCompany.
 */
async function claimCompany(service: SupabaseClient, formation: FormationRow, state: SetupState): Promise<string> {
  const held = state.companyClaimedAt ?? null
  if (held && Date.now() - Date.parse(held) < COMPANY_CLAIM_MS) throw running()
  const claim = new Date().toISOString()
  const write = service
    .from('company_formations')
    .update({ setup_state: { ...state, companyClaimedAt: claim } })
    .eq('id', formation.id)
    .eq('user_id', formation.user_id)
    .is('company_id', null)
  const { data, error } = await (held ? write.eq('setup_state->>companyClaimedAt', held) : write.is('setup_state->>companyClaimedAt', null)).select('id')
  if (error) throw error
  if ((data ?? []).length === 0) throw running()
  return claim
}

/** Writes the state, and the company when one was made, while the claim is still this run's; false when it is not. */
async function endClaim(service: SupabaseClient, formation: FormationRow, claim: string, state: SetupState, companyId: string | null): Promise<boolean> {
  const { data, error } = await service
    .from('company_formations')
    .update({ setup_state: state, company_id: companyId })
    .eq('id', formation.id)
    .eq('user_id', formation.user_id)
    .eq('setup_state->>companyClaimedAt', claim)
    .select('id')
  if (error) throw error
  return (data ?? []).length > 0
}

/** Names the company in the formation. Tried again on a failure: a company it does not name would be made anew. */
async function recordCompany(service: SupabaseClient, formation: FormationRow, claim: string, state: SetupState, companyId: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      if (await endClaim(service, formation, claim, state, companyId)) return
      // Not the claim's row any more: an earlier attempt got through, or another run took over.
      if ((await getFormation(service, formation.user_id, formation.id))?.company_id === companyId) return
    } catch (err) {
      if (attempt >= 3) throw err
      continue
    }
    throw otherCompany()
  }
}

function unwrap<T>(outcome: { ok: true; data?: T } | { ok: false; code: string }, step: string): T {
  if (!outcome.ok) throw codedRefusal(outcome.code || 'FORMATION_SETUP_FAILED', `Formation setup step ${step} was refused: ${outcome.code}`)
  if (!('data' in outcome) || outcome.data === undefined) throw codedRefusal('FORMATION_SETUP_FAILED', `Formation setup step ${step} returned no data`)
  return outcome.data
}

const VOUCHER_TEXT = 'Aktiekapital vid bolagets bildande'

/** Whether the audit log shows a verifikat deleted while it was a draft, as delete_last_voucher records it. */
async function deletedWhileDraft(service: SupabaseClient, companyId: string, entryId: string): Promise<boolean> {
  const { data, error } = await service
    .from('audit_log')
    .select('old_state')
    .eq('company_id', companyId)
    .eq('table_name', 'journal_entries')
    .eq('record_id', entryId)
    .eq('action', 'DELETE')
  if (error) throw new Error(`audit_log read failed: ${error.message}`)
  const states = (data ?? []).map((r) => (r as { old_state: { status?: unknown } | null }).old_state?.status)
  return states.length > 0 && states.every((status) => status === 'draft')
}

/**
 * The share capital voucher, posted once. Its draft is named in the setup
 * state before it is posted, so a run that stopped halfway, whichever answer
 * was lost, left either a posted voucher, a draft this run posts, or a
 * cancelled one in its place. A posted voucher the state does not name (left
 * by the code before this) is never booked beside.
 */
async function shareCapitalVoucher(ctx: OperationContext, service: SupabaseClient, formation: FormationRow, state: SetupState, amount: number, reg: string): Promise<string> {
  // The repository's own definition of the entry (booking template share_capital_deposit).
  const template = getTemplateById('share_capital_deposit')
  if (!template?.debit_account || !template.credit_account) throw new Error('booking template share_capital_deposit is missing')
  const credit = template.credit_account
  const formations = () => service.from('company_formations')
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = await storedVoucher(service, formation)
    if (stored.companyId !== ctx.companyId) throw otherCompany()
    const draftId = stored.voucher
    const entry = draftId ? (await entryStates(ctx.supabase, ctx.companyId, [draftId])).get(draftId) : undefined
    // A draft deleted by hand (delete_last_voucher) posted nothing: booked anew. One reversed, or deleted once it was
    // posted or with nothing to tell which, was booked as far as setup goes and is never booked again here.
    const deletedDraft = draftId !== null && !entry && (await deletedWhileDraft(service, ctx.companyId, draftId))
    if (draftId && !deletedDraft && (!entry || entry.status === 'posted' || entry.status === 'reversed')) return draftId
    if (draftId && entry?.status === 'draft') return (await postNamedDraft(ctx, draftId, { table: 'company_formations', rowId: formation.id })).id
    // Named none, or one never posted that is cancelled for good.
    if (draftId && !deletedDraft && entry?.status !== 'cancelled') throw codedRefusal('FORMATION_SETUP_FAILED', `The share capital voucher ${draftId} is ${entry?.status ?? 'missing'}.`)
    const left = await unnamedVouchers(ctx, {
      account: credit,
      side: 'credit',
      isLike: (v) => v.description === VOUCHER_TEXT && roundOre(v.amount) === amount,
      // The name as it stands now: another run may have named and posted its voucher since this one read it.
      named: async () => {
        const now = (await getFormation(service, formation.user_id, formation.id))?.setup_state?.voucher
        return new Set([draftId, now].filter((id): id is string => typeof id === 'string'))
      },
    })
    if (left.length > 0) throw codedRefusal('CAPITAL_VOUCHER_UNLINKED', `The share capital seems to be booked already, in ${left.join(', ')}, with no link to this formation.`)
    const withVoucher = (voucher: string | null) => {
      const { voucher: _old, ...rest } = state
      return voucher === null ? rest : { ...rest, voucher }
    }
    const posted = await postStep(ctx, {
      table: 'company_formations',
      id: formation.id,
      entry: {
        entryDate: reg,
        description: VOUCHER_TEXT,
        lines: [
          { account_number: template.debit_account, debit_amount: amount, credit_amount: 0, line_description: 'Inbetalt aktiekapital' },
          { account_number: credit, debit_amount: 0, credit_amount: amount, line_description: 'Aktiekapital' },
        ],
        category: null,
      },
      // Only while the state names what this run read: another run's draft is never replaced.
      name: (id) => {
        // And only while the formation is this run's company: another setup may have made one of its own meanwhile.
        const write = formations().update({ setup_state: withVoucher(id) }).eq('id', formation.id).eq('user_id', formation.user_id).eq('company_id', ctx.companyId)
        return (draftId ? write.eq('setup_state->>voucher', draftId) : write.is('setup_state->>voucher', null)).select('id')
      },
      // Only a draft cancelled for good gives its name up: one posted after all keeps it.
      takeBack: async (id) => {
        if (id === null || (await entryStates(ctx.supabase, ctx.companyId, [id])).get(id)?.status !== 'cancelled') return { data: [], error: null }
        return formations().update({ setup_state: withVoucher(null) }).eq('id', formation.id).eq('user_id', formation.user_id).eq('setup_state->>voucher', id).select('id')
      },
    })
    if (posted) return posted.id
    // Another run named its own draft first: that one is the voucher.
  }
  throw codedRefusal('FORMATION_SETUP_FAILED', 'The share capital voucher was named by another run each time it was read.')
}

/** The registered company the founders confirm, checked before anything is written. */
export function checkSetupInput(input: SetupInput, formation: FormationRow, today: string): string | null {
  if (!isValidOrgNumber(input.orgNumber)) return 'FORMATION_ORG_NUMBER_MISMATCH'
  // When the register answered, it must be an aktiebolag that is not ceased.
  const form = input.lookup?.legalEntityType?.toLowerCase() ?? null
  if (form && form !== 'ab' && !form.startsWith('aktiebolag')) return 'FORMATION_ORG_NUMBER_MISMATCH'
  if (input.lookup?.isCeased) return 'FORMATION_ORG_NUMBER_MISMATCH'
  if (!isIsoDate(input.registrationDate) || input.registrationDate > today) return 'FORMATION_ORG_NUMBER_MISMATCH'
  // Registered after the formation was started (a day's slack for time zones).
  const started = formation.created_at.slice(0, 10)
  const slack = new Date(Date.parse(`${started}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  if (input.registrationDate < slack) return 'FORMATION_ORG_NUMBER_MISMATCH'
  if (!input.companyName.trim()) return 'FORMATION_ORG_NUMBER_MISMATCH'
  return null
}

/**
 * Inserts the company row with the user as owner. The web door runs on the
 * cookie session (ensure_user_team + create_company_with_owner, both on
 * auth.uid()); the MCP door has no session and passes the service-role
 * create_company_for_user path that gnubok_create_company uses.
 */
export type InsertCompanyRow = (companyName: string) => PromiseLike<{ data: unknown; error: unknown }>

export async function runFormationSetup(args: {
  supabase: SupabaseClient
  service: SupabaseClient
  userId: string
  formationId: string
  input: SetupInput
  log: Logger
  today: string
  /** Set by a door without a cookie session. */
  insertCompany?: InsertCompanyRow
}): Promise<SetupResult> {
  const { supabase, service, userId, log } = args
  const formation = await getFormation(service, userId, args.formationId)
  if (!formation) throw codedRefusal('FORMATION_NOT_FOUND', 'The company formation was not found.')
  if (formation.status === 'set_up' && formation.company_id) {
    return { companyId: formation.company_id, state: (formation.setup_state ?? {}) as SetupState }
  }
  const refuseMismatch = (input: SetupInput) => {
    const refusal = checkSetupInput(input, formation, args.today)
    if (refusal) throw codedRefusal(refusal, 'The organisation number or registration date does not fit this formation.')
  }
  refuseMismatch(args.input)

  const answers: FormationAnswers = openAnswers(parseStoredAnswers(formation.answers))
  const blocking = blockingIssues(answers)
  if (blocking.length > 0) throw codedRefusal('FORMATION_INCOMPLETE', `Answers still break: ${blocking.map((i) => i.code).join(', ')}`)

  // Asked last: a setup refused for what was typed costs no lookup.
  const lookup = args.input.lookup === undefined ? await registryAnswer(args.input.orgNumber) : args.input.lookup
  refuseMismatch({ ...args.input, lookup })

  const reg = args.input.registrationDate
  const deedDate = formation.deed_date && formation.deed_date <= reg ? formation.deed_date : reg
  const state: SetupState = { ...((formation.setup_state ?? {}) as SetupState) }

  // --- company -------------------------------------------------------------
  if (!state.companyId) {
    const fy = firstFiscalYear(reg, answers.fiscalYearStartMonth, answers.extendFirstYear)
    const plan = planCompanySetup({
      name: args.input.companyName.trim(),
      entity_type: 'aktiebolag',
      org_number: orgNumberKey(args.input.orgNumber) ?? undefined,
      // Skatteverket registers VAT and F-skatt after Bolagsverket; the
      // company starts without either and the settings change when
      // Skatteverket's decision arrives.
      vat_registered: false,
      f_skatt: false,
      first_fiscal_year: { start: fy.start, end: fy.end },
      address_line1: answers.address.street || undefined,
      postal_code: answers.address.postalCode || undefined,
      city: answers.address.city || undefined,
    })
    if (!plan.ok) throw codedRefusal('FORMATION_SETUP_FAILED', plan.error)
    const insertCompany: InsertCompanyRow =
      args.insertCompany ??
      (async (companyName) => {
        const { data: teamId, error: teamError } = await supabase.rpc('ensure_user_team')
        if (teamError || !teamId) throw teamError ?? new Error('ensure_user_team returned no team')
        return supabase.rpc('create_company_with_owner', { p_name: companyName, p_entity_type: 'aktiebolag', p_team_id: teamId as string })
      })
    const claim = await claimCompany(service, formation, state)
    delete state.companyClaimedAt
    try {
      const created = await createCompanyCore(
        supabase,
        { ...plan.input, askRegistry: lookup !== null },
        () => insertCompany(plan.input.companyName),
      )
      if (created.error !== undefined) throw codedRefusal('FORMATION_SETUP_FAILED', created.error)
      state.companyId = created.companyId
    } catch (err) {
      // This run is done with the company: the next try need not wait for the claim to lapse.
      await endClaim(service, formation, claim, state, null).catch((releaseError) => {
        log.warn('formation.setup: the claim on the company was not released', { error: releaseError instanceof Error ? releaseError.message : String(releaseError) })
      })
      throw err
    }
    await recordCompany(service, formation, claim, state, state.companyId)
    try {
      await setActiveCompany(supabase, userId, state.companyId)
    } catch (err) {
      log.warn('formation.setup: setActiveCompany failed', { error: err instanceof Error ? err.message : String(err) })
    }
  }
  const companyId = state.companyId
  const ctx: OperationContext = { supabase, companyId, userId, log }

  // The Bolaget registers open for this company (lib/bolaget/gate.ts); the
  // rest of Bolaget stays on its own rollout.
  {
    const { error } = await service.from('companies').update({ bolaget_registers_enabled: true }).eq('id', companyId)
    if (error) throw error
  }
  // The share capital and share count the aktiebok is reconciled against
  // (lib/bolaget/reconcile.ts).
  if (!state.capitalSettings) {
    const written = await writeCompanySettings(ctx, { aktiekapital: answers.capital.amount, antal_aktier: answers.capital.shares })
    if (!written.ok) throw codedRefusal('FORMATION_SETUP_FAILED', `company_settings share capital was not written: ${written.code}`)
    state.capitalSettings = true
    await saveState(service, formation, state)
  }

  // --- people ---------------------------------------------------------------
  const involved = answers.parties.filter((p) => p.shares > 0 || (p.type === 'person' && p.roles.length > 0))
  if (!state.parties) state.parties = {}
  for (const party of involved) {
    if (state.parties[party.id]) continue
    const partyId = await ensureRegisterParty(ctx, {
      name: party.name,
      kind: party.type === 'company' ? 'company' : 'person',
      org_number: party.type === 'company' ? orgNumberKey(party.orgNumber) : null,
    })
    // The register keeps personnummer under the BankID key (lib/bolaget/people);
    // an installation without it still gets the register, and the founder adds
    // the numbers under Bolaget later.
    if (party.type === 'person' && party.personnummer && !process.env.BANKID_ENCRYPTION_KEY) {
      log.warn('formation.setup: BANKID_ENCRYPTION_KEY is not set, register people are saved without personnummer')
    } else if (party.type === 'person' && party.personnummer) {
      const saved = await savePersonPrivate(companyId, partyId, {
        personnummer: party.personnummer,
        email: party.email || undefined,
      })
      if (!saved.ok && saved.code !== 'BOLAGET_PERSONNUMMER_TAKEN') {
        throw codedRefusal(saved.code, `Saving the personnummer of a register person failed: ${saved.code}`)
      }
    }
    state.parties[party.id] = partyId
    await saveState(service, formation, state)
  }
  const partyOf = (p: FormationParty) => state.parties![p.id]
  // Two names the register reads as one person ("Anna Berg", "Anna Maria Berg")
  // with the same role: one of them would be missing from the board. Said here,
  // before their shares are entered for good, since a role found below counts as entered.
  const seats = involved.flatMap((p) => (p.type === 'person' ? [...new Set(p.roles)].map((role) => `${partyOf(p)} ${role}`) : []))
  if (new Set(seats).size < seats.length) {
    throw codedRefusal('COMPANY_ROLE_DUPLICATE', 'Two people of the formation are one person in the register, with the same role.')
  }

  // --- aktiebok ------------------------------------------------------------
  if (!state.aktiebok) {
    const quota = quotaValue(answers)
    // Who a run that stopped here had entered: an entry can never be taken
    // out, so nobody is entered twice. Each entry names the one it follows,
    // and the register refuses it when another run has entered one since.
    const events = await loadShareEvents(ctx.supabase, companyId)
    const voided = voidedEventIds(events)
    const entered = events.filter((e) => e.kind === 'bildande' && !voided.has(e.id)).map((e) => e.to_party_id)
    let lastEntry = events.reduce((max, e) => Math.max(max, e.event_number), 0)
    for (const founder of founders(answers)) {
      const already = entered.indexOf(partyOf(founder))
      if (already >= 0) {
        entered.splice(already, 1)
        continue
      }
      const event = unwrap(
        await registerShareEvent(
          ctx,
          {
            kind: 'bildande',
            event_date: deedDate,
            // No class named: the first issue in an empty register creates
            // class A (one vote a share), every later one uses that only class.
            to_party_id: partyOf(founder),
            share_count: founder.shares,
            price_total: multiplyOre(founder.shares, quota),
            registered_on: reg,
            note: 'Teckning vid bildandet',
            created_via: 'app',
            expected_last_event_number: lastEntry,
          },
          { dryRun: false },
        ),
        'aktiebok',
      )
      lastEntry = event.event_number
    }
    state.aktiebok = true
    await saveState(service, formation, state)
  }
  // The founders' shares are every share of a new company: the register is
  // complete and in use from here. Answers the first moment when run again.
  unwrap(await completeShareRegisterSetup(ctx, {}, { dryRun: false }), 'aktiebok')

  // --- roles ---------------------------------------------------------------
  if (!state.roles) {
    const addRole = async (partyId: string, role: CompanyRoleKind) => {
      const added = await addCompanyRole(
        ctx,
        { party: { party_id: partyId }, role, valid_from: reg, registered_at: reg, source: 'person' },
        { dryRun: false },
      )
      // Already there: a run that stopped here entered it, or it came from the register's own list.
      if (!added.ok && added.code === 'COMPANY_ROLE_DUPLICATE') return
      unwrap(added, 'roles')
    }
    for (const person of answers.parties) {
      if (person.type !== 'person') continue
      for (const role of person.roles) {
        await addRole(partyOf(person), ROLE_MAP[role])
      }
    }
    if (answers.auditor.has && answers.auditor.name) {
      const auditorId = await ensureRegisterParty(ctx, { name: answers.auditor.name, kind: 'person' })
      await addRole(auditorId, 'revisor')
    }
    state.roles = true
    await saveState(service, formation, state)
  }

  // --- signatory rule --------------------------------------------------------
  if (!state.signatory) {
    const ruleText = signatoryRuleText(answers.signatoryRule)
    // Refused when the rule in force is from the same day, as the one a run that stopped here had entered is.
    const { data: inForce, error: ruleError } = await ctx.supabase
      .from('company_signatory_rules')
      .select('id')
      .eq('company_id', companyId)
      .eq('rule_text', ruleText.trim())
      .eq('valid_from', reg)
      .is('valid_to', null)
      .limit(1)
    if (ruleError) throw ruleError
    if (!inForce?.length) {
      unwrap(await setSignatoryRule(ctx, { rule_text: ruleText, valid_from: reg, registered_at: reg, source: 'person' }, { dryRun: false }), 'signatory')
    }
    state.signatory = true
    await saveState(service, formation, state)
  }

  // --- beneficial owners ------------------------------------------------------
  if (!state.owners) {
    const owners = beneficialOwners(answers)
    const rows: Array<{ party_id: string; extent: string; control: 'votes' | 'indirect' }> = []
    for (const owner of owners) {
      const direct = answers.parties.find((p) => p.type === 'person' && p.name === owner.name && p.shares > 0)
      const partyId = direct ? partyOf(direct) : await ensureRegisterParty(ctx, { name: owner.name, kind: 'person' })
      rows.push({ party_id: partyId, extent: `${String(owner.percent).replace('.', ',')} %`, control: owner.via === 'direct' ? 'votes' : 'indirect' })
    }
    const confirmed = unwrap(
      await confirmBeneficialOwners(
        ctx,
        {
          assessed_on: reg,
          conclusion: rows.length > 0 ? 'owners_identified' : 'no_beneficial_owner',
          owners: rows,
          basis: 'Aktieboken vid bildandet och uppgifterna i registreringsansökan',
          family_aggregation_checked: args.input.beneficialOwnersConfirmed,
          control_agreements: false,
        },
        { dryRun: false },
      ),
      'owners',
    )
    // For a cash formation the beneficial owners are reported in the same
    // verksamt.se filing as the company (lag 2017:631 2 kap. 3 §), so the
    // reminder the assessment files is already done: marked submitted on the
    // registration day, not left as a task.
    if (confirmed.deadline_source_key) {
      const { error } = await service
        .from('deadlines')
        .update({ is_completed: true, completed_at: `${reg}T12:00:00.000Z`, status: 'submitted', status_changed_at: new Date().toISOString() })
        .eq('company_id', companyId)
        .eq('source_key', confirmed.deadline_source_key)
      if (error) log.warn('formation.setup: the beneficial-owner reminder was not marked done', { error: error.message })
    }
    state.owners = true
    await saveState(service, formation, state)
  }

  // --- share capital voucher ---------------------------------------------------
  state.voucher = await shareCapitalVoucher(ctx, service, formation, state, roundOre(answers.capital.amount), reg)

  // --- founding documents -------------------------------------------------------
  if (!state.documents) state.documents = {}
  const docCtx = { today: args.today, deedDate, registration: { orgNumber: args.input.orgNumber, name: args.input.companyName.trim(), date: reg } }
  for (const slug of ARCHIVED) {
    if (state.documents[slug]) continue
    if (slug === 'aktieagaravtal' && !shareholderAgreementEnabled()) continue
    const doc = buildFormationDocument(slug, answers, docCtx)
    if (!doc) continue
    // Loaded here, not at the top: the MCP server imports this module, and the
    // PDF renderer is only needed for this one step.
    const { renderFormationPdf } = await import('./pdf')
    const pdf = await renderFormationPdf(doc)
    const buffer = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer
    const uploaded = await uploadDocument(service, userId, companyId, { name: `${doc.slug}.pdf`, buffer, type: 'application/pdf' }, { upload_source: 'system', extractionOwner: 'none' })
    const documentId = (uploaded as { id: string }).id
    state.documents[slug] = documentId
    await saveState(service, formation, state)
  }

  await saveState(service, formation, state, { status: 'set_up', set_up_at: new Date().toISOString() })
  log.info('formation.setup: company set up', { formationId: formation.id, companyId, name: primaryName(answers) === args.input.companyName ? 'first proposal' : 'other name' })
  return { companyId, state }
}
