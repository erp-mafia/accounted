/**
 * KU31 per inkomstår from the dividend register: who received what, what
 * still blocks the file, and the file itself.
 *
 * Who gets a KU31 (SFL 19:2-3; Skatteverket's KU31 guidance): every natural
 * person and estate (dödsbo) the company paid a dividend to in the year. A
 * Swedish legal person gets none; a foreign legal person only from an
 * avstämningsbolag, which keeps no register here. So a holder of kind
 * 'company' is listed as not reported, never put in the file. A holder
 * resident abroad is taxed by kupongskatt instead (foreign-holders.ts): listed
 * as not reported, and never a blocker for the Swedish recipients' file.
 *
 * The inkomstår is the year of the dividend's betalningsdag: in a company
 * outside Euroclear the dividend is at the holder's disposal on the stämma
 * day unless a later betalningsdag was decided, and is taxed when it is at
 * their disposal (Skatteverket, KU31 guidance). Only booked and paid
 * dividends count; one still only decided blocks the file until it is
 * booked or cancelled, since the file would leave its recipients out. So
 * does a payout in the ledger (D 2898) with a date in the year that no
 * dividend in the register names (payoutsAwaitingRecipients): a dividend
 * paid before the aktiebok existed, until who received it is recorded.
 *
 * A payout straight from eget kapital (D 2091 or 2098 / K an asset) that no
 * dividend names is warned about, not blocked on: the company reports every
 * dividend it paid to a natural person, however it was booked (SFL 19 kap.
 * 1-3 §§), but such a verifikat can also be another value transfer or a
 * correction against eget kapital (ABL 17 kap. 1 §), and only the person
 * knows. Recorded as who received it, it is in the file like any other.
 *
 * So is a dividend decided on 2898 that only the ledger has and that was unpaid
 * when the year ended (dividendsUnpaidAtYearEnd). KU31 follows the year the recipient is
 * taxed (Skatteverket, KU31 guidance), which is the year the dividend could be
 * drawn, paid or not (IL 42 kap. 12 §), and the ledger has the debt but not
 * that day.
 *
 * Amounts: field 574 is whole kronor with the öre dropped
 * (truncateToWholeKronor, SFF 2011:1261 22:1, as every Skatteverket-bound
 * amount here), summed per recipient over the year's dividends first.
 *
 * Personnummer: read from party_person_private and decrypted only in
 * generateKu31File, for an owner or administrator, straight into the file.
 * Never stored here, never in a status answer, never in audit_log.
 *
 * A kontrolluppgift an earlier downloaded file carried that the registers no
 * longer give (a cancelled dividend, a recipient gone, a corrected
 * personnummer) is withdrawn by the next file with a borttag
 * (ku-file-identifiers.ts): the status lists it, and a year whose dividends
 * were all cancelled still gets a file, of borttag only.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getKontrolluppgifterLastDay } from '@/lib/tax/deadline-config'
import { roundOre, sumOre, truncateToWholeKronor } from '@/lib/money'
import { readCompanyOrgNumber } from '@/lib/company/org-number'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { requireCompanyAdmin } from '@/lib/operations/access'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { splitPersonName } from '@/lib/invariants/person-name'
import { loadFullPersonnummer, loadRegisterParties } from '../people'
import { loadShareRegisterData } from '../share-register'
import type { RegisterParty } from '../types'
import { DIVIDEND_LIABILITY_ACCOUNT } from './types'
import { dividendsUnpaidAtYearEnd, equityPayoutsSv, loadDistributions, loadDividends, payoutsAwaitingRecipients, unbookedDividendsSv, unbookedIn, unpaidDecisions, unpaidDividendsSv, type DividendRow, type LedgerPayout } from './dividends'
import { deriveFamansforetag, type FamansDerivation } from './famans'
import { ku31IncomeYear } from './filing-year'
import { isForeignHolder } from './foreign-holders'
import { ku31Statements, type KuStatementsPdfData } from './ku-statements'
import { loadKuBorttag, loadKuWithdrawals, recordKuFile, type KuCarried, type KuWithdrawal } from './ku-file-identifiers'
import { buildKu31Xml, KU31_INCOME_YEAR, KU31_SCHEMA_VERSION, validateKu31File, type Ku31FileInput, type Ku31Recipient } from './ku31-xml'
import { loadRegisteredRepayments, registeredRepaymentSv } from './repayment-reporting'

export const KU31_PROGRAM_NAME = 'Accounted'

export interface Ku31Settings {
  famansforetag: boolean | null
  famansforetag_derived: boolean | null
  famansforetag_confirmed_at: string | null
  contact_name: string | null
  contact_phone: string | null
  contact_email: string | null
  last_generated_at: string | null
}

export interface Ku31RecipientView {
  party_id: string
  name: string
  kind: 'person' | 'company'
  /** Masked personnummer or the org number; never the full personnummer. */
  identity: string | null
  /** The year's dividends to this holder, to the öre. */
  amount: number
  /** What field 574 reports: whole kronor, öre dropped. */
  reported_amount: number
  reported: boolean
  /** Why a holder is not in the file, or (personnummer_missing) what keeps it out until added. */
  reason: 'legal_person' | 'foreign_resident' | 'personnummer_missing' | null
}

