import { readCollectionsEnv } from '@/lib/collections/flags'
import { bolagetRegistersConfigured, bolagetRollout } from '@/lib/env/bolaget-switch'
import { commitmentsRolloutConfigured } from '@/lib/env/commitments-switch'
import { counterpartySetoffEnabled } from '@/lib/env/counterparty-setoff-switch'
import { customerLossEnabled } from '@/lib/env/customer-loss-switch'
import { lossCarryforwardDiscoverable } from '@/lib/env/loss-carryforward-switch'
import { stockCountConfigured } from '@/lib/env/stock-count-switch'

const bolagetRollsOut = () => bolagetRollout() === 'all' || bolagetRollout().length > 0

/**
 * The switch each group of operations (./registry.ts) is behind. A group that
 * is off is not discoverable through the machine doors (MCP tools, the search
 * index); each run() still checks its own gates per company. This module
 * loads no operation, so the operation index can read it without them.
 */
const GROUP_SWITCHES = {
  core: () => true,
  /** Only while COLLECTIONS_ENABLED is set (the start gates: lib/collections/flags.ts). */
  collections: () => readCollectionsEnv().enabled,
  /** Kundförlust, only while CUSTOMER_LOSS_ENABLED is set. */
  'customer-loss': customerLossEnabled,
  /** Kvittning, only while COUNTERPARTY_SETOFF_ENABLED is set. */
  'counterparty-setoff': counterpartySetoffEnabled,
  /** The Bolaget registers, only while BOLAGET_COMPANY_IDS or BOLAGET_REGISTERS_COMPANY_IDS names a company. */
  bolaget: bolagetRegistersConfigured,
  'bolaget-capital': bolagetRollsOut,
  'bolaget-owner-tax': bolagetRollsOut,
  /** Meetings and minutes roll out with the registers (same switch, same per-company check in run()). */
  'corporate-meetings': bolagetRollsOut,
  /** Avtal och åtaganden (Bolaget), only while BOLAGET_COMPANY_IDS names a company. */
  commitments: commitmentsRolloutConfigured,
  /** The underskottsregister, only while BOLAGET_COMPANY_IDS opens it for some company (lib/bokslut/loss-carryforward). */
  'tax-loss-carryforwards': lossCarryforwardDiscoverable,
  /** The year-end stock count, only while BOLAGET_COMPANY_IDS names a company. */
  'stock-count': stockCountConfigured,
} as const satisfies Record<string, () => boolean>

export type OperationGroup = keyof typeof GROUP_SWITCHES

export function isOperationGroupOn(group: OperationGroup): boolean {
  return GROUP_SWITCHES[group]()
}
