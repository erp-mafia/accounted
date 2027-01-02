import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')
const PAGE = read('../DecisionInbox.tsx')
const LIST = read('../DecisionList.tsx')
const FOCUS = read('../DecisionFocus.tsx')
const ACTIONS = read('../use-row-actions.tsx')
const STAGES = {
  document: read('../stages/DocumentStage.tsx'),
  missing: read('../stages/MissingStage.tsx'),
  bank: read('../stages/BankStage.tsx'),
  skattekonto: read('../stages/SkattekontoStage.tsx'),
  supplierInvoice: read('../stages/SupplierInvoiceStage.tsx'),
  question: read('../stages/QuestionStage.tsx'),
  proposal: read('../stages/ProposalStage.tsx'),
  task: read('../stages/TaskStage.tsx'),
}
const INKORG_STAGE = read('../../inkorg/FocusStage.tsx')
const INKORG_MISSING = read('../../inkorg/MissingFocusStage.tsx')
const HOOK = read('../../bookkeeping/use-next-step-rows.ts')
const BULK = read('../../pending-operations/bulk/use-bulk-approval.tsx')
const REMOVE = read('../../inkorg/RemoveSeveralBar.tsx')

/**
 * Inkorg, the decision inbox. The repo does not render components in tests,
 * so the source shape is pinned: a row opens in Inkommande's own focus view
 * and desk, each stage decides through the UI its own page uses, and the
 * inbox writes nothing of its own.
 */
describe('a decided proposal', () => {
  it('has every list it takes rows from read again: bank rows, documents and skattekonto events', () => {
    const reads = /\n {6}proposal: \[([^\]]*)\]/.exec(PAGE)?.[1] ?? ''
    for (const read of ['refreshProposals', 'refreshBankRows', 'refreshDocuments', 'refreshSkattekonto']) expect(reads).toContain(read)
  })
})

describe("a row opens as Inkommande opens an item", () => {
  it("in place of the list, in the focus view Inkommande uses, back to the row's group, the keys said in the help", () => {
    expect(FOCUS).toContain("import { InkorgFocus, type FocusMotion } from '@/components/inkorg/InkorgFocus'")
    expect(FOCUS).toContain("viewLabel={open ? groupLabel(open.place) : t('title')}")
    expect(FOCUS).toContain('keysHint={false}')
    // The keys step through the shown place's rows: "3 av 20" counts the group, not the whole list,
    // and an unfolded fold's rows in its place (a fold itself never opens).
    expect(PAGE).toContain('const keys = useMemo(() => openableKeys(placeRows(found, shown), unfolded), [found, shown, unfolded])')
    expect(PAGE).toContain(') : openRow && openKey ? (')
    expect(PAGE).toContain("const DecisionFocus = dynamic(() => import('./DecisionFocus'), { ssr: false })")
  })

  it("on Inkommande's desk: one definition of the layout, the thing on the left and the decision on the right", () => {
    expect(INKORG_STAGE).toContain('<FocusDesk')
    expect(INKORG_MISSING).toContain('<FocusDesk')
    for (const stage of [STAGES.bank, STAGES.skattekonto, STAGES.supplierInvoice, STAGES.question, STAGES.proposal, STAGES.task]) {
      expect(stage).toContain('<FocusDesk')
    }
    // The desk is not drawn a second time anywhere in the inbox.
    for (const source of [PAGE, LIST, FOCUS, ...Object.values(STAGES)]) {
      expect(source).not.toContain('lg:grid-cols-[auto_minmax(0,1fr)] lg:items-start')
    }
  })

  it("steps with Inkommande's keys in focus, and with J and K between the rows in the list", () => {
    expect(PAGE).toContain('const action = focusKeyAction(input)')
    expect(PAGE).toContain('const action = inboxKeyAction(input)')
  })

  it('never opens a row by itself on arrival', () => {
    expect(PAGE).not.toContain('keys[0] ?? null) : null')
    expect(PAGE).not.toContain('useBeside')
  })
})