export interface Ku31Blocker {
  code: string
  message_sv: string
  party_id?: string
  /** KU31_UNPAID_DIVIDEND: the verifikat it is about and the amount, for the page's own sentence. */
  vouchers?: string
  amount?: number
}

export interface Ku31Status {
  income_year: number
  deadline: string
  schema_version: string
  file_supported: boolean
  dividends: Array<{ dividend_id: string; decided_on: string; payment_date: string; status: string; total_amount: number; origin: string }>
  /** Dividends with a betalningsdag in the year that are still only decided (not booked): they block the file (KU31_UNBOOKED_DIVIDEND). */
  unbooked_dividends: number
  /** Payouts in the ledger in the year without recipients in the register: they block the file (KU31_LEDGER_PAYOUT) until who received them is recorded. */
  ledger_payouts: LedgerPayout[]
  /** Payouts in the year straight from eget kapital (2091, 2098) without recipients in the register: warned about (KU31_EQUITY_PAYOUT), recorded the same way when they are dividends. */
  equity_payouts: LedgerPayout[]
  recipients: Ku31RecipientView[]
  /** Kontrolluppgifter an earlier downloaded file carried that the next file withdraws (borttag), unless said never filed. */
  withdrawals: KuWithdrawal[]
  famansforetag: boolean | null
  famansforetag_derivation: FamansDerivation
  contact: { name: string | null; phone: string | null; email: string | null }
  last_generated_at: string | null
  blockers: Ku31Blocker[]
  /**
   * What the file leaves out without blocking it: a payout straight from eget
   * kapital (KU31_EQUITY_PAYOUT), a dividend only the ledger has, unpaid when
   * the year ended (KU31_UNPAID_DIVIDEND), and a minskning av
   * aktiekapitalet för återbetalning registered in the year, which
   * Skatteverket wants on KU31 (without indragning) or KU32 (inlösen) and
   * Accounted does not report yet (KU31_REPAYMENT_NOT_INCLUDED).
   */
  warnings: Ku31Blocker[]
  ready: boolean
}

function yearOf(d: DividendRow): number {
  return ku31IncomeYear(d.payment_date)
}

export async function loadKu31Settings(ctx: OperationContext, year: number): Promise<Ku31Settings | null> {
  const { data, error } = await ctx.supabase
    .from('ku31_filings')
    .select('famansforetag, famansforetag_derived, famansforetag_confirmed_at, contact_name, contact_phone, contact_email, last_generated_at')
    .eq('company_id', ctx.companyId)
    .eq('income_year', year)
    .maybeSingle()
  if (error) throw new Error(`ku31_filings read failed: ${error.message}`)
  return (data as Ku31Settings | null) ?? null
}

export async function companyIdentity(ctx: OperationContext): Promise<{ name: string; org_number: string | null }> {
  const { data, error } = await ctx.supabase.from('companies').select('name').eq('id', ctx.companyId).maybeSingle()
  if (error) throw new Error(`companies read failed: ${error.message}`)
  const row = (data ?? {}) as { name?: string | null }
  return { name: row.name?.trim() || '', org_number: normalizeOrgNumber(await readCompanyOrgNumber(ctx.supabase, ctx.companyId)) }
}

