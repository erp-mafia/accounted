import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { kontoplanToCsv } from './archive-csv'
import { vatRutaContributions } from './vat-declaration'
import { dynamicVatAccountsFromRows, type DynamicVatAccountRow } from './vat-revenue-accounts'

/**
 * The kontoplan as a file, with each account's moms setting beside it:
 * Kontoplan > Exportera and revision/kontoplan.csv in the archive.
 *
 * After a move from another system the moms setting is what goes wrong in
 * silence: an account outside BAS reports to no ruta, or to one its name
 * does not say. One row per account, with the ruta the momsdeklaration reads
 * its balance into, lets the whole chart be checked in one sheet instead of
 * one account dialog at a time.
 */

/** The chart_of_accounts columns the export reads. */
export const KONTOPLAN_EXPORT_COLUMNS =
  'account_number, account_name, account_class, is_active, sru_code, default_vat_rate, default_vat_treatment, vat_box'

export interface KontoplanExportAccount extends DynamicVatAccountRow {
  is_active: boolean
  sru_code: string | null
}

export interface KontoplanExportRow {
  account_number: string
  account_name: string
  is_active: boolean
  /** The account's momskod (default_vat_treatment), null when none is set. */
  vat_treatment: string | null
  /** The account's standard momssats as a fraction (0.25), null when none is set. */
  vat_rate: number | null
  /** The momsdeklaration ruta the account's balance is read into ('05', '20', '48'), null for none. */
  vat_ruta: string | null
  sru_code: string | null
}

/**
 * One row per account, in the order given. The ruta is read off the
 * declaration's own projection: vatRutaContributions is the list
 * rutorFromTotals folds into the filed rutor, with the company's own
 * momskoder and momsrutor (dynamicVatAccountsFromRows) over the BAS map, so
 * fed a zero balance on every account it names exactly the ruta each account
 * lands in, and no ruta for one the declaration does not read.
 */
export function kontoplanExportRows(accounts: readonly KontoplanExportAccount[]): KontoplanExportRow[] {
  const zeroTotals = new Map(accounts.map((account) => [account.account_number, { debit: 0, credit: 0 }]))
  const rutaByAccount = new Map<string, string>()
  for (const contribution of vatRutaContributions(zeroTotals, dynamicVatAccountsFromRows(accounts))) {
    rutaByAccount.set(contribution.account_number, contribution.box.replace(/^ruta/, ''))
  }
  return accounts.map((account) => ({
    account_number: account.account_number,
    account_name: account.account_name,
    is_active: account.is_active,
    vat_treatment: account.default_vat_treatment,
    vat_rate: account.default_vat_rate === null ? null : Number(account.default_vat_rate),
    vat_ruta: rutaByAccount.get(account.account_number) ?? null,
    sru_code: account.sru_code,
  }))
}

/**
 * The momskod names the account dialog shows, in Swedish like the rest of the
 * file. next-intl and the messages load when asked, not with the module.
 */
async function vatTreatmentNames(): Promise<(treatment: string) => string> {
  const [{ createTranslator }, mod] = await Promise.all([import('next-intl'), import('@/messages/sv.json')])
  const messages = ((mod as { default?: unknown }).default ?? mod) as Record<string, unknown>
  const t = createTranslator({ locale: 'sv', messages, namespace: 'chart_of_accounts' }) as unknown as {
    (key: string): string
    has(key: string): boolean
  }
  return (treatment) => (t.has(`vat_treatment_${treatment}`) ? t(`vat_treatment_${treatment}`) : treatment)
}

/** The kontoplan CSV (Swedish Excel conventions, archive-csv.ts) for the accounts given. */
export async function kontoplanCsv(accounts: readonly KontoplanExportAccount[]): Promise<string> {
  return kontoplanToCsv(kontoplanExportRows(accounts), await vatTreatmentNames())
}

/** Every account of the company's chart, active and inactive, by account number. */
export function fetchKontoplanExportAccounts(
  supabase: SupabaseClient,
  companyId: string,
): Promise<KontoplanExportAccount[]> {
  return fetchAllRows<KontoplanExportAccount>(({ from, to }) =>
    supabase
      .from('chart_of_accounts')
      .select(KONTOPLAN_EXPORT_COLUMNS)
      .eq('company_id', companyId)
      .order('account_number')
      .range(from, to),
  )
}
