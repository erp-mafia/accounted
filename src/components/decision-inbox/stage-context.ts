import type { InkorgStartable } from '@/lib/inkorg/decision'
import type { InkorgItem } from '@/lib/inkorg/items'
import type { InkorgPaymentAccount } from '@/lib/inkorg/payment-accounts'
import type { DecisionStage } from '@/lib/worklist/decision-inbox'
import type { NextStepRow } from '@/lib/worklist/next-step-list'
import type { NextStepRowsRead } from '@/components/bookkeeping/use-next-step-rows'
import type { FocusActions } from '@/components/inkorg/use-focus-actions'
import type { SigningPrompt } from '@/components/pending-operations/approval-outcome'
import type { RowActions } from './use-row-actions'

/** What every stage of the decision inbox reads and calls: the page's reads and the doors they decide through. */
export interface StageContext {
  /** The row in focus. */
  row: NextStepRow
  read: NextStepRowsRead
  /** The inbox's items as read, by id. */
  items: ReadonlyMap<string, InkorgItem>
  /** Inkommande is the new page for the company: a document opens here as it opens there. */
  documentsOnDesk: boolean
  startable?: InkorgStartable
  ownerAccount: string | null
  paymentAccounts?: readonly InkorgPaymentAccount[]
  canWrite: boolean
  rowActions: RowActions
  focusActions: FocusActions
  /** The inbox's address with this row open: where a page opened from the stage returns. */
  backHref: string
  /** The row was decided: the sources its kind touches are read again, and the next row opens once it has left. */
  handled: (kind: DecisionStage['kind']) => Promise<void>
  /** Back to the list (Esc, the back arrow). */
  close: () => void
  /** Leave the row as it is and go on to the next one (the list after the last). */
  skip: () => void
  /** A filing approved that is filed only once it is signed with BankID: the page's signing dialog, which outlives the row. */
  promptSigning: (prompt: SigningPrompt) => void
}