export async function famansDerivationFor(ctx: OperationContext, year: number): Promise<FamansDerivation> {
  const today = todayIsoStockholm()
  const yearEnd = `${year}-12-31`
  const register = await loadShareRegisterData(ctx, yearEnd < today ? yearEnd : today)
  return deriveFamansforetag(register.summary.holders.map((h) => ({ party_id: h.party_id, votes: h.votes })))
}

/** Per holder, the year's dividends, with the parties as the registers show them. */
async function yearRecipients(ctx: OperationContext, dividends: readonly DividendRow[]): Promise<{ totals: Map<string, number>; parties: Map<string, RegisterParty> }> {
  const distributions = await loadDistributions(ctx.supabase, ctx.companyId, dividends.map((d) => d.id))
  const totals = new Map<string, number>()
  for (const list of distributions.values()) {
    for (const row of list) totals.set(row.party_id, roundOre((totals.get(row.party_id) ?? 0) + row.amount))
  }
  const parties = await loadRegisterParties(ctx.companyId, [...totals.keys()])
  return { totals, parties }
}

export async function loadKu31Status(ctx: OperationContext, year: number): Promise<Ku31Status> {
  const [all, settings, derivation, repayments] = await Promise.all([
    loadDividends(ctx.supabase, ctx.companyId),
    loadKu31Settings(ctx, year),
    famansDerivationFor(ctx, year),
    loadRegisteredRepayments(ctx, year),
  ])
  const ofYear = all.filter((d) => yearOf(d) === year)
  const reportable = ofYear.filter((d) => d.status === 'booked' || d.status === 'paid')
  const unbooked = all.filter((d) => unbookedIn(d, year)).length
  const [{ totals, parties }, awaiting, unpaid] = await Promise.all([
    yearRecipients(ctx, reportable),
    payoutsAwaitingRecipients(ctx.supabase, ctx.companyId, year, all),
    dividendsUnpaidAtYearEnd(ctx.supabase, ctx.companyId, year, all),
  ])
  const ledgerPayouts = awaiting.filter((p) => p.account === DIVIDEND_LIABILITY_ACCOUNT)
  const equityPayouts = awaiting.filter((p) => p.account !== DIVIDEND_LIABILITY_ACCOUNT)

  const recipients: Ku31RecipientView[] = [...totals.entries()]
    .map(([partyId, amount]) => {
      const p = parties.get(partyId)
      const kind = p?.kind ?? 'person'
      const foreign = kind === 'person' && isForeignHolder(p)
      const reason: Ku31RecipientView['reason'] =
        kind === 'company' ? 'legal_person' : foreign ? 'foreign_resident' : !p?.personnummer_masked ? 'personnummer_missing' : null
      return {
        party_id: partyId,
        name: p?.name ?? '',
        kind,
        identity: p ? (kind === 'company' ? p.org_number : p.personnummer_masked ?? p.foreign_id_masked) : null,
        amount,
        reported_amount: truncateToWholeKronor(amount),
        reported: kind === 'person' && !foreign,
        reason,
      }
    })
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'sv'))
  const specs = await readSpecificationNumbers(ctx, year)
  const withdrawals = await loadKuWithdrawals(ctx.companyId, 'KU31', year, carriedRecipients(recipients.filter((r) => r.reported), specs))

  const blockers: Ku31Blocker[] = []
  const fileSupported = year === KU31_INCOME_YEAR
  if (!fileSupported) {
    blockers.push({
      code: 'KU31_SCHEMA_YEAR',
      message_sv: `Filen kan skapas för inkomstår ${KU31_INCOME_YEAR} (Skatteverkets schema ${KU31_SCHEMA_VERSION}). Lämna kontrolluppgifter för ${year} i Skatteverkets e-tjänst.`,
    })
  }
  if (unbooked > 0) {
    const { which, fix } = unbookedDividendsSv(year, unbooked)
    blockers.push({ code: 'KU31_UNBOOKED_DIVIDEND', message_sv: `Filen kan inte skapas ännu: ${which}. ${fix}` })
  }
  if (ledgerPayouts.length > 0) {
    const one = ledgerPayouts.length === 1
    blockers.push({
      code: 'KU31_LEDGER_PAYOUT',
      message_sv: `${one ? 'En utbetalning' : `${ledgerPayouts.length} utbetalningar`} på 2898 under ${year} saknar mottagare. Ange vem som fick ${one ? 'den' : 'dem'} under Bolaget, Kapital, innan filen skapas. Ange inte en utdelning som är registrerad med Ny utdelning: då kommer den med två gånger.`,
    })
  } else if (!recipients.some((r) => r.reported) && !withdrawals.some((w) => !w.never_filed)) {
    blockers.push({ code: 'KU31_NO_RECIPIENTS', message_sv: `Ingen utdelning till fysiska personer är bokförd med betalningsdag ${year}.` })
  }
  for (const r of recipients.filter((x) => x.reason === 'personnummer_missing')) {
    blockers.push({
      code: 'KU31_PERSONNUMMER_MISSING',
      party_id: r.party_id,
      message_sv: `${r.name || 'En mottagare'} saknar personnummer. Lägg till det under Bolaget, Aktiebok (personens uppgifter) och skapa filen igen.`,
    })
  }
  if (settings?.famansforetag === null || settings?.famansforetag === undefined) {
    blockers.push({ code: 'KU31_FAMANS_UNANSWERED', message_sv: 'Svara på om bolaget är ett fåmansföretag under inkomståret (fält 061 eller 062).' })
  }
  if (!settings?.contact_name || !settings.contact_phone || !settings.contact_email) {
    blockers.push({ code: 'KU31_CONTACT_MISSING', message_sv: 'Ange kontaktperson med namn, telefon och e-post för filen.' })
  }
  const company = await companyIdentity(ctx)
  if (!company.org_number) {
    blockers.push({ code: 'KU31_PAYER_ORG_NUMBER', message_sv: 'Bolagets organisationsnummer saknas. Ange det under Inställningar → Företaget → Företagsuppgifter.' })
  }

  return {
    income_year: year,
    deadline: getKontrolluppgifterLastDay(year),
    schema_version: KU31_SCHEMA_VERSION,
    file_supported: fileSupported,
    dividends: ofYear.map((d) => ({
      dividend_id: d.id,
      decided_on: d.decided_on,
      payment_date: d.payment_date,
      status: d.status,
      total_amount: d.total_amount,
      origin: d.origin,
    })),
    unbooked_dividends: unbooked,
    ledger_payouts: ledgerPayouts,
    equity_payouts: equityPayouts,
    recipients,
    withdrawals,
    famansforetag: settings?.famansforetag ?? null,
    famansforetag_derivation: derivation,
    contact: { name: settings?.contact_name ?? null, phone: settings?.contact_phone ?? null, email: settings?.contact_email ?? null },
    last_generated_at: settings?.last_generated_at ?? null,
    blockers,
    warnings: [
      ...(equityPayouts.length > 0 ? [{ code: 'KU31_EQUITY_PAYOUT', message_sv: equityPayoutsSv(year, equityPayouts, 'filen') }] : []),
      ...(unpaid ? [{ code: 'KU31_UNPAID_DIVIDEND', message_sv: unpaidDividendsSv(year, unpaid, 'filen'), vouchers: unpaidDecisions(unpaid), amount: unpaid.amount }] : []),
      ...repayments.map((r) => ({ code: 'KU31_REPAYMENT_NOT_INCLUDED', message_sv: registeredRepaymentSv(r) })),
    ],
    ready: blockers.length === 0,
  }
}

