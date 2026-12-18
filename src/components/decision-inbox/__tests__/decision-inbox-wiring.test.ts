import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const PAGE = read('../DecisionInbox.tsx')
const LIST = read('../DecisionList.tsx')
const PANE = read('../DecisionPane.tsx')
const ACTIONS = read('../use-row-actions.tsx')
const PANES = {
  document: read('../panes/DocumentPane.tsx'),
  missing: read('../panes/MissingPane.tsx'),
  bank: read('../panes/BankPane.tsx'),
  skattekonto: read('../panes/SkattekontoPane.tsx'),
  supplierInvoice: read('../panes/SupplierInvoicePane.tsx'),
  question: read('../panes/QuestionPane.tsx'),
  proposal: read('../panes/ProposalPane.tsx'),
  task: read('../panes/TaskPane.tsx'),
}
const HOOK = read('../../bookkeeping/use-next-step-rows.ts')

/**
 * Inkorg, the decision inbox. The repo does not render components in tests,
 * so the source shape is pinned: each pane decides through the UI its own
 * page uses, and the inbox writes nothing of its own.
 */
describe('each pane reuses the decision UI of its own page', () => {
  it('a document opens as Inkommande opens it, stacked beside the list, with its answers', () => {
    expect(PANES.document).toContain("import { FocusStage, type FinePrintOpen } from '@/components/inkorg/FocusStage'")
    expect(PANES.document).toContain('onBook={(body, registersOnly) => focus.bookInOneClick(item, body, registersOnly)}')
    expect(PANES.document).toContain('stacked')
    expect(PAGE).toContain('const focusActions = useFocusActions({ refresh: refreshDocuments, bringBack, onRemovalUndone })')
  })

  it('a purchase without underlag opens as Saknar underlag opens it, attached through the Inkorg', () => {
    expect(PANES.missing).toContain('<MissingFocusStage')
    expect(PANES.missing).toContain('useAttachUnderlag({ onAttached: done, onReleased: done, onFiled: done })')
  })

  it("a bank row takes Att bokföra's door: the booking screen returning to the row, the matchers, the ready-made review", () => {
    expect(PANES.bank).toContain('bookingScreenHref(toBookScreenSubject(row), ctx.backHref)')
    expect(PANES.bank).toContain('<MatchVoucherDialog')
    expect(PANES.bank).toContain('<Link href={bankRowMatchHref(transactionId)}>')
    expect(PANES.bank).toContain('matches={[readyMatch]}')
    expect(PANES.bank).toContain("useAffarContext('transaction_id', transactionId, true)")
  })

  it('a skattekonto event opens its own booking dialog', () => {
    expect(PANES.skattekonto).toContain('<SkattekontoBookDialog')
    expect(PANES.skattekonto).toContain('<SkattekontoMatchDialog')
  })

  it("a supplier invoice is paid, or linked to the verifikat that books its payment, in the invoice's own dialog", () => {
    expect(PANES.supplierInvoice).toContain('<SupplierPaymentDialog')
    expect(PANES.supplierInvoice).toContain('linkTo={bookedVerifikat ? { journalEntryId: bookedVerifikat.journalEntryId, label: bookedVerifikat.voucher } : null}')
  })

  it("a question is answered on Frågor's own block, through its routes", () => {
    expect(PANES.question).toContain("import { QuestionBlock, useQuestionWrites } from '@/components/questions/QuestionList'")
  })

  it("a proposal is reviewed on Att godkänna's template, one that cannot be undone on the second press", () => {
    expect(PANES.proposal).toContain('<ProposalReviewDrawerBody')
    expect(PANES.proposal).toContain('const gated = useIrreversiblePrimary(op, primary)')
    expect(PANES.proposal).toContain('<ReviewRejectChips')
    // A refusal the person answers in a dialog is decided on Att godkänna's own review.
    expect(PANES.proposal).toContain('<Link href={proposalReviewHref(op.id)}')
  })

  it('a letter to handle is read, then Klar or back in Inkommande, through the sorter\'s doors', () => {
    expect(PANES.task).toContain('ctx.rowActions.markHandled(inboxItemId, row.name)')
    expect(PANES.task).toContain('ctx.rowActions.returnToInbox(inboxItemId, row.name)')
  })

  it("loads each kind's pane only when a row of that kind is opened", () => {
    for (const name of ['DocumentPane', 'MissingPane', 'BankPane', 'SkattekontoPane', 'SupplierInvoicePane', 'QuestionPane', 'ProposalPane', 'TaskPane']) {
      expect(PANE).toContain(`const ${name} = dynamic(() => import('./panes/${name}'), { loading })`)
    }
    expect(PAGE).toContain("const DecisionPane = dynamic(() => import('./DecisionPane').then((mod) => mod.DecisionPane), { ssr: false })")
  })
})

