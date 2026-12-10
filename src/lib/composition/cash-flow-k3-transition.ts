/**
 * The year-end block's answers to the ledger's "has the company made its
 * transition to K3, and which verifikat did it book?" (contract:
 * lib/reports/cash-flow-k3-transition.ts). Written out by hand and imported
 * statically by the ledger: no lazy loading, no lib/init, no event bus.
 *
 * Each member calls a function the transition already had, unchanged, with
 * the arguments the ledger passes.
 */
import type { CashFlowK3Transition } from '@/lib/reports/cash-flow-k3-transition'
import { isK3TransitionVoucher } from '@/lib/bokslut/k3-transition/transition'
import { loadK3TransitionForYear } from '@/lib/bokslut/k3-transition/transition-service'

export const CASH_FLOW_K3_TRANSITION: CashFlowK3Transition = Object.freeze<CashFlowK3Transition>({
  module: 'year-end',
  forYear: (...args) => loadK3TransitionForYear(...args),
  booked: (...args) => isK3TransitionVoucher(...args),
})