export interface Ku31SettingsInput {
  famansforetag?: boolean | null
  contact_name?: string | null
  contact_phone?: string | null
  contact_email?: string | null
}

/** The fåmansföretag answer and the contact person for a year. Fields left undefined keep their value. */
export async function saveKu31Settings(ctx: OperationContext, year: number, input: Ku31SettingsInput): Promise<OperationOutcome<Ku31Settings>> {
  const existing = await loadKu31Settings(ctx, year)
  const answered = input.famansforetag !== undefined
  const derived = answered ? (await famansDerivationFor(ctx, year)).derived : undefined
  const confirmed = input.famansforetag === undefined ? undefined : input.famansforetag !== null
  const text = (v: string | null | undefined) => (v === undefined ? undefined : v === null || v.trim() === '' ? null : v.trim())
  // Undefined fields are left out of the request, so a field not sent keeps its value.
  const fields = {
    famansforetag: input.famansforetag,
    famansforetag_derived: derived,
    famansforetag_confirmed_by: confirmed === undefined ? undefined : confirmed ? ctx.userId : null,
    famansforetag_confirmed_at: confirmed === undefined ? undefined : confirmed ? new Date().toISOString() : null,
    contact_name: text(input.contact_name),
    contact_phone: text(input.contact_phone),
    contact_email: text(input.contact_email),
  }
  const { error } = existing
    ? await ctx.supabase
        .from('ku31_filings')
        .update({
          famansforetag: fields.famansforetag,
          famansforetag_derived: fields.famansforetag_derived,
          famansforetag_confirmed_by: fields.famansforetag_confirmed_by,
          famansforetag_confirmed_at: fields.famansforetag_confirmed_at,
          contact_name: fields.contact_name,
          contact_phone: fields.contact_phone,
          contact_email: fields.contact_email,
        })
        .eq('company_id', ctx.companyId)
        .eq('income_year', year)
    : await ctx.supabase.from('ku31_filings').insert({
        company_id: ctx.companyId,
        income_year: year,
        famansforetag: fields.famansforetag,
        famansforetag_derived: fields.famansforetag_derived,
        famansforetag_confirmed_by: fields.famansforetag_confirmed_by,
        famansforetag_confirmed_at: fields.famansforetag_confirmed_at,
        contact_name: fields.contact_name,
        contact_phone: fields.contact_phone,
        contact_email: fields.contact_email,
      })
  if (error) throw new Error(`ku31_filings write failed: ${error.message}`)
  const saved = await loadKu31Settings(ctx, year)
  return { ok: true, data: saved! }
}

