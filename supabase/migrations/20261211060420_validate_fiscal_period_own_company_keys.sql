-- Validate the foreign keys added NOT VALID in 20261211060410.
-- pg-test: tests/pg/fiscal-period-own-company.pg.test.ts
--
-- Separate transaction: each scan runs under SHARE UPDATE EXCLUSIVE, which
-- lets reads and writes go on, not under the ACCESS EXCLUSIVE lock of the
-- preceding migration. VALIDATE CONSTRAINT only reads the rows; nothing is
-- rewritten.
--
-- journal_entries is a large table, so the statement timeout is lifted while
-- the keys are validated (precedent 20261127161101). Set for the session and
-- reset at the end: the settings also hold where each statement of a
-- migration commits on its own (docs/SELF-HOSTING.md).

SET lock_timeout = '5s';
SET statement_timeout = 0;

ALTER TABLE public.journal_entries
  VALIDATE CONSTRAINT journal_entries_fiscal_period_id_fkey;
ALTER TABLE public.sie_imports
  VALIDATE CONSTRAINT sie_imports_fiscal_period_id_fkey;
ALTER TABLE public.voucher_sequences
  VALIDATE CONSTRAINT voucher_sequences_fiscal_period_id_fkey;
ALTER TABLE public.fiscal_periods
  VALIDATE CONSTRAINT fiscal_periods_previous_period_id_fkey;
ALTER TABLE public.voucher_gap_explanations
  VALIDATE CONSTRAINT voucher_gap_explanations_fiscal_period_id_fkey;
ALTER TABLE public.depreciation_schedules
  VALIDATE CONSTRAINT depreciation_schedules_fiscal_period_id_fkey;
ALTER TABLE public.arsredovisning_signature_requests
  VALIDATE CONSTRAINT arsredovisning_signature_requests_fiscal_period_id_fkey;
ALTER TABLE public.arsredovisning_narratives
  VALIDATE CONSTRAINT arsredovisning_narratives_fiscal_period_id_fkey;
ALTER TABLE public.arsredovisning_submissions
  VALIDATE CONSTRAINT arsredovisning_submissions_fiscal_period_id_fkey;
ALTER TABLE public.fiscal_period_tax_adjustments
  VALIDATE CONSTRAINT fiscal_period_tax_adjustments_fiscal_period_id_fkey;
ALTER TABLE public.annual_report_profiles
  VALIDATE CONSTRAINT annual_report_profiles_fiscal_period_id_fkey;
ALTER TABLE public.annual_report_versions
  VALIDATE CONSTRAINT annual_report_versions_fiscal_period_id_fkey;
ALTER TABLE public.annual_report_validation_runs
  VALIDATE CONSTRAINT annual_report_validation_runs_fiscal_period_id_fkey;
ALTER TABLE public.bokslut_checklist_items
  VALIDATE CONSTRAINT bokslut_checklist_items_fiscal_period_id_fkey;
ALTER TABLE public.kontantmetod_cutoff_entries
  VALIDATE CONSTRAINT kontantmetod_cutoff_entries_fiscal_period_id_fkey;
ALTER TABLE public.forenklat_arsbokslut_inputs
  VALIDATE CONSTRAINT forenklat_arsbokslut_inputs_fiscal_period_id_fkey;
ALTER TABLE public.finance_lease_postings
  VALIDATE CONSTRAINT finance_lease_postings_fiscal_period_id_fkey;
ALTER TABLE public.inventory_counts
  VALIDATE CONSTRAINT inventory_counts_fiscal_period_id_fkey;
ALTER TABLE public.corporate_meetings
  VALIDATE CONSTRAINT corporate_meetings_fiscal_period_id_fkey;
ALTER TABLE public.asset_value_adjustments
  VALIDATE CONSTRAINT asset_value_adjustments_fiscal_period_id_fkey;
ALTER TABLE public.deferred_tax_assessments
  VALIDATE CONSTRAINT deferred_tax_assessments_fiscal_period_id_fkey;
ALTER TABLE public.deferred_tax_items
  VALIDATE CONSTRAINT deferred_tax_items_fiscal_period_id_fkey;
ALTER TABLE public.k3_transitions
  VALIDATE CONSTRAINT k3_transitions_fiscal_period_id_fkey;
ALTER TABLE public.contract_revenue_bookings
  VALIDATE CONSTRAINT contract_revenue_bookings_fiscal_period_id_fkey;
ALTER TABLE public.annual_report_step_approvals
  VALIDATE CONSTRAINT annual_report_step_approvals_fiscal_period_id_fkey;

RESET statement_timeout;
RESET lock_timeout;
