import type { SupabaseClient } from '@supabase/supabase-js'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import type { CompanyCapabilities } from '@/lib/modules/capabilities'
import { readInkorgPaymentAccounts } from './payment-accounts-read'
import type { InkorgPaymentAccount } from './payment-accounts'
import { inkorgCompany, type InkorgCompany } from './startable'

/** What a page that opens Inkommande's items in focus reads about the company once per load. */
export interface InkorgFocusCompany extends InkorgCompany {
  paymentAccounts: InkorgPaymentAccount[]
}

/**
 * The company facts an opened item asks with (FocusStage): what the company
 * can start, the owner's account and the cards and other accounts no bank
 * row comes in for. Read once per page load by each page that opens items,
 * Inkommande (/inkorg) and the decision inbox (/att-gora). Never a guessed
 * form: the settings row's, else the canonical companies row's. A failed
 * read of the form offers no owner's account; a failed read of the accounts
 * offers none of them.
 */
export async function readInkorgFocusCompany(
  supabase: SupabaseClient,
  companyId: string,
  settings: { entity_type?: string | null; accounting_method?: string | null } | null | undefined,
  capabilities: Pick<CompanyCapabilities, 'packages'> | null,
): Promise<InkorgFocusCompany> {
  const [entityType, paymentAccounts] = await Promise.all([
    resolveCompanyEntityType(supabase, companyId, settings?.entity_type).catch(() => null), // unknown form: no owner's account is offered
    readInkorgPaymentAccounts(supabase, companyId).catch(() => []), // no accounts offered: the item asks as it would without them
  ])
  const { startable, ownerAccount } = inkorgCompany(capabilities, {
    entityType,
    accountingMethod: settings?.accounting_method ?? null,
  })
  return { startable, ownerAccount, paymentAccounts }
}
