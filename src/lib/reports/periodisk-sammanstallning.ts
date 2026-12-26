import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { fetchEntriesWithAccountLines } from '@/lib/bookkeeping/entry-lines'
import { chunk, formatCurrency, formatWholeKr } from '@/lib/utils'
import {
  INVOICE_SOURCED_ENTRY_TYPES,
  LINK_LOOKUP_CHUNK,
  getInvoicesExplainingJournalEntries,
} from '@/lib/core/bookkeeping/journal-entry-references'
import { MAX_CHAIN_WALK } from '@/lib/core/bookkeeping/correction-chain'
import { calculatePeriodDates, formatPeriodLabel } from './period-dates'
import {
  ACCOUNT_RUTA,
  VAT_ACCOUNTS,
  VAT_SETTLEMENT_NET_ACCOUNTS,
  calculateVatDeclaration,
} from './vat-declaration'
import { fetchDynamicVatAccounts } from './vat-revenue-accounts'
import { isEuTradeVatPrefix, normalizeCountryCode, vatNumberCountryPrefix, vatPrefixForCountry } from '@/lib/vat/country-codes'
import { looksLikeSwedishPersonalNumber, maskPersonnummer } from '@/lib/invariants/personal-number-shape'
import { VAT_NUMBER_FORMATS, type VatNumberFormat } from '@/lib/invariants/vat-number'
import { roundOre } from '@/lib/money'
import { psColumnInFile, psFileVatNumber } from './periodisk-sammanstallning-csv'

/**
 * Periodisk sammanställning (EC Sales List / SKV 5740).
 *
 * Pure projection from the general ledger: posted journal entry lines on the
 * accounts the momsdeklaration puts in rutor 39 (services, BAS 3308), 35
 * (goods, BAS 3108) and 38 (triangulation, BAS 3107) are joined back to the
 * originating invoice and customer to produce one row per (country,
 * vat_number) with three amount buckets.
 *
 * The PS is the per-buyer breakdown of rutor 35, 38 and 39, so it reads the
 * same account-to-ruta mapping the declaration does, the company's own
 * momskod on an account included (crm#1336): every line the declaration
 * counts there is either filed under a buyer or reported, never dropped.
 *
 * Notes:
 *   - Which invoice a posting belongs to is resolved through every link the
 *     register keeps (the engine's source_id, invoices.journal_entry_id,
 *     invoice_payments.journal_entry_id), so a SIE-imported sale matched to
 *     its invoice afterwards and a kontantmetod inbetalning are filed too
 *     (#2298). A storno or rättelse of such a posting is filed under the
 *     same invoice by following reverses_id / correction_of_id (#2351), so a
 *     makulerad sale nets to zero here exactly as it does in ruta 39.
 *   - A posting no invoice points at (a manual, imported or bank-booked EU
 *     sale) is filed under the buyer named on its verifikat
 *     (journal_entry_eu_buyers, set with setEuSaleBuyer in
 *     ./eu-sale-buyer.ts), inherited along its storno/rättelse chain the
 *     way an invoice link is. Without one it has no buyer VAT number to file
 *     it under. It cannot be filed,
 *     but the declaration counts it, so it is reported as an
 *     UNATTRIBUTED_EU_SALE naming the verifikat (crm#1336): blocking on
 *     ruta 35/38 (goods are always reported per buyer), a warning on ruta
 *     39 (a service is owed a row only when the buyer has a VAT number and
 *     it is taxed in the buyer's country). Before, it was left out silently
 *     and the report could read "no EU sales" while ruta 39 held the sale.
 *   - Account 3305/3105 (non-EU export) are NOT in this report: they go to
 *     Ruta 36/40 only.
 *   - Trepartshandel (3107) is included so the report works if someone posts
 *     there manually; the invoicing UI doesn't post there today (v2).
 *   - Avropslager codes X/Y/Z are deferred to v2: the CSV serializer asserts
 *     only numeric amounts in v1.
 */

export type PsPeriodType = 'monthly' | 'quarterly'

export interface PsRow {
  country: string              // 2-char, the VAT number's own country code (EL for Grekland)
  vatNumber: string            // normalized, no country prefix
  services: number             // typ 3 (account 3308), hela kronor
  goods: number                // typ 1 (account 3108)
  triangulation: number        // typ 2 (account 3107)
  /**
   * The columns with sales or credits for this buyer in the period. The file
   * writes such a column even when it nets to 0 kr ("Om det sammanlagda
   * beloppet blir 0 kronor anger du 0") and leaves the others empty ("Om du
   * inte har haft någon försäljning ska du markera med ett semikolon i
   * kolumnen"), Skatteverket, "Lämna periodisk sammanställning med
   * filöverföring".
   */
  booked: { services: boolean; goods: boolean; triangulation: boolean }
  /** The first of `customers`, for a caller that reads one card. */
  customerId: string | null
  customerName: string | null
  /**
   * Every customer card with a sale or kreditfaktura on this row, in the
   * order met. A row is one VAT number ("Varje VAT-nummer får bara förekomma
   * en gång i den periodiska sammanställningen", Skatteverket, "Periodisk
   * sammanställning för varor och tjänster"), so cards that share a number
   * share the row and its sums.
   */
  customers: Array<{ id: string; name: string }>
  hasBlockingIssue: boolean
}

export type PsWarningCode =
  | 'MISSING_COUNTRY'
  | 'MISSING_VAT_NUMBER'
  /** A customer card's VAT number that cannot be one, whoever holds it. */
  | 'INVALID_VAT_NUMBER'
  | 'VIES_UNVALIDATED'
  | 'COUNTRY_PREFIX_MISMATCH'
  | 'NON_EU_COUNTRY_ON_EU_ACCOUNT'
  | 'CUSTOMER_NOT_FOUND'
  /** A buyer whose only postings in the period are bookings their own storno or rättelse takes out: no sale. */
  | 'ZERO_NET_EXCLUDED'
  | 'GOODS_SOLD_WITH_QUARTERLY_PERIOD'
  /** One verifikat linked to invoices of different customers: cannot be split per customer. */
  | 'MIXED_CUSTOMER_SETTLEMENT'
  /** A posted EU sale the declaration counts but no invoice names a buyer for. */
  | 'UNATTRIBUTED_EU_SALE'
  /** A bucket's total differs from the ruta the declaration counts for the same dates. */
  | 'RUTA_DIFFERENCE'

export interface PsWarning {
  level: 'error' | 'warning'
  code: PsWarningCode
  /** In Swedish. */
  message: string
  /** The same in English, on a finding that has it. */
  messageEn?: string
  customerId?: string
  customerName?: string
  invoiceId?: string
  /** The verifikat a MIXED_CUSTOMER_SETTLEMENT, UNATTRIBUTED_EU_SALE or named-buyer warning is about. */
  journalEntryId?: string
  /** Its voucher label ("A66"). */
  voucher?: string
  /** The momsdeklaration ruta an UNATTRIBUTED_EU_SALE or RUTA_DIFFERENCE is about. */
  ruta?: '35' | '38' | '39'
  /**
   * How the buyer is added for an UNATTRIBUTED_EU_SALE, or chosen again for a
   * buyer named on the verifikat that the list can no longer file under:
   * name the buyer on the verifikat (gnubok_set_eu_sale_buyer, or Välj köpare
   * on the report), which files the sale under that customer's VAT number
   * under either accounting method. Before, this named
   * register_booked_invoice, which refuses every kontantmetod company.
   */
  resolveWith?: 'set_eu_sale_buyer'
  amount?: number
}

export interface PeriodiskSammanstallningReport {
  period: {
    type: PsPeriodType
    year: number
    period: number
    start: string
    end: string
    label: string
  }
  rows: PsRow[]
  warnings: PsWarning[]
  totals: {
    services: number
    goods: number
    triangulation: number
    grand: number
    rowCount: number
  }
  reconciliation: {
    ruta39: number | null
    ruta35: number | null
    ruta38: number | null
    matches: boolean | null
    tolerance: number
  }
}

/** ISO 3166-1 alpha-2 codes for EU member states (post-Brexit, excl. UK). */
const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
  'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT',
  'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK',
])

