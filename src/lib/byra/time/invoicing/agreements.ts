/**
 * The writes of the firm's prices: the company it invoices from with its
 * hourly price, and what each client pays.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isBookkeepingWriterRole } from '@/lib/auth/invoicer-role'
import { getCompanyRole } from '@/lib/auth/require-write'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { timeRefusal, type TimeResult } from '../write'
import { clientKey } from './compute'
import type { AgreementInput, TimeInvoicingSettingsInput } from './schemas'
import { MANAGERS_ONLY, billedIntervalsOf, loadAgreements, loadClientFacts, readInvoicingSettings, type AgreementRow, type InvoicingScope, type TimeInvoicingSettings } from './load'

/** Chooses the company the firm invoices from, and its hourly price. */
export async function saveInvoicingSettings(
  service: SupabaseClient,
  person: { teamId: string; userId: string; manages: boolean },
  input: TimeInvoicingSettingsInput,
): Promise<TimeResult<TimeInvoicingSettings>> {
  if (!person.manages) return MANAGERS_ONLY
  const role = await getCompanyRole(service, person.userId, { companyId: input.company_id })
  if (!role.ok || !isBookkeepingWriterRole(role.role)) {
    return timeRefusal('FORBIDDEN', 'Välj ett företag där du kan bokföra.', 'Choose a company you can write in.')
  }
  const current = await readInvoicingSettings(service, person.teamId)
  if (current && current.company_id !== input.company_id) {
    // Hours and fixed prices on an invoice point into the old company's books, and the customer cards of the agreements are its own.
    const [hours, periods] = await Promise.all([
      service.from('byra_time_entries').select('id').eq('team_id', person.teamId).not('invoice_id', 'is', null).limit(1),
      service.from('byra_billed_periods').select('id').eq('team_id', person.teamId).limit(1),
    ])
    if (hours.error) throw hours.error
    if (periods.error) throw periods.error
    if (hours.data.length + periods.data.length > 0) {
      return timeRefusal(
        'CONFLICT',
        'Byrån har redan fakturerat tid från ett annat företag. Kontakta oss om det ska bytas.',
        'The firm has already invoiced hours from another company. Contact us to change it.',
        { reason: 'already_invoiced_from_another_company' },
      )
    }
    const { error: clearError } = await service.from('byra_client_agreements').update({ customer_id: null }).eq('team_id', person.teamId)
    if (clearError) throw clearError
  }
  const { data, error } = await service
    .from('byra_invoicing')
    .upsert({ team_id: person.teamId, company_id: input.company_id, default_hourly_rate: input.default_hourly_rate, updated_by: person.userId }, { onConflict: 'team_id' })
    .select('company_id, default_hourly_rate')
    .single()
  if (error) throw error
  return { ok: true, data: data as TimeInvoicingSettings }
}

/** Sets what a client pays: a new agreement, or the client's own changed. */
export async function saveAgreement(scope: InvoicingScope, input: AgreementInput, options: { dryRun?: boolean } = {}): Promise<TimeResult<AgreementRow>> {
  const key = clientKey(input)
  const existing = (await loadAgreements(scope)).find((agreement) => clientKey(agreement) === key) ?? null
  const companyId = input.company_id?.toLowerCase() ?? null
  if (companyId === scope.companyId) {
    return timeRefusal('VALIDATION_ERROR', 'Byrån fakturerar inte sig själv.', 'The firm does not invoice itself.', { company_id: companyId })
  }
  const facts = companyId ? (await loadClientFacts(scope, [companyId])).get(companyId) : undefined
  if (companyId && !facts && !existing) {
    return timeRefusal('NOT_FOUND', 'Företaget är inte en av byråns klienter.', "The company is not one of the firm's clients.", { company_id: companyId })
  }
  if (input.customer_id) {
    const { data, error } = await scope.service.from('customers').select('id').eq('id', input.customer_id).eq('company_id', scope.companyId).maybeSingle()
    if (error) throw error
    if (!data) {
      return timeRefusal('NOT_FOUND', 'Kunden finns inte i företaget byrån fakturerar från.', 'The customer is not in the company the firm invoices from.', { customer_id: input.customer_id })
    }
  }

  const terms = {
    model: input.model,
    hourly_rate: input.hourly_rate,
    fixed_price: input.fixed_price,
    billing_interval: input.billing_interval,
    included_hours: input.included_hours,
    activity_prices: input.activity_prices,
    customer_id: input.customer_id,
    starts_on: input.starts_on ?? existing?.starts_on ?? `${todayIsoStockholm().slice(0, 7)}-01`,
  }
  if (existing && terms.model !== 'hourly') {
    // Other intervals than those billed would leave months between them out, or bill one twice.
    const billed = await billedIntervalsOf(scope, existing.id)
    const last = billed.at(-1)?.end
    const moved = terms.starts_on !== existing.starts_on || terms.billing_interval !== existing.billing_interval
    if (last && moved && terms.starts_on <= last) {
      const next = addDaysIso(last, 1)
      if (input.starts_on) {
        return timeRefusal(
          'CONFLICT',
          `Fast pris är fakturerat till och med ${last}. Låt det nya gälla från ${next}.`,
          `The fixed price is invoiced through ${last}. Let the new one start on ${next}.`,
          { reason: 'interval_already_billed', earliest_starts_on: next },
        )
      }
      terms.starts_on = next
    }
  }
  const row = { company_id: companyId, client_name: facts?.name ?? existing?.client_name ?? input.client_name ?? '', ...terms }
  if (options.dryRun) return { ok: true, data: { id: existing?.id ?? '', ...row } }

  const table = scope.service.from('byra_client_agreements')
  const { data, error } = await (existing
    ? table.update({ ...terms, updated_by: scope.userId }).eq('id', existing.id).eq('team_id', scope.teamId)
    : table.insert({ team_id: scope.teamId, ...row, updated_by: scope.userId })
  )
    .select('id, company_id, client_name, customer_id, model, hourly_rate, fixed_price, billing_interval, included_hours, activity_prices, starts_on')
    .single()
  if (error?.code === '23505') {
    return timeRefusal('CONFLICT', 'Någon sparade nyss ett avtal för klienten. Ladda om och försök igen.', 'Someone just saved an agreement for the client. Reload and try again.')
  }
  if (error) throw error
  return { ok: true, data: data as AgreementRow }
}
