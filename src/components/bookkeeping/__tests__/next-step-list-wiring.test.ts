import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const LIST = read('../NextStepList.tsx')
const HOOK = read('../use-next-step-rows.ts')
const PAGE = read('../../../app/(dashboard)/att-bokfora/page.tsx')

/**
 * Att bokföra as one list (ATT_GORA_LIST_COMPANY_IDS). The repo does not
 * render components in tests, so the source shape is pinned.
 */
describe('the switch', () => {
  it('shows the one list only where the switch and the booking screen are on; Att bokföra otherwise, as before', () => {
    const gate = PAGE.indexOf('if (!companyId || !isBookingScreenEnabled(companyId)) redirect')
    const list = PAGE.indexOf('if (isAttGoraListEnabled(companyId)) {')
    expect(gate).toBeGreaterThan(0)
    expect(list).toBeGreaterThan(gate)
    expect(PAGE).toContain('return <ToBookList inkorgV2Enabled={isInkorgV2Enabled(companyId)} />')
  })
})

describe('the exact matches', () => {
  it('are ticked on their rows, and the press opens the ready-made review with the ticked ones only', () => {
    expect(LIST).toContain('const ticked = exact.filter((id) => !unticked.has(id))')
    expect(LIST).toContain('setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))')
    expect(LIST).toContain("{t('exact_press', { count: ticked.length })}")
  })

  it('confirm through the ready-made review and nothing else: no write of their own', () => {
    const dialog = LIST.slice(LIST.indexOf('<ReadyMatchesDialog'), LIST.indexOf('/>', LIST.indexOf('<ReadyMatchesDialog')))
    expect(dialog).toContain('matches={reviewing}')
    expect(LIST).not.toContain('confirmReadyMatches')
    expect(LIST).not.toContain('confirm-suggestions')
    expect(LIST).not.toContain('match-invoice')
  })

  it('are never offered to a viewer', () => {
    expect(LIST).toContain("{group === 'koppla' && canWrite && exact.length > 0 && (")
    expect(LIST).toContain('const showTick = canWrite && row.exact && toBookRow?.transactionId')
  })
})

describe('clearing a row', () => {
  it('uses the doors that exist: ignore a bank row, take a document out of the Inkorg', () => {
    expect(LIST).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })")
    expect(LIST).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'DELETE' })")
    expect(LIST).toContain("removeInboxItems([inboxItemId], locale === 'en' ? 'en' : 'sv')")
    // Only a document the Inkorg itself would let a person remove.
    expect(LIST).toContain('if (item && offersRemoval(item)) {')
  })

  it('confirms up front, and offers Ångra only where the removal can be put back', () => {
    expect(LIST).toContain("variant: 'warning',")
    expect(LIST).toContain('action: removed && putBack ? undoRemoval([inboxItemId]) : undefined,')
  })

  it("marks a letter the inflow sorter made a task Klar through its own door, with Ångra, and only for whoever may write", () => {
    expect(LIST).toContain("fetch(`/api/inkorg/items/${inboxItemId}/handled`, {")
    expect(LIST).toContain('body: JSON.stringify({ handled }),')
    expect(LIST).toContain('<ToastAction altText={t(\'undo\')} onClick={() => void setHandled(id, false)}>')
    expect(LIST).toContain('{canWrite && (')
  })

  it("puts a mis-sorted letter back in Inkommande through the sorter's own door", () => {
    expect(LIST).toContain('fetch(`/api/inkorg/items/${row.subject.inboxItemId}/return`, {')
    expect(LIST).toContain("body: JSON.stringify({ from: 'task' }),")
  })

  it('writes nothing else', () => {
    const writes = [...LIST.matchAll(/method: '(POST|DELETE|PATCH|PUT)'/g)].map((m) => m[1])
    expect(writes).toEqual(['POST', 'DELETE', 'POST', 'POST'])
    expect(HOOK).not.toMatch(/method:/)
  })
})

describe('where a row opens', () => {
  it("is where it is decided today: Frågor, Att godkänna, the supplier invoice, Att bokföra's own doors", () => {
    expect(LIST).toContain("return { href: '/questions' }")
    expect(LIST).toContain('return { href: `/pending/${row.subject.operationId}` }')
    expect(LIST).toContain('return { href: `/supplier-invoices/${row.subject.supplierInvoiceId}` }')
    // One whose payment a verifikat already books opens its link to that verifikat, as its chip does.
    expect(LIST).toContain('if (row.subject.bookedVerifikat) return { href: `/supplier-invoices/${row.subject.supplierInvoiceId}?action=link` }')
    expect(LIST).toContain('switch (toBookRowDoor(row)) {')
    expect(LIST).toContain('bookingScreenHref(toBookScreenSubject(row), TO_BOOK_PATH)')
  })
})

describe("today's look", () => {
  it("draws Att bokföra's table, its chips and Hem's group heading, one line per row", () => {
    expect(LIST).toContain('<table className="w-full border-collapse text-sm sm:min-w-[720px]">')
    expect(LIST).toContain('<Badge variant="outline" className="shrink-0" data-ph-mask="">')
    expect(LIST).toContain("const BAND_CLASS = 'border-b-hairline px-2 pb-1.5 pt-4 text-left align-bottom text-xs font-medium text-muted-foreground'")
    expect(LIST).not.toMatch(/<Card\b/)
  })

  it('writes an overdue date red', () => {
    expect(LIST).toContain("row.overdue ? 'text-destructive' : 'text-muted-foreground'")
  })

  it('folds På väg at the foot, closed until opened', () => {
    expect(LIST).toContain('const [onTheWayOpen, setOnTheWayOpen] = useState(false)')
    expect(LIST).toContain('{onTheWayOpen && list.onTheWay.map((row) => renderRow(row, true))}')
  })
})