describe('each stage decides through the UI of its own page', () => {
  it('a document opens exactly as in Inkommande, with its answers', () => {
    expect(STAGES.document).toContain("import { FocusStage, type FinePrintOpen } from '@/components/inkorg/FocusStage'")
    expect(STAGES.document).toContain('onBook={(body, registersOnly) => focus.bookInOneClick(item, body, registersOnly)}')
    expect(PAGE).toContain('const focusActions = useFocusActions({ refresh: refreshDocuments, bringBack, onRemovalUndone })')
  })

  it('a purchase without underlag opens exactly as in Saknar underlag, attached through the Inkorg', () => {
    expect(STAGES.missing).toContain('<MissingFocusStage')
    expect(STAGES.missing).toContain('useAttachUnderlag({ onAttached: done, onReleased: done, onFiled: done })')
  })

  it("a bank row shows its underlag or the place to drop it, and takes Att bokföra's door", () => {
    expect(STAGES.bank).toContain('<DocumentSheet documentId={documentId} />')
    expect(STAGES.bank).toContain('<UnderlagDropSheet')
    expect(STAGES.bank).toContain("bookingScreenHref(subject.kind === 'transaction' ? { ...subject, account: picked } : subject, ctx.backHref)")
    expect(STAGES.bank).toContain('<MatchVoucherDialog')
    expect(STAGES.bank).toContain('<Link href={bankRowMatchHref(transactionId)}>')
    expect(STAGES.bank).toContain('matches={[readyMatch]}')
  })

  it('a skattekonto event opens its own booking dialog', () => {
    expect(STAGES.skattekonto).toContain('<SkattekontoBookDialog')
    expect(STAGES.skattekonto).toContain('<SkattekontoMatchDialog')
  })

  it("a supplier invoice shows its file and is paid, or linked to the verifikat that books its payment, in its own dialog", () => {
    expect(STAGES.supplierInvoice).toContain('<DocumentSheet documentId={invoice.document_id} />')
    expect(STAGES.supplierInvoice).toContain('<SupplierPaymentDialog')
    expect(STAGES.supplierInvoice).toContain(
      "linkTo={paying === 'link' && bookedVerifikat ? { journalEntryId: bookedVerifikat.journalEntryId, label: bookedVerifikat.voucher } : null}",
    )
  })

  it("a question is answered on Frågor's own block, asked large, its record beside it", () => {
    expect(STAGES.question).toContain("import { QuestionBlock, useQuestionWrites } from '@/components/questions/QuestionList'")
    expect(STAGES.question).toContain('focus\n')
  })

  it("a proposal is made of Att godkänna's review parts, its underlag or verifikat on the left", () => {
    expect(STAGES.proposal).toContain('<ReviewUnderlag op={op} viewerClassName={FOCUS_SHEET_CLASS} slot />')
    expect(STAGES.proposal).toContain('<ReviewProposal op={op} />')
    expect(STAGES.proposal).toContain('const gated = useIrreversiblePrimary(op, primary)')
    expect(STAGES.proposal).toContain('<ReviewRejectChips')
    // A refusal the person answers in a dialog is decided on Att godkänna's own review.
    expect(STAGES.proposal).toContain('<Link href={proposalReviewHref(op.id)}')
  })

  it('a proposal about a supplier invoice is read and answered as an invoice to attest is', () => {
    expect(STAGES.proposal).toContain('<PaneHead')
    expect(STAGES.proposal).toContain('if (registers?.attest) await attestRegistered(registers, json.data)')
    expect(STAGES.proposal).toContain('<AttestInPlace')
    expect(STAGES.proposal).toContain("onDecided={() => ctx.handled('proposal')}")
  })

  it("a letter to handle is read on the left, then Klar or back in Inkommande, through the sorter's doors", () => {
    expect(STAGES.task).toContain('<DocumentSheet documentId={documentId} />')
    expect(STAGES.task).toContain('ctx.rowActions.markHandled(inboxItemId, row.name)')
    expect(STAGES.task).toContain('ctx.rowActions.returnToInbox(inboxItemId, row.name)')
  })

  it("loads each kind's stage only when a row of that kind is opened", () => {
    for (const name of ['DocumentStage', 'MissingStage', 'BankStage', 'SkattekontoStage', 'SupplierInvoiceStage', 'QuestionStage', 'ProposalStage', 'TaskStage']) {
      expect(FOCUS).toContain(`const ${name} = dynamic(() => import('./stages/${name}'), { loading })`)
    }
  })
})