/** Field 570 per recipient already numbered for the year. */
async function readSpecificationNumbers(ctx: OperationContext, year: number): Promise<Map<string, number>> {
  const { data, error } = await ctx.supabase
    .from('ku31_specification_numbers')
    .select('party_id, specification_number')
    .eq('company_id', ctx.companyId)
    .eq('income_year', year)
  if (error) throw new Error(`ku31_specification_numbers read failed: ${error.message}`)
  return new Map(((data ?? []) as Array<{ party_id: string; specification_number: number | string }>).map((r) => [r.party_id, Number(r.specification_number)]))
}

/** The recipients a file carries as kontrolluppgifter, by party and field 570: those already numbered. */
export function carriedRecipients<T extends { party_id: string; name: string }>(recipients: readonly T[], specs: ReadonlyMap<string, number>): Array<KuCarried & { name: string }> {
  return recipients.flatMap((r) => {
    const spec = specs.get(r.party_id)
    return spec === undefined ? [] : [{ party_id: r.party_id, specification_number: spec, name: r.name }]
  })
}

/** Field 570 per recipient: kept per year, new recipients numbered after the highest. */
async function specificationNumbers(ctx: OperationContext, year: number, partyIds: readonly string[]): Promise<Map<string, number>> {
  const read = () => readSpecificationNumbers(ctx, year)
  const existing = await read()
  const missing = partyIds.filter((id) => !existing.has(id))
  if (missing.length > 0) {
    let next = Math.max(0, ...existing.values()) + 1
    for (const partyId of missing) {
      const { error } = await ctx.supabase
        .from('ku31_specification_numbers')
        .insert({ company_id: ctx.companyId, income_year: year, party_id: partyId, specification_number: next })
      // A concurrent download numbered them first: read what it wrote.
      if (error?.code === '23505') break
      if (error) throw new Error(`ku31_specification_numbers insert failed: ${error.message}`)
      next += 1
    }
    return read()
  }
  return existing
}

