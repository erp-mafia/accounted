/** The customer card in the firm's own company for a client company that has none: made from the client's own details. */
import { CreateCustomerSchema } from '@/lib/api/schemas'
import { createCustomer } from '@/lib/customers/customer-commands'
import type { Logger } from '@/lib/logger'
import type { Customer } from '@/types'
import { timeRefusal, type TimeRefusal } from '../write'
import { loadClientFacts, type InvoicingScope } from './load'

const INCOMPLETE = timeRefusal(
  'CONFLICT',
  'Klientens uppgifter räcker inte till ett kundkort. Lägg upp kunden i byråns företag och välj den här.',
  "The client's details are not enough for a customer card. Create the customer in the firm's company and choose it here.",
  { reason: 'customer_missing' },
)

export async function createClientCustomer(scope: InvoicingScope, companyId: string, options: { dryRun?: boolean; log: Logger }): Promise<Customer | TimeRefusal> {
  const facts = (await loadClientFacts(scope, [companyId])).get(companyId)
  if (!facts) return INCOMPLETE
  const settings = facts.settings ?? {}
  const given = (value: string | null | undefined) => value?.trim() || undefined
  const input = CreateCustomerSchema.safeParse({
    name: facts.name,
    customer_type: 'swedish_business',
    org_number: given(facts.org_number),
    vat_number: given(settings.vat_number),
    email: given(settings.email),
    address_line1: given(settings.address_line1),
    address_line2: given(settings.address_line2),
    postal_code: given(settings.postal_code),
    city: given(settings.city),
    country: given(settings.country) ?? 'SE',
  })
  if (!input.success) {
    options.log.warn('client details refused as a customer card', { companyId, issues: input.error.issues.map((issue) => issue.path.join('.')) })
    return INCOMPLETE
  }
  const outcome = await createCustomer({ supabase: scope.service, companyId: scope.companyId, userId: scope.userId, log: options.log }, input.data, { dryRun: options.dryRun })
  if (!outcome.ok) return INCOMPLETE
  // The dry run's card has no id: the draft is worked out for the customer the write would make.
  return (outcome.dryRun ? { ...outcome.preview, id: '' } : outcome.data) as Customer
}
