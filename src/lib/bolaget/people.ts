/**
 * People and companies in the Bolaget registers: a `parties` row each (kind
 * person or company, origin 'bolaget'), plus identity and postal address in
 * party_person_private, which only the service role reads or writes.
 *
 * The personnummer is stored three ways (20261029210000_bolaget_registers.sql):
 * encrypted (to print the aktiebok, ABL 5:5), as a keyed HMAC (to find the
 * same person twice without decrypting) and masked (what members and agents
 * see). It is collected in the app only: the operation inputs never carry
 * it (staging-pii-guard), and nothing here returns it except
 * loadFullPersonnummer and loadFullIdentity, which only the printouts and
 * tax returns for an owner or admin call.
 */
import crypto from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptStoredPersonalNumber, encryptPersonalNumberForStorage, maskPersonalNumber } from '@/lib/auth/bankid'
import { normalizeSignerPersonalNumber } from '@/lib/auth/bankid-signer'
import { dbError } from '@/lib/errors/db-error'
import { looksLikeSwedishPersonalNumber } from '@/lib/invariants/personal-number-shape'
import { formatOrgNumberDisplay, isValidOrgNumber, normalizeOrgNumber } from '@/lib/invariants/org-number'
import { createServiceClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { OperationContext } from '@/lib/operations/types'
import type { PartyAddress, PartyKind, RegisterParty } from './types'

/** A holder, pledgee or role holder as an input names one: an existing party, or a new one by name. */
export interface PartyRef {
  party_id?: string | null
  name?: string | null
  kind?: PartyKind | null
  org_number?: string | null
}

export class PartyRefError extends Error {
  constructor(readonly code: 'BOLAGET_PARTY_NOT_FOUND' | 'BOLAGET_PARTY_INVALID' | 'BOLAGET_PERSONNUMMER_IN_APP_ONLY', message: string) {
    super(message)
    this.name = 'PartyRefError'
  }
}

function hmacKey(): Buffer {
  const key = process.env.BANKID_ENCRYPTION_KEY
  if (!key) throw new Error('BANKID_ENCRYPTION_KEY is required to store a personnummer')
  // A key of its own, derived from the encryption secret: the same bytes are
  // never used for two purposes.
  return crypto.createHmac('sha256', Buffer.from(key, 'hex')).update('accounted/party_person_private/hmac/v1').digest()
}

/** Keyed HMAC-SHA256 of a 12-digit personnummer (hex). */
export function personnummerHmac(personnummer12: string): string {
  return crypto.createHmac('sha256', hmacKey()).update(personnummer12).digest('hex')
}

/** YYYYMMDD-NNNN, the form the aktiebok prints. */
export function formatPersonnummer12(personnummer12: string): string {
  return `${personnummer12.slice(0, 8)}-${personnummer12.slice(8)}`
}

/**
 * Validate a reference before anything is written: an existing party id, or
 * a name with a kind. A person never carries an org number here: a
 * personnummer-shaped number is refused and collected in the app instead.
 */
export function checkPartyRef(ref: PartyRef, label: string): void {
  if (ref.party_id) return
  const name = ref.name?.trim()
  if (!name) throw new PartyRefError('BOLAGET_PARTY_INVALID', `Ange ${label}: en befintlig person eller ett namn.`)
  const org = ref.org_number?.trim()
  if (org && looksLikeSwedishPersonalNumber(org)) {
    throw new PartyRefError(
      'BOLAGET_PERSONNUMMER_IN_APP_ONLY',
      'Ett personnummer registreras bara i Accounted, under Aktiebok, aldrig i ett anrop.',
    )
  }
  if (org && !isValidOrgNumber(org)) throw new PartyRefError('BOLAGET_PARTY_INVALID', `Organisationsnumret för ${name} är inte giltigt.`)
}

/** The party ids that belong to this company, of those given. */
async function partiesInCompany(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Map<string, { display_name: string; kind: string; org_number: string | null }>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return new Map()
  const { data, error } = await supabase
    .from('parties')
    .select('id, display_name, kind, org_number')
    .eq('company_id', companyId)
    .in('id', unique)
  if (error) throw new Error(`parties read failed: ${error.message}`)
  return new Map(((data ?? []) as Array<{ id: string; display_name: string; kind: string; org_number: string | null }>).map((p) => [p.id, p]))
}

/** Fails when a referenced party id is not this company's. */
export async function assertPartiesInCompany(supabase: SupabaseClient, companyId: string, ids: Array<string | null | undefined>): Promise<void> {
  const wanted = ids.filter((id): id is string => Boolean(id))
  const found = await partiesInCompany(supabase, companyId, wanted)
  for (const id of wanted) {
    if (!found.has(id)) throw new PartyRefError('BOLAGET_PARTY_NOT_FOUND', 'Personen eller företaget finns inte i bolagets register.')
  }
}

/**
 * A person's name as the words in it, lower case and sorted: "Lindqvist,
 * Karl Erik" is erik, karl, lindqvist. A word that stands twice is kept
 * twice: "Anna Anna" is not "Anna".
 */
export function personNameWords(name: string): string[] {
  return name.toLocaleLowerCase('sv').split(/[\s,]+/).filter(Boolean).sort()
}

/** Whether every word of `part` is in `whole`, as many times as it stands in `part`. */
function wordsWithin(part: readonly string[], whole: readonly string[]): boolean {
  const left = [...whole]
  return part.every((word) => {
    const at = left.indexOf(word)
    if (at === -1) return false
    left.splice(at, 1)
    return true
  })
}

/**
 * Which of the register people a typed name means, or null when it means
 * nobody or could mean two. Three readings, the strictest that names
 * exactly one person wins:
 *   1. the same name, whatever the case;
 *   2. the same words in another order: the company register writes
 *      "Lindqvist, Karl Erik", a person writes "Karl Erik Lindqvist";
 *   3. one name's words all found in the other, when the shorter has at least
 *      two: the registry carries every given name, a person the one in use
 *      ("Karl Lindqvist").
 * The caller shows the match before anything is saved, and the person can
 * say it is somebody else.
 */
export function matchRegisterPerson<T extends { display_name: string }>(people: readonly T[], name: string): T | null {
  const typed = name.trim().toLocaleLowerCase('sv')
  if (!typed) return null
  const words = personNameWords(typed)
  const only = (found: T[]): T | null | undefined => (found.length === 1 ? found[0]! : found.length > 1 ? null : undefined)
  const exact = only(people.filter((p) => p.display_name.trim().toLocaleLowerCase('sv') === typed))
  if (exact !== undefined) return exact
  const sameWords = only(people.filter((p) => personNameWords(p.display_name).join(' ') === words.join(' ')))
  if (sameWords !== undefined) return sameWords
  const within = (a: string[], b: string[]) => a.length >= 2 && wordsWithin(a, b)
  const contained = only(
    people.filter((p) => {
      const theirs = personNameWords(p.display_name)
      return within(words, theirs) || within(theirs, words)
    }),
  )
  return contained ?? null
}

/**
 * The one person in the Bolaget registers a name means, or null. Only
 * register people count (parties of origin 'bolaget': the board members
 * seeded from the registry and holders entered here), so a shareholder an
 * agent names is the board member already there, and never a private
 * customer or supplier who happens to share the name. A name that could
 * mean two register people answers null: the caller picks one by id.
 */
export async function findRegisterPersonByName(
  supabase: SupabaseClient,
  companyId: string,
  name: string,
): Promise<{ party_id: string; name: string } | null> {
  const match = matchRegisterPerson(await loadRegisterPeople(supabase, companyId), name)
  return match ? { party_id: match.id, name: match.display_name } : null
}

/** Every register person (origin 'bolaget', not merged) a name is matched against: findRegisterPersonByName's list. */
export async function loadRegisterPeople(supabase: SupabaseClient, companyId: string): Promise<Array<{ id: string; display_name: string }>> {
  // Every register person, read in pages: a name is compared against all of
  // them, and a read cut at one page would call a person in the rest new.
  return fetchAllRows<{ id: string; display_name: string }>(
    ({ from, to }) =>
      supabase
        .from('parties')
        .select('id, display_name')
        .eq('company_id', companyId)
        .eq('kind', 'person')
        .eq('origin', 'bolaget')
        .is('merged_into', null)
        .order('id')
        .range(from, to),
    { dedupeBy: (row) => row.id },
  )
}

/**
 * The party a reference names, created when it is new. A company is found
 * by its org number; a person by name when exactly one register person has
 * it (findRegisterPersonByName), otherwise created.
 */
export async function ensureRegisterParty(ctx: OperationContext, ref: PartyRef): Promise<string> {
  if (ref.party_id) {
    await assertPartiesInCompany(ctx.supabase, ctx.companyId, [ref.party_id])
    return ref.party_id
  }
  checkPartyRef(ref, 'personen')
  const kind: PartyKind = ref.kind === 'company' || ref.org_number ? 'company' : 'person'
  if (kind === 'person') {
    const match = await findRegisterPersonByName(ctx.supabase, ctx.companyId, ref.name!)
    if (match) return match.party_id
  }
  return createRegisterParty(ctx, ref)
}

/** A new register party for a reference that names nobody already there (the caller has looked). */
export async function createRegisterParty(ctx: OperationContext, ref: PartyRef): Promise<string> {
  checkPartyRef(ref, 'personen')
  const name = ref.name!.trim()
  const kind: PartyKind = ref.kind === 'company' || ref.org_number ? 'company' : 'person'
  const { data: partyId, error } = await ctx.supabase.rpc('ensure_party', {
    p_company_id: ctx.companyId,
    p_user_id: ctx.userId,
    p_name: name,
    p_org_number: ref.org_number ? normalizeOrgNumber(ref.org_number) : null,
    p_kind: kind,
    p_origin: 'bolaget',
  })
  if (error || !partyId) throw new Error(`ensure_party failed: ${error?.message ?? 'no id'}`)
  return partyId as string
}

export interface PartyNameInput {
  name?: string | null
  /** A company's organisationsnummer; null removes it. Never a person's. */
  org_number?: string | null
}

export type PartyNameOutcome =
  | { ok: true; party_id: string; name: string; org_number: string | null; changed: boolean }
  | { ok: false; code: 'BOLAGET_PARTY_NOT_FOUND' | 'BOLAGET_PARTY_INVALID' | 'BOLAGET_PERSONNUMMER_IN_APP_ONLY'; messageSv?: string }

/**
 * Change the name, or a company's organisationsnummer, of somebody the
 * registers name (the app's own form only; the door asks for the owner or an
 * administrator). Written as the signed-in person: for a party the aktiebok
 * names, the database enters the change in the register as a dated note that
 * says what the name or number was (parties_share_register_note, ABL 5:3 and
 * 5:9). Fields left undefined keep their value. A customer or supplier row
 * of the same party keeps the name it has: this is the name the registers
 * print.
 *
 * `dryRun` checks everything and writes nothing, so a caller that saves
 * something else with the name can refuse both before either is written.
 */
export async function renameRegisterParty(
  ctx: OperationContext,
  partyId: string,
  input: PartyNameInput,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<PartyNameOutcome> {
  const found = await partiesInCompany(ctx.supabase, ctx.companyId, [partyId])
  const current = found.get(partyId)
  if (!current) return { ok: false, code: 'BOLAGET_PARTY_NOT_FOUND' }
  const update: { display_name?: string; org_number?: string | null } = {}
  if (input.name !== undefined) {
    const name = input.name?.trim() ?? ''
    if (!name) return { ok: false, code: 'BOLAGET_PARTY_INVALID', messageSv: 'Ange ett namn.' }
    if (name !== current.display_name) update.display_name = name
  }
  if (input.org_number !== undefined) {
    const typed = input.org_number?.trim() ?? ''
    if (typed && current.kind === 'person') {
      return looksLikeSwedishPersonalNumber(typed)
        ? { ok: false, code: 'BOLAGET_PERSONNUMMER_IN_APP_ONLY' }
        : { ok: false, code: 'BOLAGET_PARTY_INVALID', messageSv: 'En person har inget organisationsnummer. Ange personnumret i fältet för personnummer.' }
    }
    if (typed && !isValidOrgNumber(typed)) return { ok: false, code: 'BOLAGET_PARTY_INVALID', messageSv: 'Organisationsnumret är inte giltigt.' }
    const org = typed ? normalizeOrgNumber(typed) : null
    if (org !== current.org_number) update.org_number = org
  }
  const name = update.display_name ?? current.display_name
  const orgNumber = update.org_number !== undefined ? update.org_number : current.org_number
  if (Object.keys(update).length === 0) return { ok: true, party_id: partyId, name, org_number: orgNumber, changed: false }
  const ORG_TAKEN_SV = 'Organisationsnumret finns redan på en annan motpart i företaget.'
  if (update.org_number) {
    // One live party per organisationsnummer and company: said before anything is written.
    const { data: holder, error: lookupError } = await ctx.supabase
      .from('parties')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('org_number', update.org_number)
      .is('merged_into', null)
      .neq('id', partyId)
      .limit(1)
      .maybeSingle()
    if (lookupError) throw new Error(`parties read failed: ${lookupError.message}`)
    if (holder) return { ok: false, code: 'BOLAGET_PARTY_INVALID', messageSv: ORG_TAKEN_SV }
  }
  if (dryRun) return { ok: true, party_id: partyId, name, org_number: orgNumber, changed: true }
  const { error } = await ctx.supabase.from('parties').update(update).eq('company_id', ctx.companyId).eq('id', partyId)
  if (error) {
    // Another party took the number between the check above and the write.
    if (error.code === '23505') return { ok: false, code: 'BOLAGET_PARTY_INVALID', messageSv: ORG_TAKEN_SV }
    throw new Error(`parties update failed: ${error.message}`)
  }
  return { ok: true, party_id: partyId, name, org_number: orgNumber, changed: true }
}

export interface PersonPrivateInput {
  /** Any accepted form (10 or 12 digits, with or without hyphen); null clears it. */
  personnummer?: string | null
  birth_date?: string | null
  foreign_id?: string | null
  address_line1?: string | null
  address_line2?: string | null
  postal_code?: string | null
  city?: string | null
  country?: string | null
  email?: string | null
  phone?: string | null
  /**
   * A foreign tax identification number (TIN) and the country that issued
   * it: the kontrolluppgifter of a recipient living abroad carry both
   * (fields 252 and 076; SFF 11 c §). null clears it.
   */
  tin?: string | null
  tin_country?: string | null
}

export type PersonPrivateOutcome =
  | { ok: true; personnummer_masked: string | null }
  | { ok: false; code: 'BOLAGET_PARTY_NOT_FOUND' | 'BOLAGET_PERSONNUMMER_INVALID' | 'BOLAGET_PERSONNUMMER_TAKEN' }

/**
 * Save a register party's identity and address (the app's own form only).
 * Fields left undefined keep their value.
 */
export async function savePersonPrivate(companyId: string, partyId: string, input: PersonPrivateInput): Promise<PersonPrivateOutcome> {
  const service = createServiceClient()
  const found = await partiesInCompany(service, companyId, [partyId])
  if (!found.has(partyId)) return { ok: false, code: 'BOLAGET_PARTY_NOT_FOUND' }

  // Undefined keys are left out of the request, so a field not sent keeps its value.
  const text = (value: string | null | undefined, upper = false) =>
    value === undefined ? undefined : value === null || value.trim() === '' ? null : upper ? value.trim().toUpperCase() : value.trim()
  let masked: string | null | undefined
  let encrypted: string | null | undefined
  let hmac: string | null | undefined
  if (input.personnummer !== undefined) {
    if (input.personnummer === null || input.personnummer.trim() === '') {
      masked = null
      encrypted = null
      hmac = null
    } else {
      const full = normalizeSignerPersonalNumber(input.personnummer)
      if (!full) return { ok: false, code: 'BOLAGET_PERSONNUMMER_INVALID' }
      hmac = personnummerHmac(full)
      const { data: other, error: otherError } = await service
        .from('party_person_private')
        .select('party_id')
        .eq('company_id', companyId)
        .eq('personnummer_hmac', hmac)
        .neq('party_id', partyId)
        .maybeSingle()
      // Unread is not "nobody else has it": the same person would be registered twice.
      if (otherError) throw dbError(otherError, 'party_person_private lookup failed')
      if (other) return { ok: false, code: 'BOLAGET_PERSONNUMMER_TAKEN' }
      masked = maskPersonalNumber(full)
      encrypted = encryptPersonalNumberForStorage(full)
    }
  }
  const { error } = await service.from('party_person_private').upsert(
    {
      party_id: partyId,
      company_id: companyId,
      personnummer_encrypted: encrypted,
      personnummer_hmac: hmac,
      personnummer_masked: masked,
      birth_date: text(input.birth_date),
      foreign_id: text(input.foreign_id),
      address_line1: text(input.address_line1),
      address_line2: text(input.address_line2),
      postal_code: text(input.postal_code),
      city: text(input.city),
      country: text(input.country, true),
      email: text(input.email),
      phone: text(input.phone),
    },
    { onConflict: 'party_id' },
  )
  if (error) {
    if (error.code === '23505') return { ok: false, code: 'BOLAGET_PERSONNUMMER_TAKEN' }
    throw new Error(`party_person_private upsert failed: ${error.message}`)
  }
  if (input.tin !== undefined || input.tin_country !== undefined) {
    // A write of its own, after the row exists: Vercel ships the code before
    // the migration adds the columns, and until then (42703, PGRST204) the
    // rest of the person still saves; the KU status asks for a missing TIN.
    const { error: tinError } = await service
      .from('party_person_private')
      .update({ tin: text(input.tin), tin_country: text(input.tin_country, true) })
      .eq('company_id', companyId)
      .eq('party_id', partyId)
    if (tinError && !isMissingColumn(tinError)) throw new Error(`party_person_private tin update failed: ${tinError.message}`)
  }
  if (masked === undefined) {
    // read-error-ignored: the person is saved; the masked number only echoes back what is stored
    const { data } = await service.from('party_person_private').select('personnummer_masked').eq('party_id', partyId).maybeSingle()
    masked = (data as { personnummer_masked: string | null } | null)?.personnummer_masked ?? null
  }
  return { ok: true, personnummer_masked: masked }
}

/** PostgREST refused a column it does not know yet: PGRST204 on a write, 42703 on a read. */
function isMissingColumn(error: { code?: string } | null | undefined): boolean {
  return error?.code === 'PGRST204' || error?.code === '42703'
}

interface PrivateRow {
  party_id: string
  personnummer_masked: string | null
  foreign_id: string | null
  birth_date: string | null
  address_line1: string | null
  address_line2: string | null
  postal_code: string | null
  city: string | null
  country: string | null
  email: string | null
}

/**
 * A foreign identity number as members and agents see it: all but the last
 * four characters hidden, the way a personnummer is masked. A number of four
 * characters or fewer shows only its last one.
 */
export function maskForeignId(foreignId: string): string {
  const value = foreignId.trim()
  const shown = value.length > 4 ? 4 : 1
  return 'X'.repeat(Math.max(value.length - shown, 0)) + value.slice(-shown)
}

/** Register parties by id, with masked identity and address. Never the personnummer itself. */
export async function loadRegisterParties(companyId: string, partyIds: string[]): Promise<Map<string, RegisterParty>> {
  const unique = [...new Set(partyIds)]
  const out = new Map<string, RegisterParty>()
  if (unique.length === 0) return out
  const service = createServiceClient()
  const [parties, privates, tins] = await Promise.all([
    partiesInCompany(service, companyId, unique),
    service
      .from('party_person_private')
      .select('party_id, personnummer_masked, foreign_id, birth_date, address_line1, address_line2, postal_code, city, country, email')
      .eq('company_id', companyId)
      .in('party_id', unique),
    loadForeignTaxIds(companyId, unique),
  ])
  if (privates.error) throw new Error(`party_person_private read failed: ${privates.error.message}`)
  const privateById = new Map(((privates.data ?? []) as PrivateRow[]).map((p) => [p.party_id, p]))
  for (const id of unique) {
    const p = parties.get(id)
    if (!p) continue
    const priv = privateById.get(id)
    const address: PartyAddress | null =
      priv && (priv.address_line1 || priv.postal_code || priv.city)
        ? { line1: priv.address_line1, line2: priv.address_line2, postal_code: priv.postal_code, city: priv.city, country: priv.country }
        : null
    out.set(id, {
      party_id: id,
      name: p.display_name,
      kind: p.kind === 'person' ? 'person' : 'company',
      org_number: p.kind === 'person' ? null : p.org_number,
      personnummer_masked: priv?.personnummer_masked ?? null,
      foreign_id_masked: priv?.foreign_id?.trim() ? maskForeignId(priv.foreign_id) : null,
      birth_date: priv?.birth_date ?? null,
      address,
      email: priv?.email ?? null,
      tin_masked: tins.get(id)?.tin ? maskForeignId(tins.get(id)?.tin ?? '') : null,
      tin_country: tins.get(id)?.tin_country ?? null,
    })
  }
  return out
}

/**
 * The country saved for each party's postal address, upper-cased, also when
 * nothing else of the address is saved: loadRegisterParties gives no address
 * then, and a kontrolluppgift must still treat the person as living abroad
 * (ku20.ts). Service role, like the rest of party_person_private.
 */
export async function loadSavedCountries(companyId: string, partyIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(partyIds)]
  if (unique.length === 0) return out
  const { data, error } = await createServiceClient()
    .from('party_person_private')
    .select('party_id, country')
    .eq('company_id', companyId)
    .in('party_id', unique)
    .not('country', 'is', null)
  if (error) throw new Error(`party_person_private country read failed: ${error.message}`)
  for (const row of (data ?? []) as Array<{ party_id: string; country: string | null }>) {
    const country = row.country?.trim().toUpperCase()
    if (country) out.set(row.party_id, country)
  }
  return out
}

/**
 * The foreign tax identification number (TIN) per party and the country
 * that issued it (KU fields 252 and 076), in full: for the kontrolluppgift
 * file an owner or admin downloads, and masked by loadRegisterParties for
 * everyone else. A party with only one of the two saved is in the map too,
 * so the dialog shows a country saved before its TIN. Empty while the
 * columns are not in the database yet (the code ships before the migration).
 */
export async function loadForeignTaxIds(
  companyId: string,
  partyIds: string[],
): Promise<Map<string, { tin: string | null; tin_country: string | null }>> {
  const out = new Map<string, { tin: string | null; tin_country: string | null }>()
  const unique = [...new Set(partyIds)]
  if (unique.length === 0) return out
  const { data, error } = await createServiceClient()
    .from('party_person_private')
    .select('party_id, tin, tin_country')
    .eq('company_id', companyId)
    .in('party_id', unique)
    .or('tin.not.is.null,tin_country.not.is.null')
  if (error) {
    if (isMissingColumn(error)) return out
    throw new Error(`party_person_private tin read failed: ${error.message}`)
  }
  for (const row of (data ?? []) as Array<{ party_id: string; tin: string | null; tin_country: string | null }>) {
    const tin = row.tin?.trim() || null
    const tinCountry = row.tin_country?.trim().toUpperCase() || null
    if (tin || tinCountry) out.set(row.party_id, { tin, tin_country: tinCountry })
  }
  return out
}

/**
 * The full personnummer per party (YYYYMMDD-NNNN), for the aktiebok
 * printout (ABL 5:5) an owner or admin asks for. Never for an agent.
 */
export async function loadFullPersonnummer(companyId: string, partyIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(partyIds)]
  if (unique.length === 0) return out
  const { data, error } = await createServiceClient()
    .from('party_person_private')
    .select('party_id, personnummer_encrypted')
    .eq('company_id', companyId)
    .in('party_id', unique)
    .not('personnummer_encrypted', 'is', null)
  if (error) throw new Error(`party_person_private read failed: ${error.message}`)
  for (const row of (data ?? []) as Array<{ party_id: string; personnummer_encrypted: string }>) {
    try {
      out.set(row.party_id, formatPersonnummer12(decryptStoredPersonalNumber(row.personnummer_encrypted)))
    } catch {
      // A row that does not decrypt prints masked instead.
    }
  }
  return out
}

