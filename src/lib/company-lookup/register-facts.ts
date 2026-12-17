import { createLogger } from '@/lib/logger'
import type { TicCallPurpose } from '@/lib/tic-budget/budget'
import type { RegistryUnavailableReason } from './types'

const log = createLogger('company-lookup.register-facts')

/**
 * What Bolagsverket's registers say about a company beyond its name: whether
 * it is active, who sits in its board and management, who signs for it and
 * who its registered beneficial owners are. Asked of the extension that
 * provides REGISTER_FACTS_SERVICE (the TIC extension), found in the extension
 * registry as the company lookup finds its provider (registry-lookup.ts).
 *
 * Names only: the provider drops every personnummer before the facts reach
 * core. A part the register could not answer is null, which is not the same
 * as an empty list. The beneficial owners are never null: without them the
 * answer is `unavailable`, since they are what the read is for.
 */
export const REGISTER_FACTS_SERVICE = 'fetchCompanyRegisterFacts'

export interface RegisterPerson {
  name: string
  /** The positions held, as the register words them. */
  roles: string[]
}

export interface RegisterBeneficialOwner {
  name: string
  /** The register's band or share, as it words it. */
  extent: string | null
}

export interface RegisterFacts {
  name: string
  org_number: string
  active: boolean
  /** The company's registered business. */
  business: string | null
  /** Who signs for the company, as registered. */
  signatories: string | null
  /** Entries a reader should see before trusting the rest (a bankruptcy, a liquidation), newest first. */
  remarks: { text: string; date: string | null }[] | null
  people: RegisterPerson[] | null
  beneficial_owners: {
    /** The register's own sentence about the notification; null when it holds none for the company. */
    statement: string | null
    /** The day the notification in force was registered (YYYY-MM-DD). */
    registered_on: string | null
    owners: RegisterBeneficialOwner[]
  }
}

export type RegisterFactsOutcome =
  | { status: 'found'; facts: RegisterFacts }
  | { status: 'not_found' }
  | { status: 'unavailable'; reason: RegistryUnavailableReason }

/** Asks the provider for one company's facts. Never throws: no answer is `unavailable`. */
export async function fetchRegisterFacts(
  orgNumber: string,
  charge: { purpose: TicCallPurpose; subject: string | null },
): Promise<RegisterFactsOutcome> {
  // Loaded on use, as in registry-lookup.ts: a static registry import would
  // pull lib/init toward every importer of this module.
  const { extensionRegistry } = await import('@/lib/extensions/registry')
  const provider = (await extensionRegistry.getAll()).find((ext) => typeof ext.services?.[REGISTER_FACTS_SERVICE] === 'function')
  if (!provider) return { status: 'unavailable', reason: 'not_configured' }
  try {
    return (await provider.services![REGISTER_FACTS_SERVICE](orgNumber, charge)) as RegisterFactsOutcome
  } catch (err) {
    log.error('register facts failed', { provider: provider.id, error: err instanceof Error ? err.message : String(err) })
    return { status: 'unavailable', reason: 'registry_error' }
  }
}
