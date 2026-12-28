import type { SupabaseClient } from '@supabase/supabase-js'
import { supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import { vatRutaContributions } from '@/lib/reports/vat-declaration'
import { dynamicVatAccountsFromRows, type DynamicVatAccountRow } from '@/lib/reports/vat-revenue-accounts'
import { isDeclarationVatAccount, vmbSalesAccountOf } from '@/lib/vat/moms-box-mapping'
import type { RegistrationPurchase } from '@/lib/bookkeeping/registration-purchases'
import { getCountryName } from '@/lib/vat/country-codes'
import { fetchVatRegistration, fetchVatRegistrations } from '@/lib/vat/vat-registrations'
import {
  registrationDateRefusal,
  registrationPurchaseKind,
  registrationPurchaseRows,
  suggestedPurchaseRegistration,
  type RegistrationPurchaseHeader,
  type RegistrationPurchaseRefusal,
  type RegistrationPurchaseRow,
  type RegistrationPurchaseRowInput,
} from './registration-purchase-rules'

const log = createLogger('supplier-invoice-vat-registration')

/** What a supplier invoice under a VAT registration in another country stores, decided once for every door. */
export interface ResolvedRegistrationPurchase {
  ok: true
  purchase: RegistrationPurchase
  /** The invoice's two columns. A door names them only when there is a registration. */
  header: { vat_registration_id: string; registration_purchase: RegistrationPurchase }
  /** The registration's number, as an approver reads which country it is. */
  vatNumber: string
  /** The rates and accounts per row, in the order given. */
  rows: RegistrationPurchaseRow[]
}

export interface RegistrationPurchaseRequest extends RegistrationPurchaseHeader {
  vat_registration_id?: string | null
  /** The invoice's currency; SEK when left out. */
  currency?: string | null
}

/**
 * Whether the invoice is under one of the company's VAT registrations in
 * other countries, and then the kind of purchase, the rates and the accounts
 * it books by. Null for an ordinary Swedish invoice, which costs no query.
 *
 * The one place that decides it: the create service, the inbox conversion and
 * the MCP staging all store what this answers (the pure rules are in
 * ./registration-purchase-rules.ts). Nothing is written here.
 */
export async function resolveRegistrationPurchase(
  supabase: SupabaseClient,
  companyId: string,
  request: RegistrationPurchaseRequest,
  rows: readonly RegistrationPurchaseRowInput[],
  accountingMethod: string | null | undefined,
): Promise<ResolvedRegistrationPurchase | RegistrationPurchaseRefusal | null> {
  if (!request.vat_registration_id) {
    if (!request.registration_purchase) return null
    return {
      ok: false,
      code: 'SI_VAT_REGISTRATION_PURCHASE',
      details: { field: 'registration_purchase', reason: 'no_registration' },
    }
  }
  const registrationId = request.vat_registration_id.toLowerCase()
  const registration = (await fetchVatRegistrations(supabase, companyId)).find(
    (each) => each.vat_registration_id === registrationId,
  )
  if (!registration) {
    return {
      ok: false,
      code: 'VAT_REGISTRATION_NOT_FOUND',
      details: { vat_registration_id: request.vat_registration_id },
    }
  }
  const kind = registrationPurchaseKind(registration, request, accountingMethod)
  if (!kind.ok) return kind
  const priced = registrationPurchaseRows(registration, kind.purchase, request.currency ?? 'SEK', rows)
  if (!priced.ok) return priced
  const swedish = await swedishAccountRefusal(supabase, companyId, rows)
  if (swedish) return { ...swedish, details: { vat_registration_id: registration.vat_registration_id, ...swedish.details } }
  return {
    ok: true,
    purchase: kind.purchase,
    header: { vat_registration_id: registration.vat_registration_id, registration_purchase: kind.purchase },
    vatNumber: registration.vat_number,
    rows: priced.rows,
  }
}

type PurchaseDates = Pick<RegistrationPurchaseHeader, 'invoice_date' | 'delivery_date' | 'registration_purchase'>
type NewDates = { invoice_date?: string; delivery_date?: string }

const withNewDates = (stored: PurchaseDates, dates: NewDates): PurchaseDates => ({
  registration_purchase: stored.registration_purchase,
  invoice_date: dates.invoice_date ?? stored.invoice_date,
  delivery_date: dates.delivery_date ?? stored.delivery_date,
})

/** Whether new dates move the day a stored purchase reports its VAT on, which is the day of its verifikat. */
export const movesVatDate = (stored: PurchaseDates, dates: NewDates): boolean =>
  supplierInvoiceRegistrationDate(withNewDates(stored, dates), null) !== supplierInvoiceRegistrationDate(stored, null)

/**
 * The refusal of new dates that take a stored invoice outside the
 * registration it is under, or null. An edit that leaves the date its VAT is
 * reported on alone costs no read.
 */
export async function movedOutsideRegistration(
  supabase: SupabaseClient,
  companyId: string,
  stored: PurchaseDates & { vat_registration_id: string },
  dates: NewDates,
): Promise<RegistrationPurchaseRefusal | null> {
  if (!movesVatDate(stored, dates)) return null
  const moved = withNewDates(stored, dates)
  const registration = await fetchVatRegistration(supabase, companyId, stored.vat_registration_id)
  return registration ? registrationDateRefusal(registration, moved) : null
}

/** What an agent is told when a document points to one of the company's registrations. */
export interface VatRegistrationSuggestion {
  /** Null, with the two below: the registrations could not be read, so what the document points to is not known. */
  vat_registration_id: string | null
  country: string | null
  registration_purchase: RegistrationPurchase | null
  note: string
}

/**
 * The registration a document points to, for a door where an agent decides:
 * said, never applied (suggestedPurchaseRegistration, the rule the editor
 * starts from). The caller asks only about a document that carries another
 * country's VAT or our number there. A failed read is said too: taken as "no
 * registration", the purchase would be booked in the Swedish return.
 */
export async function vatRegistrationSuggestion(
  supabase: SupabaseClient,
  companyId: string,
  document: Parameters<typeof suggestedPurchaseRegistration>[1],
): Promise<{ suggestion: VatRegistrationSuggestion; /** The sentence on the approval card. */ message_sv: string } | null> {
  try {
    const suggested = suggestedPurchaseRegistration(await fetchVatRegistrations(supabase, companyId), document)
    if (!suggested) return null
    const { vat_registration_id, country, vat_number } = suggested.registration
    return {
      suggestion: {
        vat_registration_id,
        country,
        registration_purchase: suggested.purchase,
        note: `The company has a VAT registration abroad (${getCountryName(country, 'en')}, ${vat_number}) and this document points there. Goods bought into that country, and VAT charged there, belong in that country's return: stage again with this vat_registration_id and registration_purchase. Services bought from abroad under the main rule stay in the Swedish return, unless a fixed establishment the company has in that country buys them.`,
      },
      message_sv: `Underlaget pekar på företagets momsregistrering i ${getCountryName(country, 'sv')} (${vat_number}), men förslaget är en svensk faktura. Hör köpet till ${getCountryName(country, 'sv')} ska fakturan registreras under den registreringen.`,
    }
  } catch (err) {
    log.warn('the VAT registrations could not be read for a suggestion', err as Error, { companyId })
    return {
      suggestion: {
        vat_registration_id: null,
        country: null,
        registration_purchase: null,
        note: 'This document carries another country\'s VAT, or a VAT number of the buyer abroad, and the company\'s VAT registrations could not be read. Whether it belongs to one of them is not known: read them with gnubok_list_vat_registrations before this is approved.',
      },
      message_sv: 'Underlaget har ett annat lands moms eller momsnummer, och företagets momsregistreringar i andra länder kunde inte läsas. Kontrollera om köpet hör till någon av dem innan du godkänner.',
    }
  }
}

/**
 * The refusal of rows on an account the Swedish momsdeklaration reads, or
 * null. The purchase belongs in the other country's return, and its amount
 * on 4515 (ruta 20) or on an account with a momskod of its own would be
 * declared in Sweden too. Read through the fold the declaration itself is
 * made of, over the rows' own accounts and, for goods sold under the margin
 * scheme, the sales account that brings their cost into ruta 07 (4211: 3211).
 */
export async function swedishAccountRefusal(
  supabase: SupabaseClient,
  companyId: string,
  rows: ReadonlyArray<{ account_number: string }>,
): Promise<RegistrationPurchaseRefusal | null> {
  const accounts = [...new Set(rows.map((row) => row.account_number))]
  const { data, error } = await supabase
    .from('chart_of_accounts')
    .select('account_number, account_name, account_class, default_vat_rate, default_vat_treatment, vat_box')
    .eq('company_id', companyId)
    .in('account_number', [...accounts, ...accounts.flatMap((account) => vmbSalesAccountOf(account) ?? [])])
  if (error) throw dbError(error, 'Failed to read the accounts of the invoice rows')
  const box = swedishBoxByAccount(accounts, (data ?? []) as DynamicVatAccountRow[])
  const index = rows.findIndex((row) => box.has(row.account_number))
  if (index === -1) return null
  const account = rows[index]!.account_number
  const ruta = box.get(account) ?? null
  return {
    ok: false,
    code: 'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
    details: { field: `items[${index}].account_number`, account_number: account, box: ruta },
    messageSv: `Konto ${account} räknas in i den svenska momsdeklarationen${ruta ? ` (ruta ${ruta})` : ''}, men fakturan hör till en momsregistrering i ett annat land. Välj ett vanligt kostnads- eller lagerkonto på raden.`,
    messageEn: `Account ${account} is read by the Swedish VAT return${ruta ? ` (box ${ruta})` : ''}, but the invoice belongs to a VAT registration in another country. Book the line on an ordinary cost or stock account.`,
  }
}

/** The ruta of each account the Swedish declaration reads ('20', '48'), null for a moms account no ruta reads. */
export function swedishBoxByAccount(
  accounts: readonly string[],
  chart: readonly DynamicVatAccountRow[],
): Map<string, string | null> {
  const boxes = new Map<string, string | null>(
    accounts.filter(isDeclarationVatAccount).map((account) => [account, null]),
  )
  const zero = new Map(accounts.map((account) => [account, { debit: 0, credit: 0 }]))
  for (const contribution of vatRutaContributions(zero, dynamicVatAccountsFromRows(chart))) {
    boxes.set(contribution.account_number, contribution.box.replace(/^ruta/, ''))
  }
  return boxes
}