describe('the writes', () => {
  it('the row actions use the doors that exist: ignore a bank row, a letter Klar or back, and read the list again as a decision does', () => {
    expect(ACTIONS).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'POST' })")
    expect(ACTIONS).toContain("fetch(`/api/transactions/${id}/ignore`, { method: 'DELETE' })")
    expect(ACTIONS).toContain('fetch(`/api/inkorg/items/${inboxItemId}/handled`, {')
    expect(ACTIONS).toContain('fetch(`/api/inkorg/items/${inboxItemId}/return`, {')
    expect(ACTIONS).toContain("variant: 'warning',")
    // Spara i Dokument: Inkommande's own removal of a letter it files.
    expect(ACTIONS).toContain("removeInboxItems([item.id], locale === 'en' ? 'en' : 'sv')")
    expect(ACTIONS).toContain('action: putBack ? undoRemoval([item.id]) : undefined')
    expect(PAGE).toContain("useRowActions({ refreshBankRows: () => handled('bank'), refreshDocuments: () => handled('task') })")
  })

  it("a letter's Klar and Lägg i Inkommande take one press at a time", () => {
    expect(STAGES.task).toContain('if (busy) return')
    expect(STAGES.task).toContain('disabled={busy !== null}')
  })

  it("an approval says what Att godkänna says: the shared outcome, a partial batch send, the signing dialog", () => {
    expect(STAGES.proposal).toContain('afterCommitAnswer(op, json)')
    expect(STAGES.proposal).toContain('const leftToSay = approvedToast(op, json.data, t, locale)')
    expect(STAGES.proposal).toContain('ctx.promptSigning({ title: titleOf(op), url: signingUrl })')
    expect(PAGE).toContain('<SigningPromptDialog prompt={signingPrompt} onClose={() => setSigningPrompt(null)} />')
  })

  it('an answered question leaves the list at once, with Ångra in its toast', () => {
    expect(STAGES.question).toContain("void handled('question')")
    expect(STAGES.question).not.toContain('setTimeout')
  })

  it("a refused one-click booking never pulls the person off another row: a toast with Öppna instead", () => {
    expect(PAGE).toContain('if (!asked && current !== null && current !== key) return false')
  })

  it('back from the booking screen, a booked row is followed by the next one', () => {
    expect(PAGE).toContain('backHref: decisionInboxHref(row.key, neighbour(keys, row.key, 1) ?? neighbour(keys, row.key, -1), search, sort),')
    // The rows listed while the page loaded open nothing over it: stepping on runs before the list
    // settles. It keeps the keys it last saw, so the first row decided is followed by the next one
    // also when the last read left the list as it was.
    const stepsOn = PAGE.indexOf('previousKeys.current = keys')
    expect(stepsOn).toBeGreaterThan(-1)
    expect(stepsOn).toBeLessThan(PAGE.indexOf('settled.current = true'))
    expect(PAGE.match(/previousKeys\.current = /g)).toHaveLength(1)
    // One the search no longer finds is not opened: the search would be let go of.
    expect(PAGE).toContain('if (next && rowsByKey(searchPlace(list, next.place, search, faceSources)).has(next.key)) {')
  })

  it("the menu's Inkorg row says what the list says", () => {
    expect(PAGE).toContain('usePublishInboxCount(companyId, loading || failed ? null : decisionCount(list, proposalCount))')
    // Each group's count is the group's own, as the menu's rows under Inkorg count it.
    expect(LIST).toContain('const counts = placeCounts(list, proposalCount)')
    expect(PAGE).toContain('usePublishInboxPlaces(companyId, loading || failed ? null : { places: placeCounts(shownList, proposalCount), shown })')
  })

  it("the proposal stage commits and rejects through the queue's routes and nothing else", () => {
    expect(STAGES.proposal).toContain("fetch(`/api/pending-operations/${op.id}/commit`, { method: 'POST', keepalive: true })")
    expect(STAGES.proposal).toContain('fetch(`/api/pending-operations/${op.id}/reject`, {')
  })

  it('the page, the list, the focus view, the reads and the other stages write nothing of their own', () => {
    for (const source of [PAGE, LIST, FOCUS, HOOK, STAGES.document, STAGES.missing, STAGES.bank, STAGES.skattekonto, STAGES.supplierInvoice, STAGES.question, STAGES.task]) {
      expect(source).not.toMatch(/method: '(POST|DELETE|PATCH|PUT)'/)
    }
  })

  it('the exact matches are confirmed through the ready-made review only, and never offered to a viewer', () => {
    expect(PAGE).toContain('setReviewing(toBook.readyMatches.filter((m) => chosen.has(m.transactionId)))')
    expect(PAGE).toContain('exactCount={canWrite ? exact.length : 0}')
    expect(PAGE).not.toContain('confirm-suggestions')
  })
})

