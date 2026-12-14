/**
 * A kontoplan edit that changes how the momsdeklaration reads an account
 * (its momskod, momssats or momsruta) while the account has lines in a
 * period already filed.
 *
 * The declaration reads an account's settings as they are now, not as they
 * were when the period was filed, so such an edit moves the figures of every
 * filed period the account has lines in. Filing freezes nothing
 * (./filed-period-changes.ts), and that list only follows verifikat: an edit
 * to the kontoplan moves a filed period without a trace there. The edit is
 * not refused. It goes through with a warning naming the filed periods, so
 * the person or the agent can change it back or deal with the declaration.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'
import type { AccountEditDeclarationCheck } from '@/lib/bookkeeping/chart-of-accounts-service'
import { isBasRevenueAccount } from '@/lib/bookkeeping/result-account-ranges'
import {
  dynamicVatAccountsFromRows,
  vmbMarginGroups,
  type DynamicVatAccountRow,
} from '@/lib/reports/vat-revenue-accounts'
import { vatRutaContributions } from '@/lib/reports/vat-declaration'
import { isVmbRate } from '@/lib/reports/vat-vmb-forenklad'
import type { OperationWarning } from '@/lib/operations/types'
import { filedVatPeriodsWithAccountLines, type FiledVatPeriod } from './filed-period-for-date'

/**
 * How the momsdeklaration files one account, as a key two readings compare
 * by: each ruta and side its balance lands in, read through the fold the
 * filed rutor are made of (vatRutaContributions over the account's own
 * classification), and for a ruta 07 account the momssats group förenklad
 * VMB sets its margin off in (vmbMarginGroups, with the account's own
 * momssats read as fetchVmbStatedRates reads it). A momssats that only
 * splits ruta 05 into the breakdown's base25/12/6 files nothing, so it is not
 * in the key, and a momskod that lands the account where BAS already put it
 * changes nothing.
 */
export function declarationReadingOfAccount(row: DynamicVatAccountRow): string {
  const account = row.account_number
  const lands = vatRutaContributions(new Map([[account, { debit: 0, credit: 1 }]]), dynamicVatAccountsFromRows([row]))
    .filter((contribution) => contribution.account_number === account)
    .map((contribution) => `${contribution.box}:${contribution.side}`)
  const rate = row.default_vat_rate === null ? null : Number(row.default_vat_rate)
  const vmbGroup = lands.some((landing) => landing.startsWith('ruta07:'))
    ? (vmbMarginGroups([account], (asked) => (asked === account && isVmbRate(rate) ? rate : null)).get(account)?.key ?? null)
    : null
  return JSON.stringify([lands, vmbGroup])
}

/**
 * Whether an edit sends a field the declaration reads the account by: its
 * momskod, momssats or momsruta, or the name of a sales account (class 3),
 * which places one that has neither (inferDomesticSalesRate).
 */
export function editTouchesDeclarationReading(
  accountNumber: string,
  edit: { account_name?: unknown; default_vat_rate?: unknown; default_vat_treatment?: unknown; vat_box?: unknown },
): boolean {
  if (edit.default_vat_rate !== undefined || edit.default_vat_treatment !== undefined || edit.vat_box !== undefined) return true
  return edit.account_name !== undefined && isBasRevenueAccount(accountNumber)
}

/**
 * The warning for an edit from `before` to `after` of one account, or null
 * when the declaration reads the account the same way after it, or no filed
 * period holds a line on it. A check that cannot be made says nothing,
 * logged: the edit itself never waits on it.
 */
export async function accountVatChangeFiledWarning(
  supabase: SupabaseClient,
  companyId: string,
  log: Logger,
  before: DynamicVatAccountRow,
  after: DynamicVatAccountRow,
): Promise<OperationWarning | null> {
  if (declarationReadingOfAccount(before) === declarationReadingOfAccount(after)) return null
  let periods: FiledVatPeriod[]
  try {
    periods = await filedVatPeriodsWithAccountLines(supabase, companyId, before.account_number)
  } catch (err) {
    log.warn('filed VAT period check failed on an account edit (continuing)', err as Error)
    return null
  }
  if (periods.length === 0) return null
  const named = periods.map((period) => period.tax_period).join(', ')
  return {
    code: 'ACCOUNT_VAT_CHANGE_FILED_PERIODS',
    message_sv:
      `Konto ${before.account_number} har bokförda rader i momsperioder som redan är deklarerade: ${named}. ` +
      'Den nya momsinställningen ändrar hur momsrapporten läser kontot även i de perioderna, så rapporten för dem ' +
      'kan skilja sig från det som lämnats in. Ändra tillbaka om perioderna ska läsas som när de deklarerades.',
    message_en:
      `Account ${before.account_number} has posted lines in VAT periods already filed: ${named}. ` +
      'The new VAT setting changes how the VAT report reads the account in those periods too, so their report ' +
      'can differ from what was filed. Change it back if the periods should be read as when they were filed.',
  }
}

/** The check every door hands updateAccount (lib/bookkeeping/chart-of-accounts-service.ts). */
export const FILED_VAT_DECLARATION_CHECK: AccountEditDeclarationCheck = {
  touches: editTouchesDeclarationReading,
  warning: accountVatChangeFiledWarning,
}
