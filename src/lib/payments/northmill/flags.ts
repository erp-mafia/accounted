import { isSelfHosted } from '@/lib/env/public-flags'
import { companyFeatureOn } from '@/lib/company-features/rollout'
import { bankBrowserConfigured } from '@/lib/bank-browser/config'

export function northmillPaymentsEnabled(companyId: string): boolean {
  return isSelfHosted() && bankBrowserConfigured() && companyFeatureOn('northmill_payments', companyId)
}
