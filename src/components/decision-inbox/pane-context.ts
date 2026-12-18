import type { InkorgStartable } from '@/lib/inkorg/decision'
import type { InkorgItem } from '@/lib/inkorg/items'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import type { DecisionPane } from '@/lib/worklist/decision-inbox'
import type { NextStepRow } from '@/lib/worklist/next-step-list'
import type { NextStepRowsRead } from '@/components/bookkeeping/use-next-step-rows'
import type { FocusActions } from '@/components/inkorg/use-focus-actions'
import type { RowActions } from './use-row-actions'

/** What every pane of the decision inbox reads and calls: the page's reads and the doors they decide through. */
export interface PaneContext {
  /** The row open in the pane. */
  row: NextStepRow
  read: NextStepRowsRead
  /** The inbox's items as read, by id. */
  items: ReadonlyMap<string, InkorgItem>
  /** Inkommande is the new page for the company: a document opens in the pane as it opens there. */
  documentsInPane: boolean
  /** The company's inbox page, where a document opens otherwise. */
  inboxBase: string
  startable?: InkorgStartable
  ownerAccount: string | null
  paymentAccounts?: readonly InkorgPaymentAccount[]
  canWrite: boolean
  rowActions: RowActions
  focusActions: FocusActions
  /** The inbox's address with this row open: where a page opened from the pane returns. */
  backHref: string
  /** The row was decided: the sources its kind touches are read again, and the next row opens once it has left. */
  handled: (kind: DecisionPane['kind']) => Promise<void>
  /** Close the pane (Esc, the back arrow). */
  close: () => void
}
