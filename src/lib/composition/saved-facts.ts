/**
 * The facts the company's agents are given, as the bank rows' proposals ask
 * for them (contract: lib/transactions/memory-account.ts). Written out by hand
 * and imported statically by proposeForTransactions: no lazy registration, no
 * lib/init, no event bus. The answer lives with the agent block.
 */
import type { SavedFacts } from '@/lib/transactions/memory-account'
import { loadGivenFactTexts } from '@/lib/agent-context/remembered-facts'

export const SAVED_FACTS: SavedFacts = { load: loadGivenFactTexts }