/**
 * The full identity number per party for the aktiebok printouts an owner or
 * admin asks for (ABL 5:5 p. 2): the personnummer (YYYYMMDD-NNNN), or the
 * foreign identity number of a party that has no personnummer. Never for an
 * agent. The tax returns keep to loadFullPersonnummer: a foreign number is
 * not a personnummer there.
 */
export async function loadFullIdentity(companyId: string, partyIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(partyIds)]
  if (unique.length === 0) return out
  const { data, error } = await createServiceClient()
    .from('party_person_private')
    .select('party_id, personnummer_encrypted, foreign_id')
    .eq('company_id', companyId)
    .in('party_id', unique)
  if (error) throw new Error(`party_person_private read failed: ${error.message}`)
  for (const row of (data ?? []) as Array<{ party_id: string; personnummer_encrypted: string | null; foreign_id: string | null }>) {
    if (row.personnummer_encrypted) {
      try {
        out.set(row.party_id, formatPersonnummer12(decryptStoredPersonalNumber(row.personnummer_encrypted)))
        continue
      } catch {
        // A row that does not decrypt prints masked instead.
      }
    }
    if (!row.personnummer_encrypted && row.foreign_id?.trim()) out.set(row.party_id, row.foreign_id.trim())
  }
  return out
}

/**
 * How a register party is identified in print (ABL 5:5 p. 2): the
 * organisationsnummer of a company, the personnummer of a person (full for
 * an owner or admin, else masked), or the other identity number of a party
 * that has neither. A birth date stands in only when no number is on file.
 */
export function identityText(party: RegisterParty, fullIdentity?: Map<string, string>): string {
  if (party.kind === 'company' && party.org_number) return formatOrgNumberDisplay(party.org_number)
  const number = fullIdentity?.get(party.party_id) ?? party.personnummer_masked ?? party.foreign_id_masked
  if (number) return number
  return party.kind === 'company' ? '' : party.birth_date ?? ''
}