/**
 * The ISO code of a buyer country this list files without a country
 * warning: a member state other than Sweden, else null. The write path that
 * names a buyer on a verifikat (eu-sale-buyer.ts) refuses any other, so what
 * it accepts is what this report files.
 */
export function psBuyerCountry(country: string | null | undefined): string | null {
  const iso = normalizeCountryCode(country)
  return iso && iso !== 'SE' && EU_COUNTRIES.has(iso) ? iso : null
}

/**
 * Whether the card can be the named buyer of a sale on this list: a VAT
 * number beyond its country prefix (normalizeVatNumber) and a member state
 * other than Sweden. setEuSaleBuyer names only such a card, and the close
 * check counts a named buyer whose card no longer is one as no buyer. A
 * number that cannot be right still names the buyer: it is corrected on the
 * card, and the list says so (INVALID_VAT_NUMBER).
 */
export function isPsBuyerCard(card: { country: string | null; vat_number: string | null }): boolean {
  return normalizeVatNumber(card.vat_number) !== '' && psBuyerCountry(card.country) !== null
}

type PsBucket = 'services' | 'goods' | 'triangulation'

/** The momsdeklaration ruta each PS bucket breaks down per buyer. */
const RUTA_TO_BUCKET: Readonly<Record<string, PsBucket>> = {
  ruta39: 'services',
  ruta35: 'goods',
  ruta38: 'triangulation',
}

const BUCKET_RUTA: Readonly<Record<PsBucket, '35' | '38' | '39'>> = { services: '39', goods: '35', triangulation: '38' }

/**
 * The company's PS accounts and the bucket each feeds, resolved the way the
 * declaration resolves its rutor (and the ruta drill-down inverts them): the
 * fixed BAS map minus the accounts the company classified itself, then the
 * company's own classification. A hardcoded 3308/3108/3107 list missed every
 * EU sale on an account the company gave an EU momskod, while ruta 35/39 kept it.
 */
export async function resolvePsAccountBuckets(
  supabase: SupabaseClient,
  companyId: string,
): Promise<Map<string, PsBucket>> {
  const dynamic = await fetchDynamicVatAccounts(supabase, companyId)
  const buckets = new Map<string, PsBucket>()
  for (const [account, mapping] of Object.entries(ACCOUNT_RUTA)) {
    const bucket = RUTA_TO_BUCKET[mapping.box]
    if (bucket && !dynamic.explicitAccounts.has(account)) buckets.set(account, bucket)
  }
  for (const [account, mapping] of dynamic.mappingByAccount) {
    const bucket = RUTA_TO_BUCKET[mapping.box]
    if (bucket) buckets.set(account, bucket)
  }
  return buckets
}

/** get_vat_ruta_source_lines caps a page at 501 rows. */
const SOURCE_LINES_PAGE = 500

/**
 * Ids of the verifikat the momsdeklaration counts on these accounts in the
 * period. Read through get_vat_ruta_source_lines, the ruta drill-down's RPC,
 * with the declaration's own settlement-shape parameters, so it drops what
 * the figure drops (the posted bokslut, momsredovisningar, the kontantmetod
 * cut-off reversals) and nothing else. There is deliberately no TypeScript
 * copy of those exclusions.
 */
async function fetchDeclaredEntryIds(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  accounts: string[],
): Promise<Set<string>> {
  const ids = new Set<string>()
  let cursor: { date: string; voucher: number; entryId: string; lineId: string } | null = null
  for (;;) {
    const { data, error } = await supabase.rpc('get_vat_ruta_source_lines', {
      p_company_id: companyId,
      p_start: start,
      p_end: end,
      p_accounts: accounts,
      p_ruta_accounts: VAT_ACCOUNTS,
      p_net_accounts: VAT_SETTLEMENT_NET_ACCOUNTS,
      p_cursor_date: cursor?.date ?? null,
      p_cursor_voucher_number: cursor?.voucher ?? null,
      p_cursor_entry_id: cursor?.entryId ?? null,
      p_cursor_line_id: cursor?.lineId ?? null,
      p_limit: SOURCE_LINES_PAGE,
    })
    if (error) throw new Error(`get_vat_ruta_source_lines failed: ${error.message}`)
    const rows = (data ?? []) as Array<{
      line_id: string
      journal_entry_id: string
      voucher_number: number
      entry_date: string
    }>
    for (const row of rows) ids.add(row.journal_entry_id)
    if (rows.length < SOURCE_LINES_PAGE) return ids
    const last = rows[rows.length - 1]
    cursor = { date: last.entry_date, voucher: last.voucher_number, entryId: last.journal_entry_id, lineId: last.line_id }
  }
}

/**
 * Whether the momsdeklaration counts this verifikat on one of these EU-sale
 * accounts on its own date: the read the unattributed findings filter on, so
 * a buyer is only ever named on a sale the declaration has (not on the posted
 * bokslut or a momsredovisning that moves the same accounts).
 */
export async function declarationCountsEntry(
  supabase: SupabaseClient,
  companyId: string,
  entry: { id: string; entry_date: string },
  accounts: string[],
): Promise<boolean> {
  const declared = await fetchDeclaredEntryIds(supabase, companyId, entry.entry_date, entry.entry_date, accounts)
  return declared.has(entry.id)
}

interface RawEntryLine {
  account_number: string
  debit_amount: number | string | null
  credit_amount: number | string | null
}

interface RawEntry {
  id: string
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
  status: string
  source_type: string | null
  source_id: string | null
  /** Storno: the entry this one cancels; its invoice explains this one too. */
  reverses_id: string | null
  /** Rättelse: the entry this one replaces; likewise. */
  correction_of_id: string | null
  /** Only the PS-account lines: the embed is filtered on account_number. */
  journal_entry_lines: RawEntryLine[] | null
}

type FlatLine = RawEntryLine & { entry: RawEntry }

interface RawCustomer {
  id: string
  name: string
  country: string | null
  vat_number: string | null
  vat_number_validated: boolean | null
  vat_number_validated_at: string | null
}

interface RawInvoice {
  id: string
  customer_id: string | null
  customer: RawCustomer | null
}

/**
 * Whitespace, dots, hyphens in any of their forms (every dash, Pd, and the
 * minus sign) and the invisible characters a paste can carry (Cf: the soft
 * hyphen, a zero-width space, a direction mark), which would make a number
 * that reads right one that is not.
 */
const VAT_NUMBER_SEPARATORS = /[\s.\p{Pd}\p{Cf}\u2212]/gu

/**
 * A buyer VAT number as the file takes it, its country prefix kept: the
 * hyphens, dots and whitespace a person types between digit groups left
 * out, upper-cased. "Köparens VAT-nummer består av landskoden med två
 * bokstäver, följd av upp till tolv tecken. Giltiga tecken är siffrorna 0-9
 * och bokstäverna A-Z. Du ska inte ta med eventuella bindestreck, punkter
 * eller mellanslag." (Skatteverket, "Periodisk sammanställning för varor och
 * tjänster"). A hyphen pasted as another dash character (a dash, a minus
 * sign or a soft hyphen) is one too; the Latin-1 file would turn it into a
 * control byte. The number the file writes and the prefix the card's
 * country is checked against are both read from this.
 */
function vatNumberAsFiled(raw: string): string {
  return raw.replace(VAT_NUMBER_SEPARATORS, '').toUpperCase()
}

/**
 * The buyer VAT number the file writes after the country code: the number
 * as filed (vatNumberAsFiled) without its optional leading country prefix.
 *
 * Examples:
 *   "SE556677889901" → "556677889901"
 *   "  de 123456789  " → "123456789"
 *   "BE 0123.456.749" → "0123456749"
 *   "el123" → "123"
 */
export function normalizeVatNumber(raw: string | null | undefined): string {
  if (!raw) return ''
  const stripped = vatNumberAsFiled(raw)
  // Skatteverket prefixes are two letters; EL is intentionally treated the same.
  if (/^[A-Z]{2}/.test(stripped)) return stripped.slice(2)
  return stripped
}