export interface KuRecipientIdentity {
  /** 12 digits: personnummer or samordningsnummer with century. */
  identity: string
  first_name: string | null
  last_name: string | null
  street: string | null
  postal_code: string | null
  city: string | null
}

/**
 * A recipient as a Kontrolluppgifter file (KU31, KU20) names them: the
 * 12-digit personnummer, the name split in two and the postal address.
 * Null when no readable personnummer is on file.
 */
export function kuRecipientIdentity(
  partyId: string,
  name: string,
  personnummer: ReadonlyMap<string, string>,
  parties: ReadonlyMap<string, RegisterParty>,
): KuRecipientIdentity | null {
  const pnr = personnummer.get(partyId)
  if (!pnr) return null
  return { identity: pnr.replace('-', ''), ...kuNameAndAddress(name, parties.get(partyId)) }
}

/**
 * The name split in two and the postal address as a Kontrolluppgifter file
 * states them (fields 216-220), for kuRecipientIdentity and for a status
 * that checks them before the file is made.
 */
export function kuNameAndAddress(name: string, party: RegisterParty | undefined): Omit<KuRecipientIdentity, 'identity'> {
  const split = splitName(name)
  const address = party?.address ?? null
  return {
    first_name: split.first,
    last_name: split.last,
    street: address?.line1 ?? null,
    postal_code: address?.postal_code?.replace(/\s+/g, '') ?? null,
    city: address?.city ?? null,
  }
}

/**
 * Where a KU20 recipient's particulars are completed: Uppgifter on the
 * recipient's row under KU20, for every lender, also one the aktiebok does
 * not name (the same form as a holder's under Aktiebok).
 */
export const KU20_PARTICULARS_WHERE = 'under Bolaget, Ägarskatt (Uppgifter på mottagarens rad under KU20)'

/** The refusal when a recipient's personnummer does not read (KU31 or KU20). */
export function unreadablePersonnummer(form: 'KU31' | 'KU20', r: { party_id: string; name: string }): Extract<OperationOutcome<never>, { ok: false }> {
  return {
    ok: false,
    code: `${form}_NOT_READY`,
    details: { blockers: [{ code: `${form}_PERSONNUMMER_MISSING`, party_id: r.party_id }] },
    // A KU31 recipient is a holder (Aktiebok); a KU20 lender need not be one.
    messageSv: `${r.name || 'En mottagare'} saknar ett läsbart personnummer. Ange det igen ${form === 'KU20' ? KU20_PARTICULARS_WHERE : 'under Bolaget, Aktiebok'}.`,
  }
}

/** The refusal when a withdrawn kontrolluppgift's personnummer does not read, so the file cannot carry its borttag (KU31 or KU20). */
export function unreadableWithdrawal(form: 'KU31' | 'KU20'): Extract<OperationOutcome<never>, { ok: false }> {
  return {
    ok: false,
    code: `${form}_NOT_READY`,
    details: { blockers: [{ code: `${form}_BORTTAG_UNREADABLE` }] },
    messageSv: `Personnumret på en ${form} som ska tas bort går inte att läsa, så filen kan inte ta bort den. Kontakta Accounted.`,
  }
}

/** First and last name from a display name (splitPersonName), cut to the file's 50 characters. Null when there is only one word. */
export function splitName(name: string): { first: string | null; last: string | null } {
  const { first, last } = splitPersonName(name)
  if (!last) return { first: null, last: null }
  return { first: first.slice(0, 50), last: last.slice(0, 50) }
}

/** "YYYY-MM-DDTHH:MM:SS" in Swedish time. */
export function stockholmTimestamp(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Stockholm',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`
}

export interface Ku31File {
  filename: string
  xml: string
  recipients: number
  /** Borttag blanketter: kontrolluppgifter an earlier file carried, withdrawn. */
  withdrawals: number
  total_reported: number
}

/**
 * The page each KU31 recipient is given (SFL 34 kap. 3 §: by 31 January, the
 * uppgifter the kontrolluppgift states): what the file reports for them, so
 * only once the file can be made. Masked identities only.
 */
