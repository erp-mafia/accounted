/**
 * Notices: the unified degraded-state model (system & integration health).
 *
 * One source of truth for "something the user relies on is broken or about
 * to break", shared by the Hem notice line and (via /api/notices) any client
 * surface. The sibling of lib/worklist, which owns actionable bookkeeping
 * work items; notices own connection/health state. Every surface that shows
 * degraded integration state MUST read it from lib/notices instead of
 * hand-rolling its own detection, so the same fact is never double-modeled
 * with diverging thresholds.
 *
 * Each category documents its pending ("notice active") and done conditions.
 */

export const NOTICE_CATEGORIES = [
  /**
   * The company has no fiscal year, so nothing can be booked.
   * Pending:  zero fiscal_periods rows for the company. Company creation
   *           always writes the first year, so the one way into this state is
   *           a migration reset: the replacement company starts without
   *           periods because the re-import is expected to bring them. An
   *           owner who books by hand instead needs to be told where the year
   *           is created.
   * Done:     any fiscal period exists (re-import, or Inställningar,
   *           Bokföring, Räkenskapsår).
   */
  'no_fiscal_year',
  /**
   * A bank connection has already failed.
   * Pending:  bank_connections.status IN ('expired', 'error'): same predicate
   *           as BankSyncStatusChip's "attention" state.
   * Done:     the connection is renewed (status back to 'active') or removed.
   */
  'bank_connection_broken',
  /**
   * A bank connection must be switched from Enable Banking to Open Payments
   * before the campaign deadline (lib/bank-feed/switch-campaign.ts).
   * Pending:  the campaign is on and applies to the company, and an active
   *           Enable Banking row at a bank Open Payments reaches has no Open
   *           Payments sibling yet. Past the deadline the same state reads
   *           as the broken-connection wording: the feed has stopped.
   * Done:     the switch supersedes the row, an Open Payments connection at
   *           the same bank goes live, the row is removed, or the campaign
   *           is switched off.
   */
  'bank_switch_needed',
  /**
   * An Enable Banking connection at a bank Open Payments does not reach
   * (Wise, PayPal, Bank Norwegian, Nordea First Card, Juni): once Enable
   * Banking ends, bank statements come in as files.
   * Pending:  the campaign is on and applies, and an active Enable Banking
   *           row's bank is on the uncovered list.
   * Done:     the row is removed, or the campaign is switched off.
   */
  'bank_switch_uncovered',
  /**
   * The Skatteverket connection can no longer authenticate.
   * Pending:  a skatteverket_tokens row exists for (user, company) with
   *           status = 'needs_reconsent', or its access token is expired with
   *           no usable refresh token (refresh_token NULL or refresh_count
   *           >= 10): mirrors the skatteverket extension's /status route.
   * Done:     the user re-consents with BankID (storeTokens resets the row)
   *           or disconnects entirely (no row = not connected = no notice).
   */
  'skv_disconnected',
  /**
   * A point-of-sale connection has stopped fetching its day reports and
   * waits for a person.
   * Pending:  pos_connections.status = 'active' AND health =
   *           'action_required' (the provider closed the access, or six
   *           fetches in a row failed; lib/pos-sales/sync.ts). Same predicate
   *           as the Kassa page's stuck line and the Kassa settings.
   * Done:     a fetch succeeds (health back to 'ok') or the venue is
   *           disconnected.
   */
  'pos_connection_action',
  /**
   * The nightly fetch of new vouchers from Fortnox has stopped by itself, so
   * what is booked there no longer reaches the books.
   * Pending:  isFortnoxTopupStopped (lib/import/fortnox-topup-stopped.ts) over
   *           the migration extension's setting and latest run, the company
   *           still has an active Fortnox connection, and the person may book.
   *           Why it stopped is on the connection's row.
   * Done:     it is turned on or off there, or Fortnox is disconnected.
   */
  'fortnox_topup_stopped',
  /**
   * A Kivra mailbox someone started to connect and never finished: Kivra has
   * not confirmed the activation, so nothing from Kivra reaches the Inkorg.
   * Pending:  digital_mailbox_connections for Kivra with receive_state =
   *           'pending', started (receive_connected_at) at least
   *           KIVRA_PENDING_NOTICE_AFTER_MS ago (lib/inkorg/kivra-activation-watch.ts).
   * Done:     Kivra confirms (the webhook, the cron's lookup or the row's
   *           own check turn it 'active'), or the connection is removed.
   */
  'kivra_activation_waiting',
  /**
   * A mailbox the person connected to search for receipts has stopped
   * answering: Google refused its grant (revoked, expired, a changed
   * password), so "Leta nu" can no longer search it.
   * Pending:  a mail_connections row of the company, connected by the person
   *           looking (connected_by = the caller), whose status is not
   *           'active' ('needs_reconsent', set when a search was refused).
   *           Only the person who connected a mailbox can connect it again
   *           (it is their Google login), so only they are told.
   * Done:     they connect it again (status back to 'active') or disconnect
   *           it (the row is deleted).
   */
  'mail_connection_broken',
  /**
   * The imported verifikat came in without their files, because the
   * connection to the earlier system has no access to them or was refused, or
   * the fetch stopped before it had them all.
   * Pending:  the company's latest underlag run (extension_data
   *           document_import_run) finished without the files on the
   *           verifikat (underlagRunLacksVoucherFiles) while at least one
   *           imported verifikat lacks its file (counted once per run,
   *           vouchers-without-files.ts), or stopped: for a reconnect
   *           (underlagRunAwaitsReconnect), or with nobody to carry it on
   *           (readUnderlagFetch); the connection is still active,
   *           and the caller may reconnect it (not a viewer or an invoicer).
   * Unsettled: while a run is going, and until a finished one has its number.
   * Done:     a later run gets through, or the connection is removed.
   */
  'voucher_files_missing',
  /**
   * A connected cloud backup is failing (dead token or errored auto-sync).
   * Pending:  a cloud-backup provider connection exists in extension_data
   *           with status = 'needs_reauth', or its schedule's
   *           last_auto_sync_status = 'error'.
   * Done:     reconnect/re-auth, or the next auto-sync succeeds.
   */
  'backup_failing',
  /**
   * A PSD2 bank consent expires within 14 days.
   * Pending:  bank_connections.status = 'active' AND consent_expires within
   *           (0, 14] days. A connection that has ALREADY failed is counted
   *           by bank_connection_broken instead (status filter makes the two
   *           categories disjoint: broken supersedes expiring by construction).
   * Done:     the consent is renewed (consent_expires moves out) or the
   *           connection expires (moves to bank_connection_broken).
   */
  'bank_connection_expiring',
  /**
   * The skattekonto does not agree with the ledger after the latest sync.
   * Pending:  the skatteverket extension's persisted reconciliation summary
   *           (extension_data key skattekonto_reconciliation_latest, written
   *           on every sync) has |unexplained_difference| above the drift
   *           tolerance (skattekonto_drift_tolerance, default 1 SEK), its
   *           saldo is fresh (isOutsideTruthStale) and the company is still
   *           connected to Skatteverket (readSkatteverketConnection).
   * Done:     the next sync computes an unexplained difference within
   *           tolerance (rows linked, booked or ignored), the summary grows
   *           stale (the syncs stopped), or the company is no longer
   *           connected.
   */
  'skv_unexplained',
  /**
   * The signed-in account looks bookkeeping-empty while a same-orgnr company
   * with real bookkeeping exists in another account (#1231).
   * Pending:  lib/notices/other-account-hint shouldShowOtherAccountHint().
   * Done:     the account gets bookkeeping of its own, or the user switches.
   */
  'other_account_hint',
] as const