/**
 * The country code a buyer's VAT number is filed under: the one the number
 * itself opens with, since that is where it is registered, whatever country
 * the card's address is in (a Swiss company registered in Germany, Northern
 * Ireland's XI, Monaco's French numbers). A number typed without one takes
 * the card's country's. The file never carries a number nobody typed: before,
 * the card's country replaced whatever two letters the number opened with, so
 * "GB123456789" on a German card was filed as DE123456789.
 */
export function filedCountryCode(rawVat: string, isoCountry: string): string {
  return vatPrefixForCountry(vatNumberCountryPrefix(vatNumberAsFiled(rawVat)) ?? isoCountry)
}

/**
 * What follows the country code where no member state's own form says: a code
 * without one in VAT_NUMBER_FORMATS (XI), or no member state's at all. "Följd
 * av upp till tolv tecken. Giltiga tecken är siffrorna 0-9 och bokstäverna
 * A-Z" (Skatteverket, "Periodisk sammanställning för varor och tjänster");
 * past twelve the e-tjänst refuses the whole file.
 */
const ANY_VAT_NUMBER: VatNumberFormat = {
  pattern: /^[0-9A-Z]{2,12}$/,
  sv: 'högst 12 siffror och bokstäver',
  en: 'at most 12 digits and letters',
}

/** What is wrong with a buyer's VAT number, as the end of the finding's sentence in Swedish and English. */
interface VatNumberFault {
  level: PsWarning['level']
  sv: string
  en: string
}

/**
 * Why a VAT number, as the file writes it, cannot be a buyer's in another EU
 * country, or null when it can: it is another member state's (or XI), in the
 * form that state's numbers have (VAT_NUMBER_FORMATS, which the app asks
 * before it asks VIES). Only the published form, so a number that can be
 * right is never held back; whether it is right, VIES answers.
 *
 * An error when there is a number to correct on the card. A buyer who is
 * Swedish or outside the EU has none, however the card is corrected, and the
 * file must not wait for what cannot be given (a kreditfaktura does not take
 * the row out of the file), so that is a warning, as the country is.
 */
function vatNumberFault(code: string, inFile: string, cardCode: string): VatNumberFault | null {
  const number = inFile.slice(code.length)
  const format = (countryCode: string) => VAT_NUMBER_FORMATS[countryCode] ?? ANY_VAT_NUMBER
  if (isEuTradeVatPrefix(code) && format(code).pattern.test(number)) return null

  // It should be a number of the state it opens with, or of the card's.
  const states = Array.from(new Set([code, cardCode])).filter(isEuTradeVatPrefix)
  if (states.length === 0 && code.length === 2 && ANY_VAT_NUMBER.pattern.test(number)) {
    return {
      level: 'warning',
      sv: 'det är inte från ett annat EU-land. Kontrollera kunden och bokföringen',
      en: 'it is not from another EU country. Check the customer and the booking',
    }
  }
  const sv = states.map((state) => `${state} följt av ${format(state).sv}`).join(', eller ')
    || `landskoden med två bokstäver följd av ${ANY_VAT_NUMBER.sv}`
  const en = states.map((state) => `${state} followed by ${format(state).en}`).join(', or ')
    || `the two-letter country code followed by ${ANY_VAT_NUMBER.en}`
  return {
    level: 'error',
    sv: `det ska vara ${sv}. Rätta numret på kundkortet`,
    en: `it should be ${en}. Correct it on the customer card`,
  }
}

/**
 * A card's VAT number as a finding names it: as typed, but a Swedish one
 * without its digits, since a sole trader's is the owner's personnummer.
 */
function shownVatNumber(code: string, rawVat: string): { sv: string; en: string } {
  if (code === 'SE') return { sv: 'ett svenskt VAT-nummer', en: 'a Swedish VAT number' }
  const typed = looksLikeSwedishPersonalNumber(rawVat) ? maskPersonnummer(rawVat) : rawVat.trim()
  return { sv: `VAT-nummer "${typed}"`, en: `VAT number "${typed}"` }
}

/**
 * Whole kronor, as the file takes them ("Ange inte ören"): to the öre first
 * (roundOre), so a sum of öre amounts rounds by its decimal value, not its
 * binary one (15 319,77 + 11 564,97 + 256,76 kr is 27 142, not 27 141).
 */
function wholeKronor(value: number): number {
  return Math.round(roundOre(value))
}

/** Voucher label for messages ("A123"), or the id when the entry has none. */
function voucherLabel(entry: RawEntry): string {
  return entry.voucher_number ? formatVoucher(entry) : entry.id
}

/** Net credit of the entry's PS-account lines: what the file would carry. */
function entryNet(entry: RawEntry): number {
  let net = 0
  for (const line of entry.journal_entry_lines ?? []) {
    net += (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)
  }
  return net
}

/**
 * Who a linked invoice is filed under: the customer row plus the (country,
 * VAT number) pair its PS row would carry. Two invoices agree only when all
 * of it agrees; an invoice that could not be loaded is its own unknown party.
 */
function customerIdentity(invoice: RawInvoice | undefined, invoiceId: string): string {
  const customer = invoice?.customer
  if (!customer) return `unknown:${invoiceId}`
  const country = (customer.country ?? '').trim().toUpperCase()
  return `${customer.id}|${country}|${normalizeVatNumber(customer.vat_number)}`
}

/**
 * The entry a storno or rättelse chain starts at, within the fetched period:
 * the unattributed lines of an original, its storno and its correction are
 * one sale and net together, as they do in ruta 39.
 */
function chainRoot(entry: RawEntry, byId: Map<string, RawEntry>): RawEntry {
  const seen = new Set<string>([entry.id])
  let current = entry
  for (;;) {
    const parentId = current.reverses_id ?? current.correction_of_id
    const parent = parentId ? byId.get(parentId) : undefined
    if (!parent || seen.has(parent.id)) return current
    seen.add(parent.id)
    current = parent
  }
}

/**
 * The booking chain a verifikat belongs to: its chain's first verifikat in
 * the period, or the earlier verifikat that one points back at, so a storno
 * and a rättelse of an earlier month's sale share one chain too.
 */
function chainKey(entry: RawEntry, byId: Map<string, RawEntry>): string {
  const root = chainRoot(entry, byId)
  return root.reverses_id ?? root.correction_of_id ?? root.id
}

function byVoucherOrder(a: RawEntry, b: RawEntry): number {
  if (a.entry_date !== b.entry_date) return a.entry_date < b.entry_date ? -1 : 1
  return (a.voucher_number ?? 0) - (b.voucher_number ?? 0)
}

/**
 * One UNATTRIBUTED_EU_SALE per booking chain and column: the posted EU-sale
 * amount the declaration counts but no invoice names a buyer for. Blocking
 * for goods and trepartshandel, a warning for services (see below).
 * Whether a chain is a sale is the rule a row's columns are booked by
 * (chainKey, chainCounts), so a makulerad manual sale, or a storno and
 * rättelse of an earlier month's sale that net to 0 kr, is no finding, as
 * it would be no row; a rättelse that moves the sale to another account of
 * the same ruta stays in its column.
 */