export async function generateKu31Statements(ctx: OperationContext, year: number): Promise<OperationOutcome<KuStatementsPdfData>> {
  const status = await loadKu31Status(ctx, year)
  if (!status.ready) {
    return { ok: false, code: 'KU31_NOT_READY', details: { blockers: status.blockers }, messageSv: status.blockers.map((b) => b.message_sv).join(' ') }
  }
  const company = await companyIdentity(ctx)
  return {
    ok: true,
    data: {
      company: { name: company.name, org_number: company.org_number },
      statements: ku31Statements({ income_year: year, famansforetag: status.famansforetag === true, recipients: status.recipients }),
      generated_at: todayIsoStockholm(),
    },
  }
}

/**
 * The KU31 file for a year, for an owner or administrator only (it carries
 * full personnummer). Refused while anything blocks it; the refusal lists
 * the blockers.
 */
export async function generateKu31File(ctx: OperationContext, year: number): Promise<OperationOutcome<Ku31File>> {
  const forbidden = await requireCompanyAdmin(ctx, 'Bara ägare och administratörer kan hämta KU31-filen: den innehåller personnummer.')
  if (forbidden) return forbidden
  const status = await loadKu31Status(ctx, year)
  if (!status.ready) {
    return { ok: false, code: 'KU31_NOT_READY', details: { blockers: status.blockers }, messageSv: status.blockers.map((b) => b.message_sv).join(' ') }
  }
  const reported = status.recipients.filter((r) => r.reported)
  const [company, specs, personnummer, parties] = await Promise.all([
    companyIdentity(ctx),
    specificationNumbers(ctx, year, reported.map((r) => r.party_id)),
    loadFullPersonnummer(ctx.companyId, reported.map((r) => r.party_id)),
    loadRegisterParties(ctx.companyId, reported.map((r) => r.party_id)),
  ])
  const settings = await loadKu31Settings(ctx, year)
  const recipients: Ku31Recipient[] = []
  for (const r of reported) {
    const who = kuRecipientIdentity(r.party_id, r.name, personnummer, parties)
    if (!who) return unreadablePersonnummer('KU31', r)
    recipients.push({ specification_number: specs.get(r.party_id)!, ...who, amount: r.reported_amount })
  }
  const carried = carriedRecipients(reported, specs)
  const borttag = await loadKuBorttag(ctx.companyId, 'KU31', year, carried)
  if (!borttag) return unreadableWithdrawal('KU31')
  const input: Ku31FileInput = {
    income_year: year,
    payer_org_number: company.org_number ?? '',
    payer_name: company.name.slice(0, 50),
    share_name: `Aktier i ${company.name}`.slice(0, 50),
    famansforetag: settings?.famansforetag === true,
    contact: { name: settings?.contact_name ?? '', phone: settings?.contact_phone ?? '', email: settings?.contact_email ?? '' },
    created_at: stockholmTimestamp(),
    program_name: KU31_PROGRAM_NAME,
    recipients,
    withdrawals: borttag.map(({ identity, specification_number }) => ({ identity, specification_number })),
  }
  const issues = validateKu31File(input)
  if (issues.length > 0) {
    // Issues name the field and the specification number, never the personnummer.
    return { ok: false, code: 'KU31_NOT_READY', details: { blockers: issues.map(({ code, field, specification_number }) => ({ code, field, specification_number })) }, messageSv: issues.map((i) => i.message_sv).join(' ') }
  }
  const xml = buildKu31Xml(input)
  await recordKuFile(ctx, 'KU31', year, carried, borttag.map((b) => b.id))
  const { error } = await ctx.supabase
    .from('ku31_filings')
    .update({ last_generated_at: new Date().toISOString(), last_generated_by: ctx.userId })
    .eq('company_id', ctx.companyId)
    .eq('income_year', year)
  if (error) ctx.log.warn('[bolaget] ku31 generated but not stamped', { companyId: ctx.companyId, year, error: error.message })
  return {
    ok: true,
    data: {
      filename: `KU31_${year}_${company.org_number}.xml`,
      xml,
      recipients: recipients.length,
      withdrawals: borttag.length,
      total_reported: sumOre(recipients.map((r) => r.amount)),
    },
  }
}
