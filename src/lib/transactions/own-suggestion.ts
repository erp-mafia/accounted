import type { SupabaseClient } from '@supabase/supabase-js'
import { findCounterpartyTemplatesBatch, readSwitchedOffRulesByName } from '@/lib/bookkeeping/counterparty-templates'
import {
  mappingRulesBesideSwitchedOff,
  mappingRulesRead,
  readsAutoLearnedMappingRules,
} from '@/lib/bookkeeping/mapping-engine'
import { matchedRuleProposals } from './category-suggestions'
import type { EntityType, MappingRule, Transaction } from '@/types'

/**
 * The rows the company's own memory already answers: a learned counterpart
 * matches, or a mapping rule of its own proposes. The two sources that lead a
 * row in proposeForTransactions (./propose.ts), matched by the same functions
 * and read without the rest of the list, so a job that only needs to know
 * whether there is a suggestion can ask for many companies.
 *
 * A match the list then withholds (a learned pair on a ledger that is gone)
 * still counts as one here. Throws when a read fails.
 */
export async function rowsWithOwnSuggestion(
  supabase: SupabaseClient,
  companyId: string,
  entityType: EntityType,
  transactions: Transaction[],
): Promise<Set<string>> {
  if (transactions.length === 0) return new Set()
  const [counterparts, rules, switchedOff] = await Promise.all([
    findCounterpartyTemplatesBatch(supabase, companyId, transactions),
    supabase
      .from('mapping_rules')
      .select('*')
      .eq('company_id', companyId)
      .eq('is_active', true)
      .order('priority', { ascending: false }),
    readsAutoLearnedMappingRules(companyId) ? readSwitchedOffRulesByName(supabase, companyId) : Promise.resolve(new Map()),
  ])
  if (rules.error) throw new Error(`mapping rules failed: ${rules.error.message}`)
  const own = mappingRulesBesideSwitchedOff(mappingRulesRead(companyId, (rules.data ?? []) as MappingRule[]), switchedOff)
  return new Set(
    transactions
      .filter((tx) => counterparts.has(tx.id) || matchedRuleProposals(tx, entityType, own).length > 0)
      .map((tx) => tx.id),
  )
}