describe('each stage steers, and lets the person change course', () => {
  it('names the outcome on the one filled button, from what the row already has', () => {
    expect(STAGES.bank).toContain("t('book_on', { account: formatAccountWithName(steered) })")
    expect(STAGES.bank).toContain("t('match_to', { what })")
    expect(STAGES.supplierInvoice).toContain("t('mark_paid_from', { account: payFrom })")
    expect(STAGES.skattekonto).toContain("t('skv_book_on', { account: ruleAccount })")
    expect(STAGES.proposal).toContain("tInbox('approve_amount', { amount: amountLabel })")
    expect(STAGES.task).toContain("{t('mark_done')}")
  })

  it("offers the quiet ways to change course in Inkommande's style", () => {
    for (const stage of [STAGES.bank, STAGES.skattekonto, STAGES.supplierInvoice, STAGES.proposal, STAGES.task]) {
      expect(stage).toContain('<StageLinks>')
    }
    expect(STAGES.bank).toContain("t('not_booked')")
    expect(STAGES.bank).toContain("t('link_existing')")
    expect(STAGES.supplierInvoice).toContain("t('not_paid_yet')")
    expect(STAGES.task).toContain("t('file')")
    expect(STAGES.proposal).toContain("tInbox('do_it_myself')")
  })

  it("does a proposal's work in the editor its affär is decided in, after setting the proposal aside", () => {
    expect(STAGES.proposal).toContain("if (await reject({ rejection_category: 'other', rejection_reason: tInbox('do_it_myself_reason') })) router.push(ownWork)")
  })
})

describe('the list', () => {
  it("draws a row on one line, as Hanterat's are: its date, the party's mark, the name, the amount", () => {
    expect(LIST).toContain("'flex min-h-11 min-w-0 flex-1 items-center gap-3 px-2 py-2 text-left text-[13px]'")
    expect(LIST).toContain("const ROW_FRAME_CLASS = 'group flex items-center border-b-hairline transition-colors duration-150 hover:bg-secondary/35'")
    expect(LIST).toContain('<BrandMark name={face.counterpart.name} variant="mark" size={22} logoUrl={face.counterpart.logoUrl}')
    expect(LIST).toContain('<SkatteverketMark size={22} />')
    expect(LIST).toContain('const face = rowFace(row, faceSources)')
    expect(LIST).not.toMatch(/<Card\b/)
  })

  it('marks a row late with money left in red, as the founders asked', () => {
    expect(LIST).toContain('<Badge variant={OVERDUE_CHIP} className="shrink-0">')
    expect(LIST).toContain("row.overdue ? 'text-destructive' : 'text-muted-foreground'")
  })

  it('keeps På väg as the last tab, in the muted ink, with nothing to start', () => {
    expect(LIST).toContain("const quiet = shown === 'pa_vag'")
    expect(LIST).toContain('{!quiet && first && (')
  })
})

