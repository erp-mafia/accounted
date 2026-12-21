import { redirect } from 'next/navigation'
import { ConnectionsSettingsContent } from '@/components/settings/sections/ConnectionsSettingsContent'
import { isDecisionInboxEnabled } from '@/lib/env/att-gora-list-switch'
import { KALLOR_HREF } from '@/lib/navigation/came-from'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { getDashboardCompanyId } from '../../request-context'

/**
 * Kopplingar's address. Källor is where every connection is found, so a
 * plain visit opens it. A visit with a query is a bank link that was mailed
 * or handed out (?bank_connect=, ?bank_connect_switch=, a verification
 * resume, a renewal) or a return from a connect flow: those keep landing on
 * this page, whose flows answer them.
 */
export default async function ConnectionsSettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams
  if (Object.keys(params).length === 0) {
    const companyId = await getDashboardCompanyId()
    redirect(companyId && isDecisionInboxEnabled(companyId) ? KALLOR_HREF : WAYS_IN_HREF)
  }
  return <ConnectionsSettingsContent />
}
