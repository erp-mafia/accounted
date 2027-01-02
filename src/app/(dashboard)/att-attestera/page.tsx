import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { AttestQueue } from '@/components/supplier-invoices/AttestQueue'
import { createServiceClient } from '@/lib/supabase/server'
import { SUPPLIER_PAYMENT_PROOF_RULES } from '@/lib/operations/supplier-invoice-payment-check'
import { describeAttestQueue } from '@/lib/supplier-invoices/attest-queue'
import { getDashboardAuthContext, getDashboardCompanyId } from '../request-context'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('attest_queue')
  return { title: t('title') }
}

export const dynamic = 'force-dynamic'

/**
 * Att attestera: the supplier invoices that wait for the signed-in person's
 * attest, answered from one list. The one page an attester has
 * (lib/auth/attester-role.ts); anyone else who opens it sees their own list.
 * Read as the service role, by the person and their active company: an
 * attester's own session reads no invoice (lib/supplier-invoices/attest-queue.ts).
 * A failed read reaches the error page, never an empty list.
 */
export default async function AttestQueueRoute() {
  const [{ user }, companyId] = await Promise.all([getDashboardAuthContext(), getDashboardCompanyId()])
  if (!user) redirect('/login')
  if (!companyId) redirect('/')
  const page = await describeAttestQueue(createServiceClient(), companyId, user.id, SUPPLIER_PAYMENT_PROOF_RULES)
  return <AttestQueue key={companyId} initial={page} />
}