describe('the list, one place at a time', () => {
  it("is headed by its group, switched from the menu's rows under Inkorg, or a picker on a phone", () => {
    expect(LIST).toContain('<PageHeader')
    expect(LIST).toContain('{groupLabel(shown)}')
    expect(LIST).toContain("{placePicker('md:hidden')}")
    expect(LIST).not.toContain('SegmentedControl')
    // A group's row in the menu (?grupp=) shows that group.
    expect(PAGE).toContain('const place = parsePlace(new URL(href, window.location.origin).searchParams.get(DECISION_INBOX_PLACE_PARAM))')
  })

  it('names the next group that waits under the list', () => {
    expect(LIST).toContain('const next = nextPlace(list, shown)')
    expect(LIST).toContain("{tGroups('next_lead')}")
  })

  it('says the ask the rows share once, over them, and a row only what differs', () => {
    expect(LIST).toContain('const shared = sharedAsk(faces.map((entry) => (isRowFact(entry.face.ask) ? null : entry.ask)))')
    expect(LIST).toContain('ask={ask && ask !== shared ? ask : null}')
  })

  it("is one inbox: no way to Inkommande from the page's head", () => {
    expect(PAGE).not.toContain("t('incoming_link')")
    expect(PAGE).toContain("<PageHeader title={t('title')} help={help} />")
    expect(LIST).not.toContain('incoming_link')
  })
})