function unattributedWarnings(
  lines: Array<FlatLine & { bucket: PsBucket }>,
  byId: Map<string, RawEntry>,
): PsWarning[] {
  const groups = new Map<string, { accounts: Set<string>; bucket: PsBucket; net: number; members: Map<string, RawEntry> }>()
  for (const line of lines) {
    const key = `${chainKey(line.entry, byId)}|${line.bucket}`
    let group = groups.get(key)
    if (!group) {
      group = { accounts: new Set(), bucket: line.bucket, net: 0, members: new Map() }
      groups.set(key, group)
    }
    group.net += (Number(line.credit_amount) || 0) - (Number(line.debit_amount) || 0)
    group.accounts.add(line.account_number)
    group.members.set(line.entry.id, line.entry)
  }

  const warnings: PsWarning[] = []
  for (const group of groups.values()) {
    if (!chainCounts(group.net)) continue
    const amount = roundOre(group.net)
    const members = Array.from(group.members.values()).sort(byVoucherOrder)
    // The verifikat to act on: the latest one still posted (a correction
    // rather than the original it replaced).
    const live = members.filter((e) => e.status === 'posted').pop() ?? members[members.length - 1]
    const what =
      `Verifikat ${members.map(voucherLabel).join(', ')} (${live.entry_date}) bokför ${formatCurrency(amount)} ` +
      `på konto ${LIST_SV.format(Array.from(group.accounts).sort())} (ruta ${BUCKET_RUTA[group.bucket]}) ` +
      'utan någon köpare med VAT-nummer'
    // Services: a PS row is owed only when the buyer has a VAT number and the
    // service is taxed in the buyer's country, so ruta 39 may legitimately
    // differ from the list; the file stays allowed. Goods and trepartshandel
    // (ruta 35/38): every such sale is reported per buyer and the
    // exemption rests on it, so the file is refused until it is.
    warnings.push(group.bucket === 'services'
      ? {
          level: 'warning',
          code: 'UNATTRIBUTED_EU_SALE',
          message:
            `${what}, så sammanställningen kan vara ofullständig. Om köparen har ett VAT-nummer och tjänsten ` +
            'beskattas i köparens land ska köparen redovisas: välj köparen på verifikatet, eller lägg till ' +
            'raden i Skatteverkets e-tjänst.',
          journalEntryId: live.id,
          voucher: voucherLabel(live),
          ruta: BUCKET_RUTA[group.bucket],
          resolveWith: 'set_eu_sale_buyer',
          amount,
        }
      : {
          level: 'error',
          code: 'UNATTRIBUTED_EU_SALE',
          message:
            `${what}. Försäljningen ingår i momsdeklarationen men saknas i sammanställningen, och en EU-varuförsäljning ` +
            'ska alltid redovisas per köpare. Välj köparen på verifikatet, eller lämna sammanställningen i ' +
            'Skatteverkets e-tjänst och ta med köparen där.',
          journalEntryId: live.id,
          voucher: voucherLabel(live),
          ruta: BUCKET_RUTA[group.bucket],
          resolveWith: 'set_eu_sale_buyer',
          amount,
        })
  }
  return warnings
}

/**
 * The ledger side of the PS for [start, end]: the company's PS accounts, the
 * posted verifikat on them and the register invoices that explain each one.
 */
interface PsLedger {
  accountBuckets: Map<string, PsBucket>
  psAccounts: string[]
  entries: RawEntry[]
  invoiceIdsByEntry: Map<string, string[]>
  /** Customer id per entry no invoice explains but whose chain names a buyer. */
  buyerByEntry: Map<string, string>
  /** The verifikat the declaration counts on the PS accounts, when already read. */
  declared: Set<string> | null
}

interface ChainLinks {
  reverses_id: string | null
  correction_of_id: string | null
}

/** The entry a storno or correction points back at: the link invoice attribution and correctionChainRoot follow. */
function parentOf(entry: ChainLinks): string | null {
  return entry.correction_of_id ?? entry.reverses_id ?? null
}

/**
 * The buyer named on each of these verifikat (journal_entry_eu_buyers), for
 * the EU sales no register invoice explains. A buyer is stored on the
 * original of a rättelse chain (setEuSaleBuyer writes the root), so each
 * entry walks back over correction_of_id / reverses_id, fetching parents
 * outside the period by id, and takes the nearest buyer on the way: its own
 * first. Capped at MAX_CHAIN_WALK hops like the invoice attribution, so a
 * storno, its correction and the original are filed under one buyer and net
 * the way ruta 39 nets them.
 */
export async function getEuSaleBuyersForEntries(
  supabase: SupabaseClient,
  companyId: string,
  entries: ReadonlyArray<{ id: string } & ChainLinks>,
  /** Entries already read (the period's), so their parents are not fetched again. */
  alsoKnown: ReadonlyArray<{ id: string } & ChainLinks> = [],
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (entries.length === 0) return result

  const known = new Map<string, ChainLinks>()
  for (const entry of [...alsoKnown, ...entries]) known.set(entry.id, entry)
  const notFound = new Set<string>()
  // Each entry's chain, itself first, one hop longer per round.
  const chains = entries.map((e) => [e.id])
  const nextHop = (chain: string[]): string | null => {
    const parentId = parentOf(known.get(chain[chain.length - 1]) ?? { reverses_id: null, correction_of_id: null })
    return parentId && !chain.includes(parentId) && !notFound.has(parentId) ? parentId : null
  }
  for (let hop = 0; hop < MAX_CHAIN_WALK; hop++) {
    const missing = new Set<string>()
    for (const chain of chains) {
      const parentId = nextHop(chain)
      if (parentId && !known.has(parentId)) missing.add(parentId)
    }
    for (const ids of chunk(Array.from(missing), LINK_LOOKUP_CHUNK)) {
      const parents = await fetchAllRows<{ id: string } & ChainLinks>(({ from, to }) =>
        supabase.from('journal_entries').select('id, reverses_id, correction_of_id')
          .eq('company_id', companyId).in('id', ids)
          .order('id', { ascending: true }).range(from, to),
      )
      for (const parent of parents) known.set(parent.id, parent)
    }
    // A parent that is not there (another company's id, a broken link) ends its chain.
    for (const id of missing) if (!known.has(id)) notFound.add(id)

    let extended = false
    for (const chain of chains) {
      const parentId = nextHop(chain)
      if (!parentId) continue
      chain.push(parentId)
      extended = true
    }
    if (!extended) break
  }

  const chainIds = Array.from(new Set(chains.flat()))
  const buyerOf = new Map<string, string>()
  for (const ids of chunk(chainIds, LINK_LOOKUP_CHUNK)) {
    const links = await fetchAllRows<{ journal_entry_id: string; customer_id: string }>(({ from, to }) =>
      supabase.from('journal_entry_eu_buyers').select('journal_entry_id, customer_id')
        .eq('company_id', companyId).in('journal_entry_id', ids)
        .order('journal_entry_id', { ascending: true }).range(from, to),
    )
    for (const link of links) buyerOf.set(link.journal_entry_id, link.customer_id)
  }
  if (buyerOf.size === 0) return result
  entries.forEach((entry, i) => {
    const named = chains[i].find((id) => buyerOf.has(id))
    if (named) result.set(entry.id, buyerOf.get(named)!)
  })
  return result
}

/**
 * The period's posted and reversed verifikat with a posting on a PS account,
 * each with just those lines, ordered by id. No source_type filter: which
 * register invoice a posting belongs to is resolved through every link the
 * register keeps, not only the engine's own source columns.
 *
 * One get_entries_with_account_lines call, which reads only the days the PS
 * accounts moved. The paged PostgREST read below gives the same rows for a
 * database without the function yet; it ordered by id across every tenant's
 * entries and took over a second for a busy company's month.
 */
async function fetchPsEntries(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  psAccounts: string[],
): Promise<RawEntry[]> {
  const rows = await fetchEntriesWithAccountLines(supabase, companyId, {
    start,
    end,
    accounts: psAccounts,
    statuses: ['posted', 'reversed'],
    allLines: false,
  })
  if (rows) {
    return rows.map((row) => ({
      id: row.id,
      voucher_series: row.voucher_series,
      voucher_number: row.voucher_number,
      entry_date: row.entry_date,
      status: row.status,
      source_type: row.source_type,
      source_id: row.source_id,
      reverses_id: row.reverses_id,
      correction_of_id: row.correction_of_id,
      journal_entry_lines: row.lines.map((line) => ({
        account_number: line.account_number,
        debit_amount: line.debit_amount,
        credit_amount: line.credit_amount,
      })),
    }))
  }

  // Driven from journal_entries (company + date indexed) with the EU-revenue
  // condition as an inner embed, so only entries carrying a posting on a PS
  // account come back, with just those lines. Never the inverse shape (lines
  // with an entries embed): see lib/bookkeeping/entry-lines.ts.
  return fetchAllRows<RawEntry>(({ from, to }) =>
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, status, source_type, source_id, reverses_id, correction_of_id, journal_entry_lines!inner(account_number, debit_amount, credit_amount)')
      .eq('company_id', companyId)
      .in('status', ['posted', 'reversed'])
      .gte('entry_date', start)
      .lte('entry_date', end)
      .in('journal_entry_lines.account_number', psAccounts)
      // Stable total order for correct paging (see fetch-all.ts).
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: RawEntry[] | null; error: { message: string } | null }>,
  )
}

