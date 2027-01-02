import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from './fixtures'

/**
 * Account erasure (migration *_complete_account_erasure.sql).
 *
 * Accounted never deletes auth.users: account deletion keeps the row as a
 * banned tombstone so BFL-retained bookkeeping keeps its foreign keys. No
 * `REFERENCES auth.users ON DELETE CASCADE` therefore ever fires, and personal
 * data is erased only where public.erase_user_personal_data says so. Tables
 * added after the RPC was first written were therefore not cleaned up until
 * migration *_complete_account_erasure.sql.
 *
 * The first test is the ratchet that stops that recurring: every foreign key
 * from public to auth.users must be classified here, so a new user-keyed table
 * fails CI until someone decides whether account deletion erases it.
 */

/**
 * A bank connection's session and accounts are written by the server only
 * (20261207021000): seed them under service-role claims, then give the
 * transaction the user's claims back.
 */
async function seedAsServer<T>(client: PoolClient, seed: () => Promise<T>): Promise<T> {
  const { rows } = await client.query<{ claims: string | null }>(
    `SELECT current_setting('request.jwt.claims', true) AS claims`,
  )
  await client.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`)
  const seeded = await seed()
  await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [rows[0]?.claims ?? ''])
  return seeded
}

/** Removed, or revoked and shredded, by public.erase_user_personal_data. */
const ERASED = new Set([
  // Company formation drafts (personnummer sealed), before the company exists
  'company_formations.user_id',
  // Access and credentials
  'api_keys.user_id',
  'calendar_feeds.user_id',
  'company_members.user_id',
  'oauth_client_registrations.user_id',
  'oauth_flows.user_id',
  'provider_otc.user_id',
  'skatteverket_tokens.user_id',
  'team_members.user_id',
  // Identity
  'bankid_enrichment.user_id',
  'bankid_identities.user_id',
  'payment_signers.user_id',
  'profiles.id',
  'whatsapp_link_codes.user_id',
  'whatsapp_phone_links.user_id',
  // Personal settings and per-user operational state
  'agent_rate_counters.user_id',
  'email_change_requests.user_id',
  'idempotency_keys.user_id',
  'mcp_tasks.user_id',
  'notice_dismissals.user_id',
  'notification_log.user_id',
  'notification_settings.user_id',
  'push_subscriptions.user_id',
  'sandbox_seed_attempts.user_id',
  'user_preferences.user_id',
  // Conversations
  'agent_conversations.user_id',
  'chat_messages.user_id',
  'chat_sessions.user_id',
  // Consents given for a company: revoked in place, the rows stay
  'bank_connections.user_id',
  'mail_connections.connected_by',
])

/**
 * Company-owned records that outlive the person: bookkeeping and its
 * processing history under BFL 7 kap. 2 §, payroll and filings, company
 * configuration and integrations. The column points at the tombstone id,
 * which carries no personal data once erasure has run.
 */
const RETAINED = new Set([
  // Bookkeeping, documents and their processing history
  'account_reconciliation_attachments.removed_by',
  'account_reconciliation_attachments.uploaded_by',
  'account_reconciliation_settlements.settled_by',
  'account_reconciliation_settlements.undone_by',
  'account_reconciliations.reopened_by',
  'account_reconciliations.signed_by',
  'accrual_schedule_installments.user_id',
  'accrual_schedules.user_id',
  'assets.user_id',
  'asset_components.user_id', // Who registered a K3 component; the anläggningsregister is the company's.
  'asset_value_adjustments.user_id', // Who posted a nedskrivning; räkenskapsinformation tied to its verifikat.
  'deferred_tax_assessments.updated_by', // Who last edited the deferred tax inputs of a fiscal year (SET NULL on a hard delete).
  'k3_transitions.created_by', // Who started the company's transition to K3 (SET NULL on a hard delete).
  'finance_leases.user_id', // Who registered a finansiellt leasingavtal; part of the books (K3 kapitel 20), the company keeps it.
  'budgets.user_id', // Who created a budget version; company planning data, the company keeps it.
  'agreements.created_by', // Who registered an agreement by hand (Avtal och åtaganden); the company keeps the record.
  'securities_and_contingencies.user_id', // Who registered a ställd säkerhet or eventualförpliktelse; underlag for the årsredovisning notes, the company keeps it.
  'company_group_links.user_id', // Who registered a group link; underlag for the koncernförhållanden note, the company keeps it.
  'inventory_counts.user_id', // Who made an inventeringslista (LIV 1955:257); räkenskapsinformation the company keeps.
  'bank_file_imports.user_id',
  'bank_connect_invites.created_by', // Who sent the firmatecknare a signatory link; the company keeps the record.
  'client_connect_links.created_by', // Who sent a byrå's client the connect link; the byrå keeps the record.
  'whatsapp_phone_links.created_by', // Who linked a customer's number to the company; the link stops filing once that member is gone.
  'payment_signing_links.created_by', // Who asked the firmatecknare to sign a basket of payments; the company keeps the record.
  'payment_order_native_bindings.user_id', // Who opened the bank session that signs a payment order; no authentication data, expires and goes with the order.
  'signing_requests.created_by', // Who sent a document for BankID signing; the company keeps the record with the signatures.
  'share_register_events.created_by', // Who entered an aktiebok entry; the aktiebok is kept 10 years after dissolution (ABL 5:3).
  'share_register_settings.setup_completed_by', // Who said every share was entered and took the aktiebok into use; kept with the register.
  'company_roles.created_by', // Who registered a role; the company keeps the roles over time.
  'company_signatory_rules.created_by', // Who registered the firmateckning; the company keeps it over time.
  'beneficial_owner_assessments.assessed_by', // Who made the LRVH 2:1 assessment; kept five years after a change.
  'dividends.created_by', // Who recorded a dividend decision; part of the books (the verifikat it posted), the company keeps it.
  'shareholder_contributions.created_by', // Who registered an aktieägartillskott; part of the books, the company keeps it.
  'capital_changes.created_by', // Who recorded a change of aktiekapital; the company keeps it with its registration.
  'ku31_filings.famansforetag_confirmed_by', // Who confirmed the fåmansföretag answer a KU31 filing rests on; the company keeps the record.
  'ku31_filings.last_generated_by', // Who last made the KU31 file; the company keeps the record of its filing.
  'ku_file_identifiers.never_filed_by', // Who said a downloaded KU31 or KU20 file was never filed, so no borttag went out; the company keeps the record of its filing.
  'k10_owner_inputs.updated_by', // Who last entered an owner's K10 figures; the company keeps the record behind the underlag.
  'owner_loans.created_by', // Who registered an owner loan; the company keeps the register (the ABL 21:10 list ten years).
  'owner_loan_interest.updated_by', // Who entered a year's interest on an owner loan; the company keeps the record KU20 rests on.
  'corporate_meetings.created_by', // Who recorded a meeting; the minutes are kept (ABL 7:49, 8:26 "betryggande sätt").
  'corporate_decisions.created_by', // Who recorded a decision in the minutes; kept with them.
  'signing_request_signers.user_id', // The member asked to sign; a signature is evidence the company keeps.
  'company_attest_policies.updated_by', // Who last changed the attest policy; the company keeps the record.
  'company_attest_limits.user_id', // The attester a limit is for; company configuration, a departed member stops counting.
  'company_attest_limits.updated_by', // Who last changed an attest limit; the company keeps the record.
  'company_attest_substitutes.user_id', // The attester a substitute stands in for; company configuration, a departed member stops counting.
  'company_attest_substitutes.substitute_user_id', // Who stands in; a departed member's attest stops counting.
  'company_attest_substitutes.created_by', // Who named the substitute; the company keeps the record.
  'salary_payslip_checks.checked_by', // Who checked a payslip before approval (lib/salary/run-review.ts); the company keeps the record with the run.
  'salary_run_employees.rd_month_set_by', // Who answered whether the month met the conditions for FoU-avdrag (lib/salary/rd-month.ts); the company keeps the record the declared avdrag rests on.
  'company_settings.salary_auto_run_by', // The person the month's draft salary run is created as (lib/salary/auto-run.ts); company configuration, a departed member stops counting: the job creates nothing without their membership.
  'company_capability_config.decided_by', // Who approved a package switch (a processing-rule change); the company keeps the record.
  'legal_acceptances.user_id', // Which document version a person accepted and when: the evidence of the agreement outlives the account.
  'account_merges.into_user_id', // The record that one login was merged into another: ids and counts, the address cleared at the merge; open requests go with the account (anonymize_user_account).
  'account_merges.from_user_id', // The same record, from the merged login's side; the merged login itself is erased with the account it went into.
  'company_grants.accepted_by', // Who accepted a rule for automatic booking (a dated processing rule); the company keeps the record.
  'company_grants.revoked_by', // Who revoked or superseded that rule; the company keeps the record.
  'company_grant_uses.reviewed_by', // Who reviewed a posting a rule let through; the company keeps the record.
  'company_grant_settings.decided_by', // Who paused or resumed the company's rules; the company keeps the record.
  'booking_review_rules.created_by', // Who set a booking review rule (a dated processing rule); the company keeps the record.
  'booking_review_rules.revoked_by', // Who archived or superseded that rule; the company keeps the record.
  'booking_review_stamps.reviewed_by', // Who reviewed and booked a verifikat a booking review rule matched; the company keeps the record.
  'supplier_invoice_attestations.user_id', // Who attested or rejected a supplier invoice; the company keeps the record.
  'supplier_invoice_attestations.on_behalf_of', // The attester a substitute decided for; the company keeps the record.
  'supplier_invoice_attestations.resubmitted_by', // Who sent a rejected invoice for attest again; the company keeps the record.
  'expense_claim_attestations.user_id', // Who attested or rejected an utlägg; the company keeps the record.
  'expense_claim_attestations.on_behalf_of', // The attester a substitute decided for; the company keeps the record.
  'supplier_invoice_attest_links.attester_user_id', // The attester an attest link speaks for; the link refuses anyone no longer a member.
  'supplier_invoice_attest_batches.attester_user_id', // The attester a batched attest link speaks for; the link refuses anyone no longer a member.
  'supplier_invoices.approved_by', // Who gave the attest; the company keeps the record.
  'self_billing_drafts.created_by', // Who saved a självfaktura draft before it is issued; the company's record (SET NULL on a hard delete).
  'company_payment_verifications.started_by', // Who created the payment provider's verification form link; the company keeps the record.
  'supplier_payee_confirmations.decided_by', // Who confirmed or rejected a supplier account; the company keeps the payment control record.
  'pending_operation_bankid_links.decided_by', // Who decided a proposal with BankID through its link; the signature is evidence the company keeps.
  'vat_check_reviews.actor', // Who accepted or withdrew a VAT warning for a period; the company keeps the review record.
  'vat_momsredovisning_marks.actor', // Who marked a verifikat as a correction, not a momsredovisning, or withdrew it; it decides what the declaration read, the company keeps it.
  'cash_forecast_rows.created_by', // Who added a row to the liquidity forecast; company planning data, the company keeps it.
  'company_portals.created_by', // Who added a supplier portal link; company configuration, the company keeps it.
  'transfer_recipients.created_by', // Who saved a payment recipient; company payment configuration, the company keeps it.
  'bank_payment_allowance_requests.requested_by', // Who asked for more included bank payments a month; the company keeps the request.
  'company_bank_payment_allowances.granted_by', // The operator who set a company's monthly bank payment allowance; the company keeps the record.
  'bokslut_checklist_items.done_by',
  'bokslut_checklist_items.updated_by',
  'contract_revenue_contracts.user_id',
  'contract_revenue_settings.user_id',
  'forenklat_arsbokslut_inputs.eligibility_confirmed_by', // Who confirmed the förening may close with a förenklat årsbokslut; the company keeps the record.
  'forenklat_arsbokslut_inputs.updated_by',
  'chart_of_accounts.user_id',
  'depreciation_schedules.user_id',
  'document_attachments.uploaded_by',
  'document_attachments.user_id',
  'document_classifications.decided_by_user_id', // Who settled a document's type or relevance.
  'agents.user_id', // The person behind a review of an Arkiv record.
  'document_links.created_by_user_id', // Who tied a document to a party, agreement or asset.
  'company_facts.approved_by_user_id', // Who approved an agent's fact proposal.
  'arkiv_findings.resolved_by_user_id', // Who closed a lint finding.
  'event_log.user_id',
  'fiscal_period_tax_adjustments.user_id',
  'ink3_underlag_inputs.updated_by', // Who last saved a förening's INK3 inputs; the company keeps the record.
  'ink2_declaration_inputs.updated_by', // Who last saved a company's INK2 answers; the company keeps the record.
  'ne_declaration_inputs.updated_by', // Who last saved an enskild firma's NE-bilaga inputs; the company keeps the record.
  'tax_loss_carryforwards.updated_by', // Who last saved a year of the underskottsregister; the company keeps the record.
  'fiscal_periods.user_id',
  'journal_entries.user_id',
  'rattelse_actor_names.user_id', // The name of who corrected an entry, kept until that year's bevarandetid ends (BFL 5 kap. 5 §), then deleted daily.
  'journal_entry_no_doc_required.user_id',
  'journal_entry_eu_buyers.user_id', // Who named the buyer of an EU sale on a verifikat; part of the periodisk sammanställning's basis.
  'operations.user_id',
  'payment_match_log.user_id',
  'pending_operations.user_id',
  'receipts.user_id',
  'sie_account_mappings.user_id',
  'sie_imports.user_id',
  'sie_imports.execution_actor_id',
  'migration_jobs.user_id', // Company import provenance and recovery.
  'migration_jobs.review_accepted_by', // Who accepted an import with records left for review.
  'register_import_runs.user_id', // Who ran a customer/supplier/article import.
  'register_import_runs.undone_by', // Who undid it.
  'invoice_completion_work.user_id', // Company invoice recovery, no personal payloads.
  'bokio_supplier_completion_work.user_id', // Company supplier recovery and attribution.
  'migration_source_records.user_id', // Stable provider identities.
  'historical_receivable_references.user_id', // Who reviewed company-owned historical payment provenance.
  'sie_import_chunks.user_id', // Import provenance and resumable accounting work.
  'sie_duplicate_repair_items.user_id', // Reviewed corrections and their immutable receipts.
  'skattekonto_file_imports.user_id',
  'suggestion_log.resolved_by', // Who decided on a booking suggestion.
  'transaction_voucher_links.user_id',
  'transactions.user_id',
  'voucher_gap_explanations.user_id',
  'voucher_sequences.user_id',
  // Invoicing, purchasing and sales channels
  'articles.user_id',
  'customers.user_id',
  'invoice_deliveries.user_id',
  'invoice_delivery_reservations.user_id', // Who is emailing the invoice right now; the row ends with the send.
  'invoice_inbox_items.handled_by', // Who marked a letter the inflow sorter made a task Klar; kept with the item.
  'invoice_inbox_items.user_id',
  'invoice_payments.user_id',
  'invoice_reminders.user_id',
  'invoices.user_id',
  'payment_order_batches.signer_user_id',
  'payment_order_batches.user_id',
  'payment_order_events.actor_user_id',
  'payment_orders.approved_by',
  'payment_orders.cancelled_by',
  'payment_orders.archived_by', // Who moved a cancelled payment out of the payment list; the payment's own record.
  'payment_orders.expense_claims_released_by', // Who let an executed utlägg payment's claims go: the payment's own record.
  'payment_orders.submitted_by',
  'payment_orders.user_id',
  'peppol_access.requested_by',
  'peppol_deliveries.user_id',
  'peppol_registrations.user_id',
  'recurring_invoice_schedules.user_id',
  'rot_rut_payout_requests.user_id',
  'sales_orders.user_id',
  'supplier_invoice_payments.user_id',
  'supplier_invoices.user_id',
  'supplier_payment_batches.cancelled_by',
  'supplier_payment_batches.user_id',
  'suppliers.user_id',
  'pos_sales_days.booked_by',
  'spend_items.booked_by',
  'webshop_orders.hidden_by',
  'webshop_orders.manually_booked_by',
  'webshop_orders.user_id',
  'webshop_payouts.user_id',
  // Payroll, expenses and filings
  'agi_declarations.submitted_by',
  'agi_declarations.user_id',
  // An employee's reported absence and its decision are payroll underlag of
  // the company. The login row keeps who held access; a deleted account's
  // tombstone cannot sign in, so the link reaches nothing.
  'employee_absence_requests.decided_by',
  'employee_absence_requests.requested_by',
  'employee_worked_hours_reports.decided_by',
  'employee_worked_hours_reports.requested_by',
  'employee_pay_input_reports.decided_by',
  'employee_pay_input_reports.requested_by',
  // An expense an employee reported and its decision: the underlag of the
  // expense claim it became, kept by the company like the claim.
  'employee_expense_reports.decided_by',
  'employee_expense_reports.requested_by',
  'employee_logins.invited_by',
  'employee_logins.revoked_by',
  'employee_logins.user_id',
  'employee_benefits.user_id',
  'employee_opening_balances.created_by',
  'employee_opening_balances.updated_by',
  'employee_recurring_lines.user_id',
  'employees.user_id',
  'expense_claims.user_id',
  'expense_payout_batches.user_id',
  'mileage_trips.user_id',
  'salary_payment_files.user_id', // Archived bank payment files: BFL 7 kap. 1 §, seven-year retention.
  'salary_payslip_deliveries.user_id',
  'salary_payslip_links.user_id',
  'salary_runs.approved_by',
  'salary_runs.booked_by',
  'salary_runs.user_id',
  'shift_premium_rules.created_by',
  'tax_assessment_notices.user_id',
  'vacation_year_closures.closed_by',
  // Annual reports and Bolagsverket
  'annual_report_profiles.user_id',
  'annual_report_step_approvals.approved_by', // Who approved a step of the nine-step årsredovisning: the review trail before the lock.
  'annual_report_validation_runs.user_id',
  'annual_report_versions.finalized_by',
  'annual_report_versions.user_id',
  'fiscal_period_frameworks.user_id', // Who chose a räkenskapsår's K2/K3 framework (a change of accounting principle); the company keeps the record.
  'arsredovisning_narratives.user_id',
  'arsredovisning_signature_requests.evidence_recorded_by',
  'arsredovisning_signature_requests.user_id',
  'arsredovisning_submissions.user_id',
  'bolagsverket_avtal_acceptances.user_id',
  'bolagsverket_subscriptions.user_id',
  // Company, team and configuration
  'agent_memory.created_by_user_id',
  // Who filed and who answered a question put to the company: the company keeps its question list.
  'company_questions.answered_by',
  'company_questions.created_by_user_id',
  // A byrå's recurring tasks for a client: who created each one, who owns it
  // and who ticked each occurrence done. The firm's record of the work it did
  // for the client; an erased owner leaves the team, and the week view then
  // shows the task as having no owner.
  'byra_task_rules.assignee_user_id',
  'byra_task_rules.created_by',
  'byra_task_completions.done_by',
  // Hours worked for a byrå's clients: the basis of what the firm invoices
  // them. An erased person's hours stay with the firm, shown as a deleted
  // account, and a week it locked stays locked with them.
  'byra_invoicing.updated_by',
  'byra_client_agreements.updated_by',
  'byra_time_entries.created_by',
  'byra_time_entries.user_id',
  'byra_time_weeks.user_id',
  'byra_time_weeks.locked_by',
  // Who made a byrå's kundkännedom record of a client: the firm's documentation
  // of its due diligence, kept five years after the relationship ends (Lag
  // 2017:630 5 kap. 3 §); an erased author shows as a deleted account.
  'byra_client_kyc.created_by',
  // Who read the registers for that record: the same documentation, kept as long.
  'byra_client_register_checks.checked_by',
  'agent_profiles.verified_by_user_id',
  'company_skills.created_by',
  'community_feedback.user_id', // An upvote on a shared item: one count among others, no personal content.
  'api_keys.sod_acknowledged_by',
  // Who sponsored, created and revoked a company's service account: the
  // behandlingshistorik names them for every write the account made. An
  // erased sponsor is no longer a member, so the account is suspended.
  'service_accounts.created_by',
  'service_accounts.revoked_by',
  'service_accounts.sponsor_user_id',
  // Who an agent acted for and who last paused it: attribution of every write
  // its keys made names the sponsor. Erasure deletes the keys themselves, so
  // an erased sponsor's agents can no longer act.
  'agent_identities.paused_by',
  'agent_identities.sponsor_user_id',
  // Who at the byrå limited a connection, and each change of it: the byrå's record.
  'connection_limits.set_by',
  'connection_limit_changes.changed_by',
  'booking_template_hidden.hidden_by',
  'booking_template_library.created_by',
  'brand_signup_allowlist.created_by',
  'categorization_templates.user_id',
  'companies.created_by',
  'company_invitations.invited_by',
  'company_members.invited_by',
  // Who at a byrå asked to take the company in and which owner answered: the
  // company's record of how it joined the byrå's client list.
  'company_team_transfer_requests.decided_by',
  'company_team_transfer_requests.requested_by',
  // Who at a byrå chose that it pays for a client company, or asked the
  // company to pay itself: the byrå's record behind what it is charged.
  'byra_company_payers.chosen_by',
  // Who answered whether Accounted's question agent may ask the company: the
  // company's record of its answer.
  'company_settings.agent_questions_decided_by',
  'company_settings.user_id',
  'counterparty_aliases.user_id',
  'deadlines.user_id',
  'extension_data.user_id',
  'mapping_rules.user_id',
  'parties.user_id',
  'party_decisions.user_id',
  'party_facts.user_id',
  'party_identities.user_id',
  'team_invitations.invited_by',
  'teams.created_by',
  // Collections connection: who consented to the provider's terms, accepted
  // them, chose the reminder batch, ended it or last changed its rules. The
  // company's record of its agreement with the provider and of its posting
  // rules (behandlingshistorik).
  'collection_connection_events.actor_user_id',
  'collection_connections.consented_by',
  'collection_connections.ended_by',
  'collection_connections.ladder_enabled_by',
  'collection_connections.terms_accepted_by',
  'collection_connections.user_id',
  // Digital mailboxes (Kivra, Billo): who connected the company's mailbox,
  // who made the company a sender and who sent each invoice to a mailbox.
  // The company's record of its own mail and of how an invoice reached the
  // customer.
  'digital_mailbox_connections.receive_connected_by',
  'digital_mailbox_connections.send_activated_by',
  'digital_mailbox_dispatches.sent_by',
  // Priced usage: who asked for use above what is included, who opened its
  // charge and who turned it off. The company's record of what it pays for.
  'usage_consents.accepted_by',
  'usage_consents.revoked_by',
  'usage_requests.requested_by',
  // Autogiro: who wrote each file for Bankgirot or read each report. The
  // company's record of which debits it asked its bank for, and on whose word.
  'autogiro_files.created_by',
  // Collection cases: who handed the invoice over and who decided each step
  // (pause, withdraw, approve). The company's record of what it demanded of
  // its customer and on whose word.
  'collection_case_events.actor_user_id',
  'collection_cases.opened_by',
  // Payment forwards: who marked a failed or partly ignored report to the
  // provider as handled. The company's record of who closed that question.
  'collection_payment_forwards.attention_resolved_by',
  // Bank sweep: who said a bank row that may have paid an invoice under
  // collection pays something else. The company's record of why the case
  // went on.
  'collection_sweep_hits.resolved_by',
  // Collected payments and payouts: who booked each, and who chose the
  // account for a payout line the ledger could not place. The company's
  // record of who decided a posting.
  'collection_collected_payments.booked_by',
  'collection_settlement_lines.account_chosen_by',
  'collection_settlements.booked_by',
  // ...and who confirmed a payout is not a duplicate of a voucher booked by
  // hand, or marked it handled elsewhere: the company's record of why a
  // payout was booked or left out.
  'collection_settlements.duplicate_cleared_by',
  'collection_settlements.ignored_by',
  // Kundförlust: who decided that a claim is doubtful, lost or recovered.
  // The company's record of why a receivable left its books (BFL 5 kap 6 §).
  'invoice_write_offs.decided_by',
  // Kvittning: who set a customer invoice off against a supplier invoice.
  // The company's record of why both invoices were settled (BFL 5 kap 7 §).
  'counterparty_setoffs.user_id',
  // Company integrations: the company's accounts, not the person's
  'pos_connections.created_by',
  'pos_connections.ended_by',
  'spend_connections.created_by',
  'spend_connections.ended_by',
  'payment_feed_connections.created_by',
  'payment_feed_connections.ended_by',
  'nyehandel_connections.user_id',
  // Who handed a supplier invoice over to be paid: the company's record of a payment instruction.
  'supplier_invoice_provider_handoffs.created_by',
  'shopify_connections.user_id',
  'skatteverket_company_connections.created_by',
  'stripe_connections.user_id',
  'webshop_store_settings.user_id',
  'woocommerce_connections.user_id',
  'zettle_connections.user_id',
])

/** Erased tables the behavioural test seeds and expects to be emptied for the user. */
const DELETED_FOR_USER = [
  'agent_conversations',
  'agent_rate_counters',
  'bankid_enrichment',
  'bankid_identities',
  'calendar_feeds',
  'chat_messages',
  'chat_sessions',
  'company_members',
  'email_change_requests',
  'idempotency_keys',
  'mcp_tasks',
  'notice_dismissals',
  'notification_log',
  'notification_settings',
  'oauth_client_registrations',
  'oauth_flows',
  'push_subscriptions',
  'sandbox_seed_attempts',
  'skatteverket_tokens',
  'user_preferences',
] as const

describe('account erasure (pg)', () => {
  it('classifies every foreign key from public to auth.users as erased or retained', async () => {
    const { rows } = await getPool().query<{ fk: string }>(
      `SELECT c.relname || '.' || a.attname AS fk
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       JOIN LATERAL unnest(con.conkey) AS k(attnum) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
       WHERE con.contype = 'f' AND con.confrelid = 'auth.users'::regclass`,
    )
    const actual = new Set(rows.map((r) => r.fk))

    const unclassified = [...actual].filter((fk) => !ERASED.has(fk) && !RETAINED.has(fk)).sort()
    const stale = [...ERASED, ...RETAINED].filter((fk) => !actual.has(fk)).sort()
    const both = [...ERASED].filter((fk) => RETAINED.has(fk))

    expect(
      unclassified,
      'New foreign key to auth.users. Its ON DELETE CASCADE never fires (deleted accounts keep a ' +
        'tombstone auth.users row), so decide: erase it in public.erase_user_personal_data and add ' +
        'it to ERASED, or add it to RETAINED because the company must keep it.',
    ).toEqual([])
    expect(stale, 'Classified foreign key no longer exists: remove it from the list.').toEqual([])
    expect(both).toEqual([])
  })

  it('erase_user_personal_data reaches every table classified as erased', async () => {
    const { rows } = await getPool().query<{ def: string }>(
      `SELECT pg_get_functiondef('public.erase_user_personal_data(uuid)'::regprocedure) AS def`,
    )
    // Strip comments first, then require a real DELETE or UPDATE on the table:
    // a mention in a comment or a join must not count as erasing it.
    const body = rows[0]!.def.replace(/--[^\n]*/g, '')
    const missing = [...new Set([...ERASED].map((fk) => fk.split('.')[0]!))].filter(
      (table) => !new RegExp(`\\b(DELETE\\s+FROM|UPDATE)\\s+public\\.${table}\\b`, 'i').test(body),
    )
    expect(missing).toEqual([])
  })

  it('erase_user_personal_data cannot be executed by anon, authenticated or service_role', async () => {
    // It has no auth.uid() check of its own: only anonymize_user_account
    // (after its guards) and the migration role may run it.
    const { rows } = await getPool().query<{ anon: boolean; authenticated: boolean; service: boolean }>(
      `SELECT
         has_function_privilege('anon', 'public.erase_user_personal_data(uuid)', 'EXECUTE') AS anon,
         has_function_privilege('authenticated', 'public.erase_user_personal_data(uuid)', 'EXECUTE') AS authenticated,
         has_function_privilege('service_role', 'public.erase_user_personal_data(uuid)', 'EXECUTE') AS service`,
    )
    expect(rows[0]).toEqual({ anon: false, authenticated: false, service: false })
  })

  it('erases personal data, revokes consents and keeps company records', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({
      createdBy: userId,
      name: 'Erasure Test EF',
      entityType: 'enskild_firma',
    })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId })
    // Owning only archived companies is what lets a user delete the account.
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [companyId])

    await withUserContext(userId, async (client) => {
      // Seed as the session superuser inside the transaction, so every row
      // rolls back with it; then call the RPC as the user.
      await client.query('RESET ROLE')

      await client.query(
        `INSERT INTO public.profiles (id, email, full_name, avatar_url)
         VALUES ($1, $2, 'PG Erasure', 'https://example.test/a.png')
         ON CONFLICT (id) DO UPDATE
           SET email = EXCLUDED.email, full_name = EXCLUDED.full_name, avatar_url = EXCLUDED.avatar_url`,
        [userId, `pg-real-${userId}@test.invalid`],
      )
      await client.query(
        `UPDATE auth.users SET raw_user_meta_data = '{"full_name": "PG Erasure"}'::jsonb WHERE id = $1`,
        [userId],
      )
      // A Google identity whose email is the account address: if identities
      // were deleted after the email is cleared, unlink_old_address_identities
      // would re-insert an email identity for the tombstone.
      await client.query(
        `INSERT INTO auth.identities (id, user_id, provider, provider_id, identity_data, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, 'google', $2, $3::jsonb, now(), now())`,
        [
          userId,
          `google-${userId}`,
          JSON.stringify({
            sub: `google-${userId}`,
            email: `pg-real-${userId}@test.invalid`,
            full_name: 'PG Erasure',
            avatar_url: 'https://example.test/a.png',
          }),
        ],
      )
      await client.query(`INSERT INTO auth.refresh_tokens (token, user_id, revoked) VALUES ($1, $2, false)`, [
        randomUUID(),
        userId,
      ])
      // GoTrue creates auth.sessions at startup; the pg-real image has none.
      await client.query(
        `CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)`,
      )
      await client.query(`INSERT INTO auth.sessions (id, user_id) VALUES (gen_random_uuid(), $1)`, [userId])

      await client.query(
        `INSERT INTO public.bankid_identities (user_id, personal_number_hash, personal_number_enc)
         VALUES ($1, $2, '\\x00'::bytea)`,
        [userId, randomUUID()],
      )
      await client.query(`INSERT INTO public.bankid_enrichment (user_id, company_roles) VALUES ($1, $2::jsonb)`, [
        userId,
        JSON.stringify([
          { companyRegistrationNumber: '1900010100000000', legalEntityType: 'Enskild näringsidkare' },
        ]),
      ])
      await client.query(
        `INSERT INTO public.skatteverket_tokens (user_id, company_id, access_token, refresh_token, expires_at)
         VALUES ($1, $2, 'access', 'refresh', now() + interval '1 hour')`,
        [userId, companyId],
      )
      const { rows: conversationRows } = await client.query<{ id: string }>(
        `INSERT INTO public.agent_conversations (company_id, user_id, intent_id)
         VALUES ($1, $2, 'pg-erasure') RETURNING id`,
        [companyId, userId],
      )
      const conversationId = conversationRows[0]!.id
      await client.query(
        `INSERT INTO public.agent_messages (conversation_id, role, content) VALUES ($1, 'user', '{"text": "hej"}'::jsonb)`,
        [conversationId],
      )
      await client.query(
        `INSERT INTO public.agent_rate_counters (user_id, window_kind, window_key) VALUES ($1, 'day', '2026-09-10')`,
        [userId],
      )
      const { rows: chatRows } = await client.query<{ id: string }>(
        `INSERT INTO public.chat_sessions (user_id, company_id) VALUES ($1, $2) RETURNING id`,
        [userId, companyId],
      )
      await client.query(
        `INSERT INTO public.chat_messages (session_id, user_id, role, content, company_id)
         VALUES ($1, $2, 'user', 'hej', $3)`,
        [chatRows[0]!.id, userId, companyId],
      )
      await client.query(
        `INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth)
         VALUES ($1, 'https://push.example.test/1', 'p256dh', 'auth')`,
        [userId],
      )
      await client.query(`INSERT INTO public.notification_settings (user_id) VALUES ($1)`, [userId])
      await client.query(
        `INSERT INTO public.notification_log (user_id, notification_type, reference_id, days_before)
         VALUES ($1, 'tax_deadline', gen_random_uuid(), 7)`,
        [userId],
      )
      await client.query(
        `INSERT INTO public.notice_dismissals (company_id, user_id, notice_id) VALUES ($1, $2, 'pg-erasure')`,
        [companyId, userId],
      )
      await client.query(
        `INSERT INTO public.email_change_requests (user_id, target_email) VALUES ($1, 'new@example.test')`,
        [userId],
      )
      await client.query(`INSERT INTO public.calendar_feeds (user_id, company_id) VALUES ($1, $2)`, [
        userId,
        companyId,
      ])
      await client.query(
        `INSERT INTO public.oauth_flows (id, kind, company_id, user_id, origin, redirect_uri, expires_at)
         VALUES ($1, 'skatteverket', $2, $3, 'https://app.example.test', 'https://app.example.test/cb', now() + interval '10 minutes')`,
        [randomUUID(), companyId, userId],
      )
      await client.query(
        `INSERT INTO public.oauth_client_registrations (user_id, client_name, redirect_uri)
         VALUES ($1, 'pg-erasure', 'https://client.example.test/cb')`,
        [userId],
      )
      await client.query(
        `INSERT INTO public.idempotency_keys (user_id, company_id, key, request_hash, response_status)
         VALUES ($1, $2, $3, 'hash', 'success')`,
        [userId, companyId, randomUUID()],
      )
      await client.query(`INSERT INTO public.mcp_tasks (company_id, user_id, tool_name) VALUES ($1, $2, 'pg_erasure')`, [
        companyId,
        userId,
      ])
      await client.query(`INSERT INTO public.sandbox_seed_attempts (user_id, status) VALUES ($1, 'complete')`, [
        userId,
      ])
      await client.query(`INSERT INTO public.user_preferences (user_id) VALUES ($1)`, [userId])
      const { rows: bankRows } = await seedAsServer(client, () =>
        client.query<{ id: string }>(
          `INSERT INTO public.bank_connections (user_id, company_id, provider, status, session_id, authorization_id, oauth_state, accounts_data)
           VALUES ($1, $2, 'seb-se', 'active', 'session-1', 'authorization-1', 'state-1', '[{"iban": "SE0000000000000000000000"}]'::jsonb)
           RETURNING id`,
          [userId, companyId],
        ),
      )
      const { rows: mailRows } = await client.query<{ id: string }>(
        `INSERT INTO public.mail_connections (company_id, provider, email_address, encrypted_refresh_token, encrypted_access_token, connected_by, status)
         VALUES ($1, 'gmail', 'person@example.test', 'enc-refresh', 'enc-access', $2, 'active')
         RETURNING id`,
        [companyId, userId],
      )

      for (const table of DELETED_FOR_USER) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table} WHERE user_id = $1`,
          [userId],
        )
        expect(rows[0]!.n, `seeded ${table}`).toBeGreaterThan(0)
      }

      await client.query('SET LOCAL ROLE authenticated')
      await client.query('SELECT public.anonymize_user_account($1)', [userId])
      await client.query('RESET ROLE')

      for (const table of DELETED_FOR_USER) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table} WHERE user_id = $1`,
          [userId],
        )
        expect(rows[0]!.n, `${table} after erasure`).toBe(0)
      }

      const { rows: messageRows } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.agent_messages WHERE conversation_id = $1`,
        [conversationId],
      )
      expect(messageRows[0]!.n).toBe(0)

      const { rows: bank } = await client.query(
        `SELECT status, session_id, authorization_id, oauth_state, accounts_data
         FROM public.bank_connections WHERE id = $1`,
        [bankRows[0]!.id],
      )
      expect(bank[0]).toEqual({
        status: 'revoked',
        session_id: null,
        authorization_id: null,
        oauth_state: null,
        accounts_data: null,
      })

      const { rows: mail } = await client.query<{
        status: string
        email_address: string
        encrypted_refresh_token: string
        encrypted_access_token: string | null
        connected_by: string | null
      }>(
        `SELECT status, email_address, encrypted_refresh_token, encrypted_access_token, connected_by
         FROM public.mail_connections WHERE id = $1`,
        [mailRows[0]!.id],
      )
      expect(mail[0]!.status).toBe('revoked')
      expect(mail[0]!.email_address).not.toContain('person@example.test')
      expect(mail[0]!.encrypted_refresh_token).toBe('')
      expect(mail[0]!.encrypted_access_token).toBeNull()
      expect(mail[0]!.connected_by).toBeNull()

      const { rows: profile } = await client.query(
        `SELECT email, full_name, avatar_url, anonymized_at IS NOT NULL AS anonymized
         FROM public.profiles WHERE id = $1`,
        [userId],
      )
      expect(profile[0]).toEqual({ email: null, full_name: null, avatar_url: null, anonymized: true })

      const { rows: authUser } = await client.query(
        `SELECT email, raw_user_meta_data AS user_meta FROM auth.users WHERE id = $1`,
        [userId],
      )
      expect(authUser[0]).toEqual({ email: null, user_meta: {} })

      const { rows: authLeft } = await client.query<{ identities: number; refresh_tokens: number; sessions: number }>(
        `SELECT
           (SELECT count(*)::int FROM auth.identities WHERE user_id = $1) AS identities,
           (SELECT count(*)::int FROM auth.refresh_tokens WHERE user_id = $1::text) AS refresh_tokens,
           (SELECT count(*)::int FROM auth.sessions WHERE user_id = $1) AS sessions`,
        [userId],
      )
      expect(authLeft[0]).toEqual({ identities: 0, refresh_tokens: 0, sessions: 0 })

      // Company records stay, pointing at the tombstone id.
      const { rows: kept } = await client.query<{ companies: number; fiscal_periods: number }>(
        `SELECT
           (SELECT count(*)::int FROM public.companies WHERE id = $1 AND created_by = $3) AS companies,
           (SELECT count(*)::int FROM public.fiscal_periods WHERE id = $2) AS fiscal_periods`,
        [companyId, fiscalPeriodId, userId],
      )
      expect(kept[0]).toEqual({ companies: 1, fiscal_periods: 1 })

      // The repair pass runs the same function over tombstones that were
      // already anonymized: a second run must be a clean no-op.
      await client.query('SELECT public.erase_user_personal_data($1)', [userId])
      const { rows: again } = await client.query<{ status: string }>(
        `SELECT status FROM public.bank_connections WHERE id = $1`,
        [bankRows[0]!.id],
      )
      expect(again[0]!.status).toBe('revoked')
    })
  })
  it('erases the PSU-IDs kept for the person\'s connections and signings, and keeps everyone else\'s', async () => {
    // bank_connection_psus and payment_batch_psus have no key to auth.users:
    // their rows go with their connection or signing (ON DELETE CASCADE), and
    // erasure deletes those of the connections the person owns and of the
    // signings they submitted or signed (the connections are revoked anyway).
    const userId = await insertAuthUser()
    const otherId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: otherId, name: 'PSU Erasure AB' })
    await insertCompanyMember({ companyId, userId: otherId, role: 'owner' })
    await insertCompanyMember({ companyId, userId, role: 'member' })

    await withUserContext(userId, async (client) => {
      await client.query('RESET ROLE')
      const connection = async (owner: string) => {
        const { rows } = await seedAsServer(client, () =>
          client.query<{ id: string }>(
            `INSERT INTO public.bank_connections (user_id, company_id, provider, status, session_id)
             VALUES ($1, $2, 'seb-se', 'active', $3) RETURNING id`,
            [owner, companyId, randomUUID()],
          ),
        )
        await client.query(
          `INSERT INTO public.bank_connection_psus (connection_id, company_id, psu_id_enc, source) VALUES ($1, $2, '\\xc0ffee', 'typed')`,
          [rows[0]!.id, companyId],
        )
        return rows[0]!.id
      }
      const signing = async (submittedBy: string, signedBy: string | null) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.payment_order_batches (company_id, user_id, signer_user_id, provider, signing_target, order_count, total_amount, currency)
           VALUES ($1, $2, $3, 'open_payments', 'payment', 1, 1000, 'SEK') RETURNING id`,
          [companyId, submittedBy, signedBy],
        )
        await client.query(`INSERT INTO public.payment_batch_psus (batch_id, company_id, psu_id_enc) VALUES ($1, $2, '\\xc0ffee')`, [rows[0]!.id, companyId])
        return rows[0]!.id
      }
      const own = await connection(userId)
      const others = await connection(otherId)
      const submitted = await signing(userId, null)
      const signed = await signing(otherId, userId)
      const unrelated = await signing(otherId, otherId)

      await client.query('SELECT public.erase_user_personal_data($1)', [userId])

      const left = async (table: string, key: string, id: string) =>
        (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE ${key} = $1`, [id])).rows[0]!.n
      expect(await left('bank_connection_psus', 'connection_id', own)).toBe(0)
      expect(await left('bank_connection_psus', 'connection_id', others)).toBe(1)
      expect(await left('payment_batch_psus', 'batch_id', submitted)).toBe(0)
      expect(await left('payment_batch_psus', 'batch_id', signed)).toBe(0)
      expect(await left('payment_batch_psus', 'batch_id', unrelated)).toBe(1)
      // The connection and the signings themselves stay: the company's records.
      expect(await left('bank_connections', 'id', own)).toBe(1)
      expect(await left('payment_order_batches', 'id', submitted)).toBe(1)
    })
  })

  it('revokes a bank consent in a migration-reset source company and keeps the archive otherwise immutable', async () => {
    const userId = await insertAuthUser()
    const sourceCompanyId = await insertCompany({ createdBy: userId, name: 'Reset Source AB' })
    const replacementCompanyId = await insertCompany({ createdBy: userId, name: 'Reset Replacement AB' })
    await insertCompanyMember({ companyId: sourceCompanyId, userId, role: 'owner' })
    await getPool().query(`UPDATE public.companies SET archived_at = now() WHERE id = $1`, [sourceCompanyId])

    await withUserContext(userId, async (client) => {
      await client.query('RESET ROLE')
      // The connection goes in before the reset row: the archive refuses inserts too.
      const { rows: bankRows } = await seedAsServer(client, () =>
        client.query<{ id: string }>(
          `INSERT INTO public.bank_connections (user_id, company_id, provider, status, session_id, authorization_id, oauth_state, accounts_data)
           VALUES ($1, $2, 'seb-se', 'active', 'session-1', 'authorization-1', 'state-1', '[{"iban": "SE0000000000000000000000"}]'::jsonb)
           RETURNING id`,
          [userId, sourceCompanyId],
        ),
      )
      const bankId = bankRows[0]!.id
      await client.query(
        `INSERT INTO public.company_migration_resets (source_company_id, replacement_company_id, reason, confirmation_snapshot, source_counts)
         VALUES ($1, $2, 'pg-real erasure test of a reset source', '{}'::jsonb, '{}'::jsonb)`,
        [sourceCompanyId, replacementCompanyId],
      )

      // A revoke that also changes anything else is still refused.
      await client.query('SAVEPOINT archive_guard')
      await expect(
        client.query(
          `UPDATE public.bank_connections
              SET status = 'revoked', session_id = NULL, authorization_id = NULL, oauth_state = NULL,
                  accounts_data = NULL, bank_name = 'changed'
            WHERE id = $1`,
          [bankId],
        ),
      ).rejects.toThrow(/immutable/i)
      await client.query('ROLLBACK TO SAVEPOINT archive_guard')

      await client.query('SET LOCAL ROLE authenticated')
      await client.query('SELECT public.anonymize_user_account($1)', [userId])
      await client.query('RESET ROLE')

      const { rows: bank } = await client.query(
        `SELECT status, session_id, authorization_id, oauth_state, accounts_data
         FROM public.bank_connections WHERE id = $1`,
        [bankId],
      )
      expect(bank[0]).toEqual({
        status: 'revoked',
        session_id: null,
        authorization_id: null,
        oauth_state: null,
        accounts_data: null,
      })

      // Once only: the same revoke again would still bump updated_at on an
      // immutable archive row, so it is refused, and the repair pass (which
      // only updates rows that still hold something) stays a no-op here.
      await client.query('SAVEPOINT repeat_revoke')
      await expect(
        client.query(
          `UPDATE public.bank_connections
              SET status = 'revoked', session_id = NULL, authorization_id = NULL, oauth_state = NULL,
                  accounts_data = NULL
            WHERE id = $1`,
          [bankId],
        ),
      ).rejects.toThrow(/immutable/i)
      await client.query('ROLLBACK TO SAVEPOINT repeat_revoke')
      await client.query('SELECT public.erase_user_personal_data($1)', [userId])
    })
  })
})
