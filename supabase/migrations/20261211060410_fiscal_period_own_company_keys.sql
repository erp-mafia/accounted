-- A verifikat belongs to a räkenskapsår of its own company, and so does every
-- other row that names one.
-- pg-test: tests/pg/fiscal-period-own-company.pg.test.ts
--
-- Same-company integrity by construction (the dimensions pattern), as the
-- newer tables have it (fiscal_period_frameworks 20261030040201, budgets
-- 20261031121100, the declaration inputs) and the salary rows since
-- 20261211030500: the key holds the row's company_id beside the year it
-- names, (fiscal_period_id, company_id) -> fiscal_periods (id, company_id).
--
-- Each key replaces the one on the id alone, with the same name and the same
-- ON DELETE action: a year that is removed takes the same rows along as
-- before, a refusal names the same constraint, and the embeds that name the
-- key (fiscal_periods!journal_entries_fiscal_period_id_fkey) find it.
-- Replaced, not added beside it: with two keys between two tables PostgREST
-- refuses the embeds that name none, fiscal_periods!inner(...) (PGRST201).
-- Made in the order the old ones were.
--
-- The keys are added NOT VALID, so this migration scans nothing: new rows are
-- checked at once, and 20261211060420 validates the existing ones in its own
-- transaction.
--
-- Replacing a key locks both its tables for a moment, and nearly every request
-- uses journal_entries or fiscal_periods. So every lock is taken before the
-- first change, the first with a short wait and the rest with none: a request
-- waits two seconds at most, and the migration never holds one table while it
-- waits for another, so the two cannot deadlock. When a table is taken, it
-- lets go of the ones it has and tries again.
DO $$
BEGIN
  PERFORM set_config('lock_timeout', '2s', true);

  FOR attempt IN 1..20 LOOP
    BEGIN
      LOCK TABLE public.journal_entries IN ACCESS EXCLUSIVE MODE;
      LOCK TABLE
        public.fiscal_periods, public.sie_imports, public.voucher_sequences,
        public.voucher_gap_explanations, public.depreciation_schedules,
        public.arsredovisning_signature_requests,
        public.arsredovisning_narratives, public.arsredovisning_submissions,
        public.fiscal_period_tax_adjustments, public.annual_report_profiles,
        public.annual_report_versions, public.annual_report_validation_runs,
        public.bokslut_checklist_items, public.kontantmetod_cutoff_entries,
        public.forenklat_arsbokslut_inputs, public.finance_lease_postings,
        public.inventory_counts, public.corporate_meetings,
        public.asset_value_adjustments, public.deferred_tax_assessments,
        public.deferred_tax_items, public.k3_transitions,
        public.contract_revenue_bookings, public.annual_report_step_approvals
        IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 20 THEN
        RAISE;
      END IF;
      PERFORM pg_sleep(1);
    END;
  END LOOP;

  ALTER TABLE public.journal_entries
    DROP CONSTRAINT journal_entries_fiscal_period_id_fkey;
  ALTER TABLE public.journal_entries
    ADD CONSTRAINT journal_entries_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  -- Only the year is cleared: the import stays its company's.
  ALTER TABLE public.sie_imports
    DROP CONSTRAINT sie_imports_fiscal_period_id_fkey;
  ALTER TABLE public.sie_imports
    ADD CONSTRAINT sie_imports_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id)
    ON DELETE SET NULL (fiscal_period_id) NOT VALID;

  ALTER TABLE public.voucher_sequences
    DROP CONSTRAINT voucher_sequences_fiscal_period_id_fkey;
  ALTER TABLE public.voucher_sequences
    ADD CONSTRAINT voucher_sequences_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  -- The year before this one.
  ALTER TABLE public.fiscal_periods
    DROP CONSTRAINT fiscal_periods_previous_period_id_fkey;
  ALTER TABLE public.fiscal_periods
    ADD CONSTRAINT fiscal_periods_previous_period_id_fkey
    FOREIGN KEY (previous_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) NOT VALID;

  ALTER TABLE public.voucher_gap_explanations
    DROP CONSTRAINT voucher_gap_explanations_fiscal_period_id_fkey;
  ALTER TABLE public.voucher_gap_explanations
    ADD CONSTRAINT voucher_gap_explanations_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.depreciation_schedules
    DROP CONSTRAINT depreciation_schedules_fiscal_period_id_fkey;
  ALTER TABLE public.depreciation_schedules
    ADD CONSTRAINT depreciation_schedules_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.arsredovisning_signature_requests
    DROP CONSTRAINT arsredovisning_signature_requests_fiscal_period_id_fkey;
  ALTER TABLE public.arsredovisning_signature_requests
    ADD CONSTRAINT arsredovisning_signature_requests_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.arsredovisning_narratives
    DROP CONSTRAINT arsredovisning_narratives_fiscal_period_id_fkey;
  ALTER TABLE public.arsredovisning_narratives
    ADD CONSTRAINT arsredovisning_narratives_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.arsredovisning_submissions
    DROP CONSTRAINT arsredovisning_submissions_fiscal_period_id_fkey;
  ALTER TABLE public.arsredovisning_submissions
    ADD CONSTRAINT arsredovisning_submissions_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.fiscal_period_tax_adjustments
    DROP CONSTRAINT fiscal_period_tax_adjustments_fiscal_period_id_fkey;
  ALTER TABLE public.fiscal_period_tax_adjustments
    ADD CONSTRAINT fiscal_period_tax_adjustments_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.annual_report_profiles
    DROP CONSTRAINT annual_report_profiles_fiscal_period_id_fkey;
  ALTER TABLE public.annual_report_profiles
    ADD CONSTRAINT annual_report_profiles_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.annual_report_versions
    DROP CONSTRAINT annual_report_versions_fiscal_period_id_fkey;
  ALTER TABLE public.annual_report_versions
    ADD CONSTRAINT annual_report_versions_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.annual_report_validation_runs
    DROP CONSTRAINT annual_report_validation_runs_fiscal_period_id_fkey;
  ALTER TABLE public.annual_report_validation_runs
    ADD CONSTRAINT annual_report_validation_runs_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.bokslut_checklist_items
    DROP CONSTRAINT bokslut_checklist_items_fiscal_period_id_fkey;
  ALTER TABLE public.bokslut_checklist_items
    ADD CONSTRAINT bokslut_checklist_items_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.kontantmetod_cutoff_entries
    DROP CONSTRAINT kontantmetod_cutoff_entries_fiscal_period_id_fkey;
  ALTER TABLE public.kontantmetod_cutoff_entries
    ADD CONSTRAINT kontantmetod_cutoff_entries_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.forenklat_arsbokslut_inputs
    DROP CONSTRAINT forenklat_arsbokslut_inputs_fiscal_period_id_fkey;
  ALTER TABLE public.forenklat_arsbokslut_inputs
    ADD CONSTRAINT forenklat_arsbokslut_inputs_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.finance_lease_postings
    DROP CONSTRAINT finance_lease_postings_fiscal_period_id_fkey;
  ALTER TABLE public.finance_lease_postings
    ADD CONSTRAINT finance_lease_postings_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.inventory_counts
    DROP CONSTRAINT inventory_counts_fiscal_period_id_fkey;
  ALTER TABLE public.inventory_counts
    ADD CONSTRAINT inventory_counts_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  -- Only the year is cleared: the meeting stays its company's.
  ALTER TABLE public.corporate_meetings
    DROP CONSTRAINT corporate_meetings_fiscal_period_id_fkey;
  ALTER TABLE public.corporate_meetings
    ADD CONSTRAINT corporate_meetings_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id)
    ON DELETE SET NULL (fiscal_period_id) NOT VALID;

  ALTER TABLE public.asset_value_adjustments
    DROP CONSTRAINT asset_value_adjustments_fiscal_period_id_fkey;
  ALTER TABLE public.asset_value_adjustments
    ADD CONSTRAINT asset_value_adjustments_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE RESTRICT NOT VALID;

  ALTER TABLE public.deferred_tax_assessments
    DROP CONSTRAINT deferred_tax_assessments_fiscal_period_id_fkey;
  ALTER TABLE public.deferred_tax_assessments
    ADD CONSTRAINT deferred_tax_assessments_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.deferred_tax_items
    DROP CONSTRAINT deferred_tax_items_fiscal_period_id_fkey;
  ALTER TABLE public.deferred_tax_items
    ADD CONSTRAINT deferred_tax_items_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.k3_transitions
    DROP CONSTRAINT k3_transitions_fiscal_period_id_fkey;
  ALTER TABLE public.k3_transitions
    ADD CONSTRAINT k3_transitions_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.contract_revenue_bookings
    DROP CONSTRAINT contract_revenue_bookings_fiscal_period_id_fkey;
  ALTER TABLE public.contract_revenue_bookings
    ADD CONSTRAINT contract_revenue_bookings_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;

  ALTER TABLE public.annual_report_step_approvals
    DROP CONSTRAINT annual_report_step_approvals_fiscal_period_id_fkey;
  ALTER TABLE public.annual_report_step_approvals
    ADD CONSTRAINT annual_report_step_approvals_fiscal_period_id_fkey
    FOREIGN KEY (fiscal_period_id, company_id)
    REFERENCES public.fiscal_periods (id, company_id) ON DELETE CASCADE NOT VALID;
END;
$$;

NOTIFY pgrst, 'reload schema';
