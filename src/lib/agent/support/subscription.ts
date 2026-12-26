import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getCompanyEntitlements, type CompanyEntitlements } from '@/lib/entitlements/has-capability'
import { createLogger } from '@/lib/logger'

const log = createLogger('agent.support')

/** The button only a company with a subscription sees, as Abonnemang labels it (settings_billing.manage_cta). */
export const MANAGE_SUBSCRIPTION_LABEL = { sv: 'Hantera abonnemang', en: 'Manage subscription' } as const

/** How the button that starts a subscription begins (settings_billing.cta_start_deferred and cta_start_now). */
export const START_SUBSCRIPTION_LABEL = { sv: 'Starta abonnemanget', en: 'Start the subscription' } as const

type SubscriptionFacts = Pick<CompanyEntitlements, 'coverage' | 'entitlementState' | 'trialEndsAt' | 'trialExpiredAt'>

/**
 * What the support assistant is told about the page Abonnemang for a company
 * without a subscription of its own. The page texts hold every state of that
 * page at once, so without this the assistant sent a company on trial to
 * "Hantera abonnemang" to enter its card, a button only a paying company has:
 * the card is entered when the subscription is started.
 *
 * Null for a company with a subscription (the button is there), and when
 * nothing says where the company stands: every company is seeded with a
 * trial, so neither a trial nor a cover means the read failed.
 */
export function subscriptionLines(facts: SubscriptionFacts): string | null {
  if (facts.coverage?.kind === 'subscription') return null
  const noManageButton = `Knappen "${MANAGE_SUBSCRIPTION_LABEL.sv}" (i den engelska appen "${MANAGE_SUBSCRIPTION_LABEL.en}") visas inte för det här företaget, fast sidtexterna nämner den. Hänvisa inte dit, inte heller för att lägga in eller byta kort.`

  if (facts.coverage) {
    return [
      'Abonnemanget:',
      '- Företaget har full åtkomst genom ett avtal eller sin byrå och har inget eget abonnemang.',
      `- ${noManageButton}`,
    ].join('\n')
  }

  const standing = facts.trialEndsAt
    ? `Företaget är på provperiod till ${todayIsoStockholm(new Date(facts.trialEndsAt))} och har inte startat något abonnemang.`
    : facts.trialExpiredAt
      ? 'Företagets provperiod är slut och det har inget abonnemang.'
      : facts.entitlementState === 'lapsed_subscription'
        ? 'Företagets abonnemang är avslutat.'
        : null
  if (!standing) return null

  return [
    'Abonnemanget:',
    `- ${standing}`,
    `- ${noManageButton}`,
    `- Kortet läggs in när abonnemanget startas, inte före: på sidan [Abonnemang](/settings/billing), med knappen som börjar med "${START_SUBSCRIPTION_LABEL.sv}" (i den engelska appen "${START_SUBSCRIPTION_LABEL.en}").`,
    ...(facts.trialEndsAt
      ? ['- När den första dragningen sker står vid knappen. Startas inget abonnemang dras inget, och företaget fortsätter gratis när provperioden är slut.']
      : []),
  ].join('\n')
}

/** The lines for one company, or null when there is nothing to say or it cannot be read (the answer goes on without them). */
export async function loadSubscriptionLines(supabase: SupabaseClient, companyId: string): Promise<string | null> {
  try {
    return subscriptionLines(await getCompanyEntitlements(supabase, companyId))
  } catch (err) {
    log.warn('subscription state unavailable', { companyId, error: err instanceof Error ? err.message : String(err) })
    return null
  }
}