async function loadPsLedger(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<PsLedger> {
  const accountBuckets = await resolvePsAccountBuckets(supabase, companyId)
  const psAccounts = Array.from(accountBuckets.keys())
  const entries = await fetchPsEntries(supabase, companyId, start, end, psAccounts)

  // Which register invoice does each posting belong to? Four links; only
  // the first lives on the entry itself:
  //   1. the engine's own entries: source_id IS the invoice id;
  //   2. invoices.journal_entry_id (registration booking, backfilled);
  //   3. invoice_payments.journal_entry_id: kontantmetod inbetalning,
  //      delbetalning, and "matcha mot befintligt verifikat", which is how a
  //      SIE-imported sale gets its invoice after migration (#2298);
  //   4. reverses_id / correction_of_id: a storno or rättelse is explained by
  //      whatever explains the entry it cancels or replaces (#2351). The
  //      reversed original stays in the fetch (status 'reversed'), so its
  //      storno must be filed under the same invoice or the makulerad sale
  //      is over-reported while ruta 39 nets it to zero.
  // Following 1 alone (the old source_type filter) dropped every linked
  // import and every kontantmetod sale from the filing while the
  // account-based momsdeklaration kept showing them in ruta 39.
  // Every invoice each entry resolves to. The engine's own entries name one
  // (source_id); a linked entry may name several when one inbetalning settled
  // several invoices. All of them are kept so the report can tell "two
  // invoices, one customer" from "two customers on one posting".
  const invoiceIdsByEntry = await getInvoicesExplainingJournalEntries(supabase, companyId, entries)

  // What no invoice explains may still have its buyer named on the verifikat.
  const buyerByEntry = await getEuSaleBuyersForEntries(
    supabase,
    companyId,
    entries.filter((entry) => !invoiceIdsByEntry.get(entry.id) && !INVOICE_SOURCED_ENTRY_TYPES.has(entry.source_type ?? '')),
    entries,
  )
  // setEuSaleBuyer names a buyer only on a sale the declaration counts, but
  // an inline rättelse can change the verifikat after that. Asked again here:
  // what the declaration no longer counts is filed nowhere, as an unnamed
  // one is. The buyer row stays.
  let declared: Set<string> | null = null
  if (buyerByEntry.size > 0) {
    declared = await fetchDeclaredEntryIds(supabase, companyId, start, end, psAccounts)
    for (const id of Array.from(buyerByEntry.keys())) if (!declared.has(id)) buyerByEntry.delete(id)
  }

  return { accountBuckets, psAccounts, entries, invoiceIdsByEntry, buyerByEntry, declared }
}

/**
 * A manual, imported or bank-booked verifikat no register invoice points at
 * and no buyer is named on: there is no buyer to file it under (see the
 * header). The engine's own entries never qualify: an engine entry whose
 * invoice is gone is a data defect, reported as CUSTOMER_NOT_FOUND.
 */
function hasNoBuyer(entry: RawEntry, ledger: PsLedger): boolean {
  return !ledger.invoiceIdsByEntry.get(entry.id)
    && !INVOICE_SOURCED_ENTRY_TYPES.has(entry.source_type ?? '')
    && !ledger.buyerByEntry.has(entry.id)
}

/**
 * What the PS cannot file but the declaration counts (crm#1336). The
 * declaration decides which verifikat count (the posted bokslut zeroing 3308
 * is no sale, nor is a verifikat shaped like a momsredovisning), and only
 * those are summed into chains: a member it leaves out never cancels one it
 * counts, so it is asked whenever there is an unattributed posting.
 */
async function declaredUnattributedWarnings(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
  ledger: PsLedger,
  unattributed: Array<FlatLine & { bucket: PsBucket }>,
): Promise<PsWarning[]> {
  if (unattributed.length === 0) return []
  const byId = new Map(ledger.entries.map((entry) => [entry.id, entry]))
  const declared = ledger.declared ?? await fetchDeclaredEntryIds(supabase, companyId, start, end, ledger.psAccounts)
  return unattributedWarnings(unattributed.filter((line) => declared.has(line.entry.id)), byId)
}

/**
 * The PS's findings on any date range that the VAT close check shows for its
 * momsperiod, a helårsmoms year included, so "can I close" and the PS never
 * disagree (crm#1362):
 *   - UNATTRIBUTED_EU_SALE: the EU sales the momsdeklaration counts in rutor
 *     35, 38 and 39 that no invoice names a buyer for, and no buyer named on
 *     the verifikat that the list can file under, with the PS's own severity
 *     (error on 35/38, warning on 39);
 *   - INVALID_VAT_NUMBER: the customer cards whose VAT number cannot be right.
 */
export async function findEuSaleFindings(
  supabase: SupabaseClient,
  companyId: string,
  start: string,
  end: string,
): Promise<PsWarning[]> {
  const ledger = await loadPsLedger(supabase, companyId, start, end)
  // A named buyer counts only while its card can be filed: a card that is
  // gone, merged past the hops followed, moved to Sweden or outside the EU,
  // or without a VAT number blocks the file in the report, so here the sale
  // has no buyer and the close check says so.
  const named = await namedBuyerCards(supabase, companyId, ledger.buyerByEntry)
  for (const [entryId, customerId] of Array.from(ledger.buyerByEntry)) {
    const cardId = named.survivorOf.get(customerId) ?? null
    const card = cardId ? named.cards.get(cardId) : undefined
    if (!card || !isPsBuyerCard(card)) ledger.buyerByEntry.delete(entryId)
  }
  const { warnings, unattributed } = await fileUnderBuyers(supabase, companyId, ledger, named)
  return [
    ...(await declaredUnattributedWarnings(supabase, companyId, start, end, ledger, unattributed)),
    ...warnings.filter((w) => w.code === 'INVALID_VAT_NUMBER'),
  ]
}

/** A merge chain longer than this is followed no further (merges of merges are rare). */
const MAX_MERGE_HOPS = 5

/**
 * The card each customer lives on now: a customer merge archives the
 * duplicate and moves its invoices to the surviving card (merge_customers),
 * but leaves a buyer named on a verifikat on the duplicate. Filing it under
 * the survivor keeps one row per buyer, as the duplicate's invoices are
 * filed there too. An undone merge no longer counts. Every id maps to
 * itself when it was never merged, and to null when its chain is longer
 * than MAX_MERGE_HOPS or loops: never to a card in the middle of the chain,
 * which would file the sale apart from the survivor's invoices.
 */
export async function survivingCustomers(
  supabase: SupabaseClient,
  companyId: string,
  customerIds: ReadonlySet<string>,
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>(Array.from(customerIds, (id) => [id, id]))
  let frontier = Array.from(customerIds)
  for (let hop = 0; frontier.length > 0; hop++) {
    const survivors = new Map<string, string>()
    for (const ids of chunk(frontier, LINK_LOOKUP_CHUNK)) {
      const merges = await fetchAllRows<{ id: string; merged_id: string; survivor_id: string }>(({ from, to }) =>
        supabase.from('customer_merges').select('id, merged_id, survivor_id')
          .eq('company_id', companyId).in('merged_id', ids).is('undone_at', null)
          .order('id', { ascending: true }).range(from, to),
      )
      for (const merge of merges) survivors.set(merge.merged_id, merge.survivor_id)
    }
    if (survivors.size === 0) break
    // Past the last hop followed, a card that was merged on is unresolved.
    for (const [original, current] of result) {
      const next = current === null ? undefined : survivors.get(current)
      if (next) result.set(original, hop < MAX_MERGE_HOPS ? next : null)
    }
    if (hop >= MAX_MERGE_HOPS) break
    frontier = Array.from(new Set(survivors.values()))
  }
  return result
}

interface NamedBuyerCards {
  survivorOf: Map<string, string | null>
  cards: Map<string, RawCustomer>
}

/**
 * The card each buyer named on a verifikat is filed under: its survivor
 * (survivingCustomers; null when the merge chain does not resolve) and that
 * card's row, read the same way for the report and the close check.
 */
async function namedBuyerCards(
  supabase: SupabaseClient,
  companyId: string,
  buyerByEntry: ReadonlyMap<string, string>,
): Promise<NamedBuyerCards> {
  const survivorOf = await survivingCustomers(supabase, companyId, new Set(buyerByEntry.values()))
  const survivorIds = new Set(Array.from(survivorOf.values()).filter((id): id is string => id !== null))
  const cards = new Map<string, RawCustomer>()
  for (const ids of chunk(Array.from(survivorIds), LINK_LOOKUP_CHUNK)) {
    const customers = await fetchAllRows<RawCustomer>(({ from, to }) =>
      supabase
        .from('customers')
        .select('id, name, country, vat_number, vat_number_validated, vat_number_validated_at')
        .eq('company_id', companyId)
        .in('id', ids)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: RawCustomer[] | null; error: { message: string } | null }>,
    )
    for (const customer of customers) cards.set(customer.id, customer)
  }
  return { survivorOf, cards }
}

