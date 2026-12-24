/**
 * The migration's answer to the ledger's "are the underlag of this company
 * still on their way from its previous program?" (contract:
 * lib/bookkeeping/underlag-fetch-hold.ts). Written out by hand and imported
 * statically by the ledger: no lazy loading, no lib/init, no event bus.
 */
import type { UnderlagFetchSource } from '@/lib/bookkeeping/underlag-fetch-hold'
import { readUnderlagFetch } from '@/lib/providers/underlag-fetch'

export const UNDERLAG_FETCH: UnderlagFetchSource = Object.freeze<UnderlagFetchSource>({
  module: 'import',
  read: (...args) => readUnderlagFetch(...args),
})