export type NoticeCategory = (typeof NOTICE_CATEGORIES)[number]

/** info: nothing is broken or about to break; there is something to gain, in the person's own time. */
export type NoticeSeverity = 'error' | 'warning' | 'info'

/**
 * Fixed cross-category priority: surfaces that show a single notice show the
 * first active one in this order. Tune here, never per call site.
 */
export const NOTICE_PRIORITY: readonly NoticeCategory[] = [
  // First: without a fiscal year no entry can be posted at all, which
  // outranks any degraded integration.
  'no_fiscal_year',
  'bank_connection_broken',
  // The switch has a date on it and a feed stops when it passes: below a
  // connection that has already failed, above one whose consent merely
  // runs out (that renewal would be made at the provider being left).
  'bank_switch_needed',
  'bank_switch_uncovered',
  'skv_disconnected',
  // Sales that stop arriving are bookkeeping that goes missing; a backup is a copy.
  'pos_connection_action',
  // Whole vouchers that stop arriving, from a system the company still books in.
  'fortnox_topup_stopped',
  // Invoices that never arrive, like stopped sales; above a failing backup copy.
  'kivra_activation_waiting',
  // Underlag still only in the earlier system, which may be cancelled; nothing new goes missing meanwhile.
  'voucher_files_missing',
  'backup_failing',
  // A mailbox only searched when someone asks: nothing stops arriving while it
  // waits, so below a failing backup, above a consent that merely runs out.
  'mail_connection_broken',
  'bank_connection_expiring',
  'skv_unexplained',
  'other_account_hint',
]

/**
 * What a detector answers when its condition cannot be judged right now (a run
 * is going that will decide it): nothing is shown, and the caller's dismissal
 * is kept, since the category has not recovered.
 */
export interface UnsettledNotice {
  unsettled: NoticeCategory
}

export interface Notice {
  /**
   * Stable identity of THIS occurrence: the category plus a state
   * discriminator (connection id + status, expiry date). A dismissal is
   * stored against the id, so dismissals silence a state, never a category.
   *
   * Two invariants keep dismissals honest, and every id must satisfy both:
   *
   * 1. Stable per incident: the discriminator must not embed anything the
   *    system re-stamps while the SAME incident persists (a cron-updated
   *    last-attempt timestamp), or a dismissed notice resurrects daily.
   *    backup_failing therefore discriminates on (provider, reason) only.
   * 2. Reaped on recovery: the read path (getCompanyNotices) best-effort
   *    deletes the caller's stored dismissals for any category that is
   *    currently healthy, matched by the `category:` id prefix. That is what
   *    makes a NEW failure after a healthy spell resurface even when it mints
   *    the exact same id as the dismissed one: error -> dismiss (hidden while
   *    failing) -> healthy (dismissal reaped on the next read) -> new error
   *    -> visible again. Categories whose id changes per incident anyway
   *    (bank ids embed connection id + status/expiry, skv embeds the
   *    incident's first-error/expiry timestamp) get the same reaping as
   *    hygiene. other_account_hint has no `category:` prefix and is never
   *    reaped: dismissing it silences the condition itself.
   *
   * Ids are also bounded: multi-connection discriminators collapse to a
   * count + 8-char sha256 digest of the sorted parts (categories.ts), so an
   * id never grows with the number of connections and stays well under the
   * dismiss schema cap (lib/api/schemas.ts).
   */
  id: string
  category: NoticeCategory
  severity: NoticeSeverity
  /** Key in the `notices` i18n namespace. */
  messageKey: string
  /** ICU params for messageKey (bank names, counts, days). */
  messageParams?: Record<string, string | number>
  /** Key in the `notices` namespace for the action link label. */
  actionKey: string
  /** Where the action link goes (client surfaces may override per category). */
  actionHref: string
}
