'use client'

import { useLocale, useTranslations } from 'next-intl'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { InvoicedClient } from '@/lib/byra/time/invoicing/create'
import type { AgreementInput, TimeInvoicesInput, TimeInvoicingSettingsInput } from '@/lib/byra/time/invoicing/schemas'

export type Answer<T> = { data: T; failure: null } | { data: null; failure: string }

/** One client to invoice, as the page sends it. */
export type ClientToInvoice = Omit<TimeInvoicesInput['clients'][number], 'group_by'> & Partial<Pick<TimeInvoicesInput['clients'][number], 'group_by'>>

/** The page's writes. Each answers its data, or why it was not done. */
export function useInvoicingCalls() {
  const t = useTranslations('byra_time_invoicing')
  const locale = useLocale() as ErrorLocale

  async function send<T>(url: string, method: string, body: unknown): Promise<Answer<T>> {
    try {
      const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const json = (await response.json().catch(() => null)) as { data?: T } | null
      if (response.ok && json?.data) return { data: json.data, failure: null }
      return { data: null, failure: getErrorMessage(json, { locale, fallback: t('error') }) }
    } catch {
      // No answer at all (offline): the person is told where they pressed, and nothing they wrote is lost.
      return { data: null, failure: t('error') }
    }
  }

  return {
    /** Why a client got no draft, in the reader's language. */
    refusalOf: (client: InvoicedClient) => (client.refusal ? (locale === 'en' ? client.refusal.message_en : client.refusal.message_sv) : null),
    saveSettings: (input: TimeInvoicingSettingsInput) => send<object>('/api/byra/time/invoicing/settings', 'PUT', input),
    saveAgreement: (input: AgreementInput) => send<object>('/api/byra/time/invoicing/agreement', 'PUT', input),
    createDrafts: (through: string, clients: ClientToInvoice[]) =>
      send<{ clients: InvoicedClient[] }>('/api/byra/time/invoicing/invoices', 'POST', { through, clients }),
    neverBill: (entryId: string) => send<object>(`/api/byra/time/entries/${entryId}`, 'PATCH', { billable_hours: 0 }),
  }
}
