'use client'

import { mutate } from 'swr'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

/**
 * After an account was added or synced: every list that shows accounts or their balances reads
 * again (Konton and the balances on Transaktioner use /api/reconciliation/accounts; pickers use the
 * cash-account reference data).
 */
export function refreshAccountLists() {
  void invalidateReferenceData(['ref:cash-accounts', 'ref:accounts'])
  void mutate((key) => typeof key === 'string' && key.startsWith('/api/reconciliation/accounts'))
}