describe('the writes', () => {
  it('the row actions use the doors that exist: ignore a bank row, take a document out, a letter Klar or back', () => {
    expect(ACTIONS).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })")
    expect(ACTIONS).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'DELETE' })")
    expect(ACTIONS).toContain("removeInboxItems([inboxItemId], locale === 'en' ? 'en' : 'sv')")
    expect(ACTIONS).toContain('fetch(`/api/inkorg/items/${inboxItemId}/handled`, {')
    expect(ACTIONS).toContain('fetch(`/api/inkorg/items/${inboxItemId}/return`, {')
    expect(ACTIONS).toContain("variant: 'warning',")
    expect(ACTIONS).toContain('action: removed && putBack ? undoRemoval([inboxItemId]) : undefined,')
  })

  it('the proposal pane commits and rejects through the queue\'s routes and nothing else', () => {
    expect(PANES.proposal).toContain("fetch(`/api/pending-operations/${op.id}/commit`, { method: 'POST', keepalive: true })")
    expect(PANES.proposal).toContain('fetch(`/api/pending-operations/${op.id}/reject`, {')
  })

  it('the page, the list, the pane frame and the reads write nothing of their own', () => {
    for (const source of [PAGE, LIST, PANE, HOOK, PANES.document, PANES.missing, PANES.bank, PANES.skattekonto, PANES.supplierInvoice, PANES.question, PANES.task]) {
      expect(source).not.toMatch(/method: '(POST|DELETE|PATCH|PUT)'/)
    }
  })

  it('the exact matches are confirmed through the ready-made review only, and never offered to a viewer', () => {
    expect(PAGE).toContain('setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))')
    expect(PAGE).toContain('exactCount={canWrite ? exact.length : 0}')
    expect(PAGE).not.toContain('confirm-suggestions')
  })
})

describe('the look', () => {
  it("draws Hem's group heading and one line per row, the open row on the selected wash", () => {
    expect(LIST).toContain("const BAND_CLASS = 'flex min-h-11 items-end gap-2 border-b-hairline px-2 pb-1.5 pt-4 text-xs font-medium text-muted-foreground'")
    expect(LIST).toContain("open ? 'bg-secondary' : 'hover:bg-secondary/35'")
    expect(LIST).not.toMatch(/<Card\b/)
  })

  it('marks a row late with money left in red, as the founders asked', () => {
    expect(LIST).toContain('<Badge variant="destructive" className="shrink-0">')
    expect(LIST).toContain("row.overdue ? 'text-destructive' : 'text-muted-foreground'")
  })

  it('folds På väg at the foot, closed until opened', () => {
    expect(PAGE).toContain('const [onTheWayOpen, setOnTheWayOpen] = useState(false)')
    expect(LIST).toContain('{onTheWayOpen && <ul>{list.onTheWay.map((row) => renderRow(row, true))}</ul>}')
  })

  it('sets the pane beside the list by the page\'s own width, never the window\'s', () => {
    expect(PAGE).toContain('setBeside(el.getBoundingClientRect().width >= BESIDE_MIN_PX)')
    expect(PAGE).not.toContain('useMediaQuery')
  })
})