interface Accumulator {
  country: string
  vatNumber: string
  /** Every customer card filed on this row, id to name, in the order met. */
  cards: Map<string, string>
  /** The cards with a posting that counts (chainCounts): the row's customers. */
  counted: Set<string>
  services: number
  goods: number
  triangulation: number
  blocking: boolean
  /** True once we've seen any non-zero posting, even if it later nets to zero. */
  sawActivity: boolean
  /**
   * Per column, the net of each booking chain (a verifikat with its stornos
   * and rättelser, see chainKey) in the period. A chain that nets to 0 is no
   * sale, so a column is booked only when one of its chains does not.
   */
  chainNets: Record<PsBucket, Map<string, number>>
}

/**
 * Whether a booking chain counts: it does not net to 0 in the whole kronor the
 * file is in, so a booking its own storno or rättelse takes out is no sale,
 * and a rättelse that moves a sale by öre is no sale either.
 */
function chainCounts(net: number): boolean {
  return wholeKronor(net) !== 0
}

/** Whether a column had a sale or a kreditfaktura: a chain of its that counts. */
function chainsBooked(nets: Map<string, number>): boolean {
  for (const net of nets.values()) if (chainCounts(net)) return true
  return false
}

/**
 * A posting filed under a customer card, with what the file needs from that
 * card and does not have. Settled once the period is summed: it stands only
 * while its chain counts on its row.
 */
interface CardPosting {
  acc: Accumulator
  bucket: PsBucket
  chain: string
  cardId: string
  findings: PsWarning[]
  blocking: boolean
}

const LIST_SV = new Intl.ListFormat('sv', { type: 'conjunction' })

/**
 * The ledger's postings filed under their buyers: the rows as they add up,
 * what stops a card's row from being filed, and the postings no buyer is
 * known for. Read for the report and, over its own dates, for the VAT close
 * check, so the two answer alike.
 */
