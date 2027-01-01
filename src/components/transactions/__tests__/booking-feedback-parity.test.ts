import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * One booking path on the transactions page.
 *
 * The counterparty-template path (Bokför → "Tidigare motparter") once had a
 * booking call of its own and ended a success with nothing but
 * `setExitingIds().add(id)`: no "Bokförd" toast, no Ångra action, no
 * unbooked-count decrement, and the id was never removed from exitingIds
 * again, so an undo restored the row's data while leaving it filtered out of
 * the inbox. It was then given the shared success tail, and finally the
 * separate call went away: every proposal, whatever proposed it, books
 * through `bookProposalNow` → `runCategorize` → `finishBooking`
 * (lib/bookkeeping/proposal.ts decides the request body).
 *
 * This repo runs Vitest in the `node` environment and never renders
 * components, so, like the sibling invoice-match-dialog tests, these are
 * file-level assertions: the path must not fork again.
 */

const PAGE_SRC = fs.readFileSync(
  path.resolve(__dirname, '../../../app/(dashboard)/transactions/page.tsx'),
  'utf8',
)

const readMessages = (locale: 'sv' | 'en', namespace: string) =>
  (
    JSON.parse(
      fs.readFileSync(path.resolve(__dirname, `../../../messages/${locale}.json`), 'utf8'),
    ) as Record<string, Record<string, string>>
  )[namespace]