describe('the search over the shown group', () => {
  it('cuts what is listed, stepped through, removed and approved together to the rows it found', () => {
    expect(PAGE).toContain('() => sortPlace(searchPlace(shownList, shown, search, faceSources, held), shown, sort, faceSources),')
    expect(PAGE).toContain('rows={placeRows(found, shown)}')
    // Removing several at once, and Godkänn's bulk approval.
    expect(PAGE).toContain('return placeRows(found, shown).flatMap((row) => {')
    expect(PAGE).toContain("return placeRows(found, 'godkann').flatMap((row) => {")
    expect(PAGE).toContain('exactTransactionIds(searching ? found : list)')
  })

  it('offers no press that takes more than the ones it found: the previous system, a feed booked per day', () => {
    expect(PAGE).toContain('onMarkPreviousSystem={searching ? undefined : () => listed() && openPreviousConfirm.current?.()}')
    expect(LIST).toMatch(/fold\.cashAccountId && search\.trim\(\) === ''\n\s+\? \{ href: bookPerDayHref\(fold\.cashAccountId\)/)
  })

  it('approves, rejects and removes several only once the list has caught up with the field', () => {
    expect(PAGE).toContain('const listed = () => typedSearch.current === search')
    expect(PAGE).toMatch(/useBulkApproval\(\{[\s\S]*?\n {4}listed,\n {2}\}\)/)
    expect(PAGE).toMatch(/<RemoveSeveralBar[^\n]* listed=\{listed\}/)
    // Asked before anything is armed, sent or confirmed: the second press and Enter go through press too.
    expect(BULK).toMatch(/function press\(from: BulkOrigin\) \{\n\s+if \(options\.listed\?\.\(\) === false\) return/)
    expect(BULK).toMatch(/async function rejectSelected\(feedback: RejectFeedback\) \{\n\s+if \(options\.listed\?\.\(\) === false\) return/)
    expect(REMOVE).toContain('if (ids.length === 0 || listed?.() === false) return')
  })

  it('reviews the exact matches of what the field says, also while the list still follows it', () => {
    expect(PAGE).toContain('typedSearch.current = text')
    expect(PAGE).toContain("const pressed = typed === search ? exact : exactTransactionIds(typed.trim() === '' ? list : searchPlace(shownList, shown, typed, faceSources))")
    expect(PAGE).toContain('const chosen = new Set(pressed)')
  })

  it('is let go of when a row it does not find is opened, and kept in the address', () => {
    // A row only the chosen way in hides lists every way in again first: the search is asked after that.
    expect(PAGE).toMatch(/if \(!openListed\) setWantedSource\(null\)\n.*\n\s+else if \(!openFound\) \{\n\s+typedSearch\.current = ''\n\s+setSearch\(''\)/)
    // The open row it found stays found while it is open, whatever a refresh makes it say.
    expect(PAGE).toContain('setHeldKey(openRow && openFound ? openRow.key : null)')
    expect(PAGE).toContain('useListViewAddress(DECISION_INBOX_PATH, { [LIST_SEARCH_KEY]: search, ...listSortKeys(sort) })')
  })

  it("says Att bokföra's words, and one line with the way out when nothing is found", () => {
    expect(LIST).toContain("placeholder={tList('search_placeholder')}")
    expect(LIST).toContain("<span>{tList('no_hits')}</span>")
    expect(LIST).toContain('<Button variant="link" onClick={clearSearch}>')
  })
})

// What a press does to the rows: row-sort.test.ts, sort-heads.test.ts.
describe('the sort of the shown group', () => {
  it('is what is listed, stepped through and opened first, by the group itself until a head is pressed', () => {
    expect(PAGE).toContain('sort={sort ?? ownSort(shown)}')
    expect(PAGE).toContain('onSort={(column) => setSort(pressedSort(sort, column, shown))}')
    // The list, the keys, Börja med första and the bulk presses all read the sorted rows (found).
    expect(PAGE).toContain('const keys = useMemo(() => openableKeys(placeRows(found, shown), unfolded), [found, shown, unfolded])')
    expect(PAGE).toContain('rows={placeRows(found, shown)}')
  })

  it('is read from the address when the page opens', () => {
    expect(PAGE).toContain('const [sort, setSort] = useState(() => readListSort(searchParams, TX_SORT_COLUMNS))')
  })
})

describe('a skattekonto event in focus', () => {
  it("carries Skatteverket's mark, with no sheet repeating its head", () => {
    expect(STAGES.skattekonto).toContain('<FocusDesk sheet={null}>')
    expect(STAGES.skattekonto).toContain('skatteverket\n')
    expect(STAGES.skattekonto).not.toContain('<RecordSheet')
  })

  it('offers Ändra kontering beside a rule, as an editable draft and never a booking', () => {
    expect(STAGES.skattekonto).toMatch(/\{rule && \(\s*<StageLink disabled=\{drafting\} onClick=\{\(\) => void changePosting\(\)\}>\s*\{tInkorg\('action_change_accounts'\)\}/)
    expect(STAGES.skattekonto).toContain('await requestSkattekontoDraft(skattekontoId)')
    expect(STAGES.skattekonto).toContain('router.push(`/bookkeeping/${answer.entryId}`)')
    expect(STAGES.skattekonto).not.toContain('bokfor-batch')
  })

  it('opens the dialog on the answer when the ledger already holds the event', () => {
    expect(STAGES.skattekonto).toContain('draftHeld={held ?? undefined}')
  })
})

describe('one inbox: what Inkommande did, in Inkorg', () => {
  it('opens the row an Inkommande link named, once the list is read', () => {
    expect(PAGE).toContain('const askedItem = useRef(parseItemId(searchParams.get(DECISION_INBOX_ITEM_PARAM)))')
    expect(PAGE).toContain('const key = askedItem.current ? rowKeyOfItem(list, askedItem.current) : null')
  })

  it("lists one way in's rows, as Inkommande's door views did, through its picker", () => {
    expect(PAGE).toContain('const shownList = useMemo(() => fromSource(list, source, doorOfItem), [list, source, doorOfItem])')
    expect(LIST).toContain('<ContextPicker')
    // A connected mailbox is named by its address, every other way in by its door's name.
    expect(LIST).toContain("triggerLabel={source ? sourceName(source) : tGroups('all_sources')}")
    expect(LIST).toContain('const sourceName = (key: SourceKey): string => mailboxOfSourceKey(key) ?? doorName(key as IntakeSourceId)')
  })

  it("removes several documents through Inkommande's own bar, and puts them back through its Borttagna", () => {
    expect(PAGE).toContain('<RemoveSeveralBar selection={selection} selectableCount={removableIds.length} putBackIds={putBackIds}')
    expect(PAGE).toContain('return item && offersRemoval(item) ? [item] : []')
    expect(PAGE).toContain("{canWrite && <RemovedItemsLink className=\"mt-4\" onRestored={() => handled('document')} />}")
    expect(LIST).toContain('<RowSelectCheckbox')
  })

  it("says over the list which mailed files were not saved, as Inkommande did", () => {
    expect(PAGE).toContain('<UnsavedArrivalsLine')
  })
})

describe("the inbox's groups in the menu", () => {
  const NAV = read('../../dashboard/DashboardNav.tsx')
  const SIDEBAR = read('../../dashboard/AreaSidebar.tsx')

  it('draws them under Inkorg on every page, from what the inbox published, the shown one lit on the Inkorg', () => {
    expect(NAV).toContain('if (!item.requiresDecisionInbox || cockpitMode || !inboxPlaces) return undefined')
    expect(NAV).toContain('active: onInbox && place === inboxPlaces.shown,')
    expect(NAV).toContain('const active = isActive(item.href) && !children?.some((child) => child.active)')
  })

  it('reads the list in the background until a count is known, as the inbox reads it', () => {
    const WARMUP = read('../../dashboard/InboxListWarmup.tsx')
    expect(NAV).toContain("dynamic(() => import('./InboxListWarmup').then((mod) => mod.InboxListWarmup), { ssr: false })")
    expect(NAV).toContain('const readInboxCount = inboxDecisions === null || (inboxCountDue && pathname !== DECISION_INBOX_PATH)')
    expect(NAV).toContain('navGate.decisionInboxEnabled === true && readInboxCount')
    expect(NAV).toContain('{warmInbox && <InboxListWarmup companyId={warmInbox} questionsEnabled={navGate.companyQuestionsEnabled === true} />}')
    expect(WARMUP).toContain('const read = useNextStepRows({ questionsEnabled })')
    expect(WARMUP).toContain('usePublishInboxCount(companyId, ready ? decisionCount(read.list, read.proposalCount) : null)')
  })

  it('as items of the same list after the row, so its star and focus stay its own', () => {
    expect(SIDEBAR).toContain('if (!item.children?.length) return parent')
    expect(SIDEBAR).toContain("className={cn(navRowClass(child.active, { quiet: child.quiet }), 'h-7 pl-[34px]')}")
  })
})

describe('the rows lay out by the list, not the screen', () => {
  it("measures the list, and puts a row's ask under its name where the list is narrow", () => {
    expect(LIST).toContain('<ul className="stagger-enter @container border-t-hairline">')
    expect(LIST).toContain('<span className="block truncate text-xs text-muted-foreground @xl:inline @xl:text-[13px]">')
  })

  it('keeps the selection column on every group, so the dates line up from group to group', () => {
    expect(LIST).not.toContain('selectColumn')
    expect(LIST.match(/hidden w-6 shrink-0/g)?.length).toBe(2)
  })
})