async function fileUnderBuyers(
  supabase: SupabaseClient,
  companyId: string,
  ledger: PsLedger,
  /** The named buyers' cards, when already read. */
  named?: NamedBuyerCards,
): Promise<{
  accumulators: Map<string, Accumulator>
  warnings: PsWarning[]
  unattributed: Array<FlatLine & { bucket: PsBucket }>
}> {
  const { accountBuckets, entries, invoiceIdsByEntry, buyerByEntry } = ledger

  const allInvoiceIds = new Set<string>()
  for (const ids of invoiceIdsByEntry.values()) for (const id of ids) allInvoiceIds.add(id)

  const invoiceMap = new Map<string, RawInvoice>()
  for (const ids of chunk(Array.from(allInvoiceIds), LINK_LOOKUP_CHUNK)) {
    const invoices = await fetchAllRows<RawInvoice>(({ from, to }) =>
      supabase
        .from('invoices')
        .select(`
          id,
          customer_id,
          customer:customers (
            id,
            name,
            country,
            vat_number,
            vat_number_validated,
            vat_number_validated_at
          )
        `)
        .eq('company_id', companyId)
        .in('id', ids)
        // Stable total order for correct paging (see fetch-all.ts).
        .order('id', { ascending: true })
        .range(from, to) as unknown as PromiseLike<{ data: RawInvoice[] | null; error: { message: string } | null }>,
    )
    for (const inv of invoices) invoiceMap.set(inv.id, inv)
  }

  // The buyers named on verifikat no invoice explains, each on the card it
  // was merged into, if any.
  const { survivorOf, cards: buyerMap } = named ?? await namedBuyerCards(supabase, companyId, buyerByEntry)

  // One flat line list with its parent entry, in entry-id then line order.
  const lines: FlatLine[] = []
  for (const entry of entries) {
    for (const line of entry.journal_entry_lines ?? []) lines.push({ ...line, entry })
  }

  const accumulators = new Map<string, Accumulator>()
  const warnings: PsWarning[] = []
  const cardPostings: CardPosting[] = []
  // Verifikat already reported as MIXED_CUSTOMER_SETTLEMENT: one warning per
  // verifikat, not one per line.
  const mixedReported = new Set<string>()
  // Postings no register invoice points at: no buyer to file them under.
  const unattributed: Array<FlatLine & { bucket: PsBucket }> = []
  const byId = new Map(entries.map((entry) => [entry.id, entry]))

  for (const line of lines) {
    const bucket = accountBuckets.get(line.account_number)
    if (!bucket) continue
    const invoiceIds = invoiceIdsByEntry.get(line.entry.id)
    // No buyer to file it under: reported below instead. An engine entry
    // whose invoice is gone falls through to CUSTOMER_NOT_FOUND below.
    if (hasNoBuyer(line.entry, ledger)) {
      unattributed.push({ ...line, bucket })
      continue
    }

    // One posting, several invoices (a deposit settling more than one): fine
    // while they are the same customer, undecidable when they are not. The
    // ledger cannot split the line per customer, so the verifikat is kept out
    // of the file and reported as blocking, the way CUSTOMER_NOT_FOUND is.
    if (invoiceIds && invoiceIds.length > 1) {
      const customers = new Set(invoiceIds.map((id) => customerIdentity(invoiceMap.get(id), id)))
      if (customers.size > 1) {
        if (!mixedReported.has(line.entry.id)) {
          mixedReported.add(line.entry.id)
          warnings.push({
            level: 'error',
            code: 'MIXED_CUSTOMER_SETTLEMENT',
            message:
              `Verifikat ${voucherLabel(line.entry)} är kopplat till fakturor från ${customers.size} olika kunder ` +
              'och kan inte fördelas per kund i sammanställningen. Kontrollera kopplingarna innan inlämning.',
            journalEntryId: line.entry.id,
            amount: entryNet(line.entry),
          })
        }
        continue
      }
    }
    const invoice = invoiceIds ? invoiceMap.get(invoiceIds[0]) ?? null : null
    // No invoice explains it, so the buyer named on the verifikat does.
    const namedBuyerId = invoiceIds ? undefined : buyerByEntry.get(line.entry.id)

    const debit = Number(line.debit_amount) || 0
    const credit = Number(line.credit_amount) || 0
    const net = credit - debit
    const chain = chainKey(line.entry, byId)

    // A named buyer whose merge chain is not resolved has no card to file under.
    const namedCard = namedBuyerId ? survivorOf.get(namedBuyerId) ?? null : null
    const customer = namedBuyerId
      ? (namedCard ? buyerMap.get(namedCard) ?? null : null)
      : invoice?.customer ?? null

    if (!customer) {
      warnings.push({
        level: 'error',
        code: 'CUSTOMER_NOT_FOUND',
        message: !namedBuyerId
          ? 'Kund saknas på faktura. Kontakta support innan inlämning.'
          : namedCard
            ? `Köparen som valts på verifikat ${voucherLabel(line.entry)} finns inte längre. Välj köparen igen innan inlämning.`
            : `Köparen som valts på verifikat ${voucherLabel(line.entry)} är sammanslagen med andra kunder i fler led än ` +
              'rapporten följer, så kunden den redovisas under går inte att avgöra. Välj köparen igen innan inlämning.',
        invoiceId: invoice?.id,
        ...(namedBuyerId
          ? { journalEntryId: line.entry.id, voucher: voucherLabel(line.entry), resolveWith: 'set_eu_sale_buyer' as const }
          : {}),
        amount: net,
      })
      bucketRow(accumulators, '??', '??', null, bucket, net, chain).blocking = true
      continue
    }

    // Rows written before 2026-09 may still hold a country name the
    // backfill could not map; a name the register knows becomes its code, an
    // unknown one is kept as typed so the warning names it.
    const isoCountry = normalizeCountryCode(customer.country) ?? (customer.country ?? '').trim().toUpperCase()
    const rawVat = customer.vat_number ?? ''
    const normalizedVat = normalizeVatNumber(rawVat)
    const vatCountry = filedCountryCode(rawVat, isoCountry)
    const cardCountry = vatPrefixForCountry(isoCountry)

    // What the file needs from the card and does not have. Raised only if
    // the posting counts on its row, decided once the period is summed.
    const findings: PsWarning[] = []
    let blocking = false

    if (!isoCountry) {
      findings.push({
        level: 'error',
        code: 'MISSING_COUNTRY',
        message: `Kund "${customer.name}" saknar land. Uppdatera kunden innan CSV laddas ner.`,
        customerId: customer.id,
        customerName: customer.name,
        invoiceId: invoice?.id,
        amount: net,
      })
      blocking = true
    } else if (namedBuyerId && !psBuyerCountry(isoCountry)) {
      // setEuSaleBuyer refuses a card outside the EU or in Sweden, but the
      // card can be changed after it was named: an error, so the file waits
      // (the non-EU warning below never blocks the CSV).
      findings.push({
        level: 'error',
        code: 'NON_EU_COUNTRY_ON_EU_ACCOUNT',
        message:
          `Köparen "${customer.name}" som valts på verifikat ${voucherLabel(line.entry)} är registrerad i ` +
          `${isoCountry}. Välj en köpare i ett annat EU-land innan inlämning.`,
        customerId: customer.id,
        customerName: customer.name,
        journalEntryId: line.entry.id,
        voucher: voucherLabel(line.entry),
        resolveWith: 'set_eu_sale_buyer',
        amount: net,
      })
      blocking = true
    } else if (!EU_COUNTRIES.has(isoCountry)) {
      findings.push({
        level: 'warning',
        code: 'NON_EU_COUNTRY_ON_EU_ACCOUNT',
        message:
          `Konto ${line.account_number} men kund "${customer.name}" i ${isoCountry} ` +
          'är inte EU-land. Kontrollera bokföringen.',
        customerId: customer.id,
        customerName: customer.name,
        invoiceId: invoice?.id,
        amount: net,
      })
      blocking = true
    }

    // Not asked where there is nothing to hold the number to (no country on
    // the card or the number: MISSING_COUNTRY), nor of a named buyer outside
    // the EU or in Sweden, where the finding above asks for another buyer.
    const fault = vatCountry && !(namedBuyerId && !psBuyerCountry(isoCountry))
      ? vatNumberFault(vatCountry, psFileVatNumber({ country: vatCountry, vatNumber: normalizedVat }), cardCountry)
      : null
    if (!normalizedVat) {
      findings.push({
        level: 'error',
        code: 'MISSING_VAT_NUMBER',
        message: `Kund "${customer.name}" saknar VAT-nummer.`,
        customerId: customer.id,
        customerName: customer.name,
        invoiceId: invoice?.id,
        amount: net,
      })
      blocking = true
    } else if (fault) {
      // The one finding on the number: a prefix off the country or a missing
      // VIES check says nothing more about one that cannot be right.
      const shown = shownVatNumber(vatCountry, rawVat)
      findings.push({
        level: fault.level,
        code: 'INVALID_VAT_NUMBER',
        message: `Kund "${customer.name}" har ${shown.sv}, som inte kan stämma: ${fault.sv} innan periodisk sammanställning lämnas.`,
        messageEn: `Customer "${customer.name}" has ${shown.en}, which cannot be right: ${fault.en} before the periodisk sammanställning is filed.`,
        customerId: customer.id,
        customerName: customer.name,
      })
      blocking = true
    } else {
      // VAT prefix check: if the VAT-number as filed starts with a country
      // code, it should match the customer.country. The file carries the
      // number's own either way, since that is where it is registered.
      if (isoCountry && vatCountry !== cardCountry) {
        findings.push({
          level: 'warning',
          code: 'COUNTRY_PREFIX_MISMATCH',
          message:
            `VAT-nr för "${customer.name}" har prefix ${vatCountry} men ` +
            `kunden är registrerad i ${isoCountry}.`,
          customerId: customer.id,
          customerName: customer.name,
          invoiceId: invoice?.id,
        })
      }

      const validatedAt = customer.vat_number_validated_at
      const stale = validatedAt
        ? (Date.now() - new Date(validatedAt).getTime()) / (1000 * 60 * 60 * 24) > 30
        : true
      if (!customer.vat_number_validated || stale) {
        findings.push({
          level: 'warning',
          code: 'VIES_UNVALIDATED',
          message:
            `Kund "${customer.name}" är inte VIES-validerad (eller validering äldre än 30 dagar). ` +
            'Verifiera mot Skatteverkets VIES-tjänst.',
          customerId: customer.id,
          customerName: customer.name,
        })
      }
    }

    const acc = bucketRow(accumulators, vatCountry || '??', normalizedVat || '??', customer, bucket, net, chain)
    cardPostings.push({ acc, bucket, chain, cardId: customer.id, findings, blocking })
  }

  // A posting counts on its row when its booking chain does there
  // (chainCounts, the rule the row's columns are booked by). One that does
  // not, a booking its own storno or rättelse takes out, is no sale and
  // leaves no row, so it raises nothing about its card and does not make the
  // card one of the row's customers. A number that cannot be right is said
  // once per card, however many sales it has: it is one thing to correct.
  const numberSaid = new Set<string>()
  for (const posting of cardPostings) {
    if (!chainCounts(posting.acc.chainNets[posting.bucket].get(posting.chain) ?? 0)) continue
    for (const finding of posting.findings) {
      if (finding.code === 'INVALID_VAT_NUMBER') {
        if (numberSaid.has(posting.cardId)) continue
        numberSaid.add(posting.cardId)
      }
      warnings.push(finding)
    }
    if (posting.blocking) posting.acc.blocking = true
    posting.acc.counted.add(posting.cardId)
  }

  return { accumulators, warnings, unattributed }
}