describe('transactions page booking feedback', () => {
  it('defines exactly one success tail', () => {
    expect(PAGE_SRC).toContain('function finishBooking(')
    // One undo implementation, and one place that calls the storno endpoint.
    expect(PAGE_SRC.match(/altText="Ångra kategorisering"/g) ?? []).toHaveLength(1)
    expect(PAGE_SRC.match(/uncategorize`, \{ method: 'POST' \}/g) ?? []).toHaveLength(1)
  })

  it('routes every successful booking through it', () => {
    // One call site, because there is one booking path.
    expect(PAGE_SRC.match(/finishBooking\(\{/g) ?? []).toHaveLength(1)
  })

  it('books through exactly one request, whatever proposed it', () => {
    // A counterparty rule is a body field on the same call, not a call of its
    // own: `counterparty_template_id` appears once on the wire and once where
    // the proposal's body is unpacked.
    expect(PAGE_SRC.match(/fetch\(`\/api\/transactions\/\$\{id\}\/categorize`/g) ?? []).toHaveLength(1)
    expect(PAGE_SRC).not.toContain('cpCategorize')
    expect(PAGE_SRC.match(/counterparty_template_id/g) ?? []).toHaveLength(2)
  })

  it('clears the id from exitingIds so an undo puts the row back', () => {
    // Without the delete, an undone booking restores is_business: null but the
    // row stays filtered out of the inbox (see uncategorizedTransactions).
    expect(PAGE_SRC).toMatch(/next\.delete\(id\)/)
  })

  it('lets a completed undo win over the delayed booked-state patch', () => {
    // The 350ms animation timer must not re-apply journal_entry_id after an
    // Ångra has already storno-reversed the verifikat server-side. The
    // closure-local flag covers the per-row Ångra; the shared undoneIdsRef
    // covers "Ångra alla", which runs outside finishBooking's closure.
    expect(PAGE_SRC).toMatch(/let undone = false/)
    expect(PAGE_SRC).toMatch(/undone = true/)
    expect(PAGE_SRC).toMatch(/if \(!undone && !undoneIdsRef\.current\.has\(id\)\) \{/)
    // Both undo paths record into the shared ref, and a fresh booking clears
    // its row's entry again so a re-booked row still gets its delayed patch.
    expect(PAGE_SRC).toMatch(/undoneIdsRef\.current\.add\(id\)/)
    expect(PAGE_SRC).toMatch(/undoneIdsRef\.current\.add\(undoneId\)/)
    expect(PAGE_SRC).toMatch(/undoneIdsRef\.current\.delete\(id\)/)
  })

  it('clears only the finished row\'s spinner', () => {
    // The shared tail runs for rows that never set processingId; an
    // unconditional clear would wipe an unrelated in-flight row.
    expect(PAGE_SRC).toMatch(/setProcessingId\(\(prev\) => \(prev === id \? null : prev\)\)/)
  })

  it('derives the unbooked count from the rows the inbox shows', () => {
    // The badge used to be a DB head count kept in step by hand: one
    // decrement per exit path (eight of them, one once forgotten), bank rows
    // only, blind to the source picker (crm#1056, crm#1043). It is now derived
    // from the same pending rows and source predicate as the list
    // (lib/transactions/inbox-scope), and a row on its way out leaves the
    // count through exitingIds, so no exit path has a counter to forget.
    expect(PAGE_SRC).not.toContain('setTotalUncategorizedCount')
    expect(PAGE_SRC).toMatch(/count: [^,\n]*\binboxScope\.inScope\b/)
    expect(PAGE_SRC).toMatch(/leaving: exitingIds/)
    expect(PAGE_SRC).toMatch(/bankRowInSource\(tx\.cash_account_id, effectiveSourceFilter\)/)
    expect(PAGE_SRC).toMatch(/skattekontoInSource\(effectiveSourceFilter\)/)
  })

  it('ships the hidden-by-filter strings it renders in both locales', () => {
    for (const locale of ['sv', 'en'] as const) {
      const messages = readMessages(locale, 'transactions')
      for (const key of ['source_pending_hidden', 'source_show_all', 'period_pending_outside', 'period_show_all']) {
        expect(messages[key], `${locale}.transactions.${key}`).toBeTruthy()
      }
    }
  })

  it('ships the undo strings it renders in both locales', () => {
    for (const locale of ['sv', 'en'] as const) {
      const messages = readMessages(locale, 'transactions')
      for (const key of [
        'undone_title',
        'undone_description',
        'undo_failed_title',
        'undo_failed_description',
        'partially_booked_title',
        'partially_booked_description',
      ]) {
        expect(messages[key], `${locale}.transactions.${key}`).toBeTruthy()
      }
    }
  })
})

/**
 * Duplicate-guard feedback parity: every client of POST /categorize must route
 * a TRANSACTION_BOOK_POSSIBLE_DUPLICATE 409 into DuplicateBookingDialog (which
 * offers match / ignore / book-anyway), never into a destructive toast that
 * names no way forward. The counterparty-template branch of
 * handleQuickReviewConfirm used to dead-end. (The old BankReconciliationView
 * quick-book was retired with the view on 2026-08-25; /reconciliation books
 * through the shared transactions inbox flow instead.)
 */

describe('duplicate-guard 409 routing parity', () => {
  it('handles the duplicate code once, on the one booking path', () => {
    expect(
      PAGE_SRC.match(/error\?\.code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE'/g) ?? [],
    ).toHaveLength(1)
  })

  it('retries the same booking, force-bound to the reviewed candidate', () => {
    // The retry spreads the original args, so a counterparty rule (or a
    // template, or an account) is retried as what it was, not as a bare
    // category. Losing that spread would silently book something else.
    expect(PAGE_SRC).toMatch(
      /TRANSACTION_BOOK_POSSIBLE_DUPLICATE'[\s\S]{0,900}runCategorize\(\{\s*\n?\s*\.\.\.args,\s*\n?\s*force: true,\s*\n?\s*expectedDuplicateJournalEntryId: candidate\.journal_entry_id,/,
    )
  })

  /**
   * Issue #2488: a batch books N rows through one bounded pool, and every
   * flagged row used to write the page's single `duplicateWarning` slot. Only
   * the last writer's dialog rendered; the rest were counted in
   * `failedCount = ids.length - successCount` with nothing said about why. The
   * guard has to be asked once per batch, not once per row.
   */
  it('parks a batch row instead of clobbering the single-row modal slot', () => {
    // The silent branch sits inside the duplicate handler and parks, never
    // opens. Three writers of the single-row slot: the branch the silent rows
    // never reach, and the payouts of utlägg and of ROT/RUT begäran, which are
    // always one row.
    expect(PAGE_SRC).toMatch(
      /TRANSACTION_BOOK_POSSIBLE_DUPLICATE'[\s\S]{0,1600}if \(silent\) \{[\s\S]{0,600}batchDuplicatesRef\.current\.push\(\{ transactionId: id, candidate, retry \}\)/,
    )
    expect(PAGE_SRC.match(/setDuplicateWarning\(\{/g) ?? []).toHaveLength(3)
    expect(PAGE_SRC).toMatch(/function askExpensePayoutDuplicate\([\s\S]{0,400}setDuplicateWarning\(\{/)
  })

  it('asks the same of a payout of utlägg, and links the claims to the verifikat as the way on', () => {
    // Both dialogs a bank row is matched to utlägg from, and Bokför utbetalning on the Utlägg page.
    expect(PAGE_SRC).toContain('onPossibleDuplicate={askExpensePayoutDuplicate}')
    expect(PAGE_SRC).toMatch(/const duplicate = bookedDuplicateOf\(result\)\s+if \(duplicate\) \{\s+askExpensePayoutDuplicate\(/)
    const expensesPage = fs.readFileSync(path.resolve(__dirname, '../../../app/(dashboard)/expenses/page.tsx'), 'utf8')
    expect(expensesPage).toMatch(/onBookAnyway=\{\(\) => void handlePayout\(payoutDuplicate\)\}\s+claims=\{\{\s+kind: 'expense',/)
    const dialog = fs.readFileSync(path.resolve(__dirname, '../DuplicateBookingDialog.tsx'), 'utf8')
    expect(dialog).toContain("url: '/api/expense-claims/payouts/link'")
    // A verifikat with a bank row of its own: the person says what this row is, it is never ignored for them.
    expect(dialog).toContain('if (matchTransaction && !askAboutRow) await handleMatch()')
    expect(dialog.match(/handleIgnore/g)).toHaveLength(2)
    // A refused link leaves the bank row's own actions, not only Bokför ändå.
    expect(dialog).toContain("const rowStep = claims !== undefined && claimsStep !== 'ask' && canMatch")
  })

  it("asks the same of Skatteverket's ROT/RUT payout, and links the begäran to the verifikat as the way on", () => {
    expect(PAGE_SRC).toMatch(/async function bookRotRutPayout\([\s\S]{0,1200}const duplicate = bookedDuplicateOf\(result\)\s+if \(duplicate\) \{[\s\S]{0,300}claims: \{ kind: 'rot_rut', ids \},\s+retry: \(\) => bookRotRutPayout\(transactionId, requests, duplicate\)/)
    const dialog = fs.readFileSync(path.resolve(__dirname, '../DuplicateBookingDialog.tsx'), 'utf8')
    expect(dialog).toContain('url: `/api/rot-rut/payout-requests/${ids[0]}/link-voucher`')
  })

  it('asks the same of a payment split over several invoices, and keeps the split while it asks', () => {
    const dialog = fs.readFileSync(path.resolve(__dirname, '../MatchAllocationDialog.tsx'), 'utf8')
    expect(dialog).toMatch(/const candidate = bookedDuplicateOf\(body\)\s+if \(candidate\) \{[\s\S]{0,250}setBookedDuplicate\(\{ candidate,[^\n]*\n\s+return/)
    expect(dialog).toContain('body: seen ? withSeenDuplicate(requestBody, seen) : JSON.stringify(requestBody)')
    expect(dialog).toContain('{ ...body, force: true, expected_duplicate_journal_entry_id: seen.journal_entry_id }')
    expect(dialog).toMatch(/onBookAnyway=\{\(\) => \{\s+setBookedDuplicate\(null\)\s+void handleConfirm\(bookedDuplicate\.candidate\)/)
    expect(dialog).toMatch(/onMatched=[\s\S]{0,300}onIgnored=/)
    // An answer that comes after the split was closed never closes the next one.
    expect(dialog).toMatch(/function settledElsewhere\([^)]*\) \{[^}]*\}\)\s+onSuccess\(\)\s+closeThisSplit\(\)/)
    expect(dialog).toMatch(/function closeThisSplit\(\) \{\s+if \(!transaction \|\| openRow\.current !== transaction\.id\) return\s[^}]*onOpenChange\(false\)\s+\}/)
    // The Cancel button is the only other way the dialog closes itself.
    expect(dialog).toContain('onClick={() => onOpenChange(false)}')
    expect(dialog.match(/onOpenChange\(false\)/g)).toHaveLength(2)
  })

  it('asks about a duplicate only while the proposal waits: a closed one cannot be booked anyway', () => {
    const pendingPage = fs.readFileSync(path.resolve(__dirname, '../../../app/(dashboard)/pending/page.tsx'), 'utf8')
    const approval = pendingPage.slice(pendingPage.indexOf('async function sendApproval'))
    expect(approval.indexOf('if (refusal?.closed)')).toBeGreaterThan(0)
    expect(approval.indexOf('if (refusal?.closed)')).toBeLessThan(approval.indexOf("code === 'TRANSACTION_BOOK_POSSIBLE_DUPLICATE'"))
  })

  it('gives a parked row its own outcome so the batch tally never calls it failed', () => {
    // A third state, distinct from ok and from a plain failure: the aggregate
    // toast reports it as held back, not as "misslyckades".
    expect(PAGE_SRC).toMatch(/return \{ ok: false, journalEntryId: null, deferredDuplicate: true \}/)
    // The batch tail derives its counts from the shared reducer rather than
    // from `ids.length - successCount`, which cannot see the third state.
    expect(PAGE_SRC).toContain('tallyBatchOutcomes(ids, results)')
    expect(PAGE_SRC).not.toContain('const failedCount = ids.length - successCount')
  })

  it('asks once after the pool settles and replays the parked retries', () => {
    // One collector reset per batch, one question, and the confirmation runs
    // the stored retries through the same bounded pool.
    expect(PAGE_SRC).toMatch(
      /batchDuplicatesRef\.current = \[\][\s\S]{0,400}mapWithConcurrency\(ids, BATCH_CONCURRENCY/,
    )
    expect(PAGE_SRC).toMatch(/await askBatchDuplicates\(deferred\)/)
    expect(PAGE_SRC).toMatch(/runDeferredDuplicateRetries\(\s*\n?\s*deferred,\s*\n?\s*BATCH_CONCURRENCY,/)
    expect(PAGE_SRC).toContain('foldDeferredRetries(tally, retried)')
  })

  it('ships the batch duplicate strings it renders in both locales', () => {
    for (const locale of ['sv', 'en'] as const) {
      const messages = readMessages(locale, 'transactions')
      for (const key of [
        'dialog_batch_duplicate_title',
        'dialog_batch_duplicate_body',
        'dialog_batch_duplicate_col_date',
        'dialog_batch_duplicate_col_transaction',
        'dialog_batch_duplicate_col_amount',
        'dialog_batch_duplicate_col_voucher',
        'dialog_batch_duplicate_book_all',
        'batch_categorize_duplicates_held_back',
      ]) {
        expect(messages[key], `${locale}.transactions.${key}`).toBeTruthy()
      }
    }
  })

  it('names why the failed rows of a batch were refused (for #206)', () => {
    // A silent row hands its reason to the batch instead of a toast of its own,
    // and the batch toast renders the grouped reasons from the shared reducer.
    expect(PAGE_SRC).toMatch(
      /failureReason: getErrorMessage\(result, \{ context: 'transaction', statusCode: response\.status, locale: errorLocale \}\)/,
    )
    expect(PAGE_SRC).toMatch(
      /tally\.failureReasons\.map\(\(group\) =>\s+t\('batch_categorize_failed_reason', \{ count: group\.count, reason: group\.reason \}\)/,
    )
    for (const locale of ['sv', 'en'] as const) {
      const message = readMessages(locale, 'transactions').batch_categorize_failed_reason
      expect(message, `${locale}.transactions.batch_categorize_failed_reason`).toContain('{reason}')
      expect(message).toContain('{count, plural,')
    }
  })
})