export async function generatePeriodiskSammanstallning(
  supabase: SupabaseClient,
  companyId: string,
  periodType: PsPeriodType,
  year: number,
  period: number,
): Promise<PeriodiskSammanstallningReport> {
  if (periodType !== 'monthly' && periodType !== 'quarterly') {
    throw new Error(`Invalid PS periodType: ${periodType}`)
  }
  if (periodType === 'monthly' && (period < 1 || period > 12)) {
    throw new Error(`Invalid monthly period: ${period}`)
  }
  if (periodType === 'quarterly' && (period < 1 || period > 4)) {
    throw new Error(`Invalid quarterly period: ${period}`)
  }

  const { start, end } = calculatePeriodDates(periodType, year, period)
  const ledger = await loadPsLedger(supabase, companyId, start, end)
  const { accumulators, warnings, unattributed } = await fileUnderBuyers(supabase, companyId, ledger)

  warnings.push(...(await declaredUnattributedWarnings(supabase, companyId, start, end, ledger, unattributed)))

  // Round and sort. A buyer whose sales in the period net to 0 kr (a sale and
  // its kreditfaktura) keeps its row, with 0 in the columns that had sales:
  // "Om det sammanlagda beloppet blir 0 kronor anger du 0" (Skatteverket,
  // "Lämna periodisk sammanställning med filöverföring"). A booking that its
  // own storno or rättelse takes out is no sale and leaves no row.
  const rows: PsRow[] = []
  for (const acc of accumulators.values()) {
    const booked = {
      services: chainsBooked(acc.chainNets.services),
      goods: chainsBooked(acc.chainNets.goods),
      triangulation: chainsBooked(acc.chainNets.triangulation),
    }
    if (!booked.services && !booked.goods && !booked.triangulation) {
      if (acc.sawActivity) {
        const names = Array.from(acc.cards.values(), (name) => `"${name}"`)
        const [first] = acc.cards
        warnings.push({
          level: 'warning',
          code: 'ZERO_NET_EXCLUDED',
          message:
            `${names.length > 1 ? `Kunderna ${LIST_SV.format(names)}` : `Kund ${names[0] ?? `"${acc.vatNumber}"`}`} ` +
            'nettar till 0 kr för perioden genom storno eller rättelse (makulering), utan försäljning eller ' +
            'kreditfaktura. Ingen rad i filen.',
          customerId: first?.[0],
          customerName: first?.[1],
        })
      }
      continue
    }
    const customers = Array.from(acc.cards, ([id, name]) => ({ id, name })).filter((card) => acc.counted.has(card.id))
    rows.push({
      country: acc.country,
      vatNumber: acc.vatNumber,
      services: wholeKronor(acc.services),
      goods: wholeKronor(acc.goods),
      triangulation: wholeKronor(acc.triangulation),
      booked,
      customerId: customers[0]?.id ?? null,
      customerName: customers[0]?.name ?? null,
      customers,
      hasBlockingIssue: acc.blocking,
    })
  }

  // Goods-sold-with-quarterly-period: blocking under SFL 35 kap. 3 §.
  // Companies selling goods intra-EU must file PS monthly; a quarterly filing
  // is structurally non-compliant and must not be exportable as CSV. Asked of
  // the columns the file writes (psColumnInFile), so a goods sale its own
  // storno or rättelse takes out is no goods sale, while one with a
  // kreditfaktura is (its 0 is in the file).
  if (periodType === 'quarterly' && rows.some((row) => psColumnInFile(row, 'goods') || psColumnInFile(row, 'triangulation'))) {
    warnings.push({
      level: 'error',
      code: 'GOODS_SOLD_WITH_QUARTERLY_PERIOD',
      message:
        'Du har varuförsäljning i perioden. Periodisk sammanställning för varor ska ' +
        'rapporteras månadsvis (35 kap. 3 § SFL). Byt period eller kontakta Skatteverket.',
    })
  }

  rows.sort((a, b) => {
    if (a.country !== b.country) return a.country.localeCompare(b.country)
    return a.vatNumber.localeCompare(b.vatNumber)
  })

  const totals = {
    services: rows.reduce((s, r) => s + r.services, 0),
    goods: rows.reduce((s, r) => s + r.goods, 0),
    triangulation: rows.reduce((s, r) => s + r.triangulation, 0),
    grand: 0,
    rowCount: rows.length,
  }
  totals.grand = totals.services + totals.goods + totals.triangulation

  return {
    period: {
      type: periodType,
      year,
      period,
      start,
      end,
      label: formatPeriodLabel(periodType, year, period),
    },
    rows,
    warnings,
    totals,
    reconciliation: {
      ruta39: null,
      ruta35: null,
      ruta38: null,
      matches: null,
      tolerance: Math.max(1, Math.ceil(rows.length / 2)),
    },
  }
}

/**
 * Adds a posting to the row it is filed on: the buyer's VAT number as the
 * file writes it (psFileVatNumber), so customer cards that share one are one
 * row with one sum per column, rounded once ("Varje VAT-nummer får bara
 * förekomma en gång i den periodiska sammanställningen. Du ska för varje
 * köpare ange det sammanlagda värdet [...]", Skatteverket, "Periodisk
 * sammanställning för varor och tjänster"). A card without a country or a
 * VAT number has no number to file under and keeps a row of its own.
 */
function bucketRow(
  map: Map<string, Accumulator>,
  country: string,
  vatNumber: string,
  customer: { id: string; name: string } | null,
  bucket: PsBucket,
  amount: number,
  /** The booking chain the posting belongs to (chainKey). */
  chain: string,
): Accumulator {
  const key = country !== '??' && vatNumber !== '??'
    ? `vat:${psFileVatNumber({ country, vatNumber })}`
    : `card:${country}|${vatNumber}|${customer?.id ?? ''}`
  let acc = map.get(key)
  if (!acc) {
    acc = {
      country,
      vatNumber,
      cards: new Map(),
      counted: new Set(),
      services: 0,
      goods: 0,
      triangulation: 0,
      blocking: false,
      sawActivity: false,
      chainNets: { services: new Map(), goods: new Map(), triangulation: new Map() },
    }
    map.set(key, acc)
  }
  if (customer && !acc.cards.has(customer.id)) acc.cards.set(customer.id, customer.name)
  acc[bucket] += amount
  const nets = acc.chainNets[bucket]
  nets.set(chain, (nets.get(chain) ?? 0) + amount)
  if (amount !== 0) acc.sawActivity = true
  return acc
}

/**
 * RUTA_DIFFERENCE findings: one per bucket whose total is off the ruta the
 * declaration counts for the same dates by more than the rounding tolerance,
 * naming the difference and the verifikat without a buyer on that ruta
 * (crm#1336). A warning, never blocking: the UNATTRIBUTED_EU_SALE findings
 * already carry the severity per sale.
 */
export function reconciliationWarnings(
  report: PeriodiskSammanstallningReport,
  rutor: { ruta39: number; ruta35: number; ruta38: number },
): PsWarning[] {
  const warnings: PsWarning[] = []
  const tolerance = report.reconciliation.tolerance
  const checks: Array<{ bucket: PsBucket; label: string; listed: number; declared: number }> = [
    { bucket: 'services', label: 'tjänster', listed: report.totals.services, declared: rutor.ruta39 },
    { bucket: 'goods', label: 'varor', listed: report.totals.goods, declared: rutor.ruta35 },
    { bucket: 'triangulation', label: 'trepartshandel', listed: report.totals.triangulation, declared: rutor.ruta38 },
  ]
  for (const { bucket, label, listed, declared } of checks) {
    const difference = declared - listed
    if (Math.abs(difference) <= tolerance) continue
    const ruta = BUCKET_RUTA[bucket]
    const missing = report.warnings.filter((w) => w.code === 'UNATTRIBUTED_EU_SALE' && w.ruta === ruta)
    const which = missing.length > 0
      ? ` Verifikat utan köparens VAT-nummer: ${missing.map((w) => `${w.voucher ?? w.journalEntryId} (${formatCurrency(w.amount ?? 0)})`).join(', ')}. ` +
        'Välj köparen på verifikatet, så redovisas försäljningen under köparen.'
      : ' Kontrollera bokföringen på EU-försäljningskontona.'
    warnings.push({
      level: 'warning',
      code: 'RUTA_DIFFERENCE',
      message:
        `Sammanställningen redovisar ${formatWholeKr(listed)} kr i ${label} men ruta ${ruta} i momsdeklarationen ` +
        `för samma period är ${formatWholeKr(declared)} kr, en skillnad på ${formatWholeKr(difference)} kr.${which}`,
      ruta,
      amount: difference,
    })
  }
  return warnings
}

/**
 * Cross-check PS totals against momsdeklaration Ruta 35/38/39 for the same
 * dates. Skatteverket matches the list against the rutor of the months it
 * covers, so a quarterly list of a monthly filer is checked against the
 * quarter's three months, which is the declaration over the quarter's dates.
 * Before, the check ran only when the two periods coincided, so a monthly
 * filer's quarterly list was never reconciled (crm#1336).
 */
export async function reconcilePsAgainstVatDeclaration(
  supabase: SupabaseClient,
  companyId: string,
  report: PeriodiskSammanstallningReport,
): Promise<PeriodiskSammanstallningReport> {
  const vat = await calculateVatDeclaration(
    supabase,
    companyId,
    report.period.type,
    report.period.year,
    report.period.period,
  )

  const rutor = {
    ruta35: Math.round(vat.rutor.ruta35),
    ruta38: Math.round(vat.rutor.ruta38 ?? 0),
    ruta39: Math.round(vat.rutor.ruta39),
  }
  const differences = reconciliationWarnings(report, rutor)

  return {
    ...report,
    warnings: [...report.warnings, ...differences],
    reconciliation: {
      ...rutor,
      matches: differences.length === 0,
      tolerance: report.reconciliation.tolerance,
    },
  }
}
