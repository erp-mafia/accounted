-- vat_registrations: the VAT numbers a company holds in other countries, and
-- which accounts in its kontoplan belong to each.
-- pg-test: tests/pg/vat-registrations.pg.test.ts
--
-- WHY
-- ---
-- company_settings.vat_number is one number, the Swedish one. A company that
-- keeps stock in another country is registered for VAT there too: it charges
-- that country's VAT, deducts that country's VAT, and files a return there.
-- None of it belongs in the Swedish momsdeklaration (ML 2023:200 covers
-- supplies made in Sweden), and until now nothing in the books could say so.
--
-- WHAT
-- ----
-- 1. vat_registrations: country, number, the currency the return is filed in
--    and the local rates in percent. One live registration per country.
-- 2. vat_registration_accounts: what an account is for in a registration
--    (purpose) and at which local rate. An account belongs to one
--    registration at most, so a line on it says which country it is taxed in
--    without any document behind it.
-- 3. chart_of_accounts.default_vat_treatment takes 'foreign_registration' on
--    a class 3 account. Like 'oss' it feeds no ruta: the sale is declared in
--    the other country (lib/vat/account-vat-treatment.ts).
--
-- 4. Guards keep the other country's VAT out of the Swedish declaration
--    whichever door writes: a sales account gets the code when it joins a
--    registration and loses it when it leaves, and an account in one takes no
--    Swedish code, momsruta or OSS country while it stays there.
-- 5. save_vat_registration: the one write, atomic over the three tables.
--
-- VAT accounts need no code of their own. The declaration reads 2610-2649, so
-- a registration takes none of those (class_check below); the rest of 26xx
-- feeds no ruta without a momsruta of its own, which guard 4 refuses.
--
-- ROLLING DEPLOY: new database, old code: nothing reads or writes the tables,
-- and no account can carry the new code before the new code offers it.
--
-- chart_of_accounts is read on almost every request: the new CHECK is added
-- NOT VALID and validated in 20261223161523, and the job fails after three
-- seconds instead of queueing every read behind a long transaction.
SELECT set_config('lock_timeout', '3s', true);

-- =============================================================================
-- 1. The registrations
-- =============================================================================
CREATE TABLE public.vat_registrations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  -- ISO 3166-1 alpha-2. Sweden stays in company_settings.vat_number.
  country     text NOT NULL
              CONSTRAINT vat_registrations_country_check
              CHECK (country ~ '^[A-Z]{2}$' AND country <> 'SE'),
  -- As printed on invoices. An EU number is stored without spaces, with its
  -- prefix (lib/vat/vat-registration-rules.ts); other countries write theirs
  -- with separators (CHE-123.456.789 MWST).
  vat_number  text NOT NULL
              CONSTRAINT vat_registrations_vat_number_check
              CHECK (vat_number ~ '^[A-Z0-9][A-Z0-9 .+*-]{2,28}[A-Z0-9+*]$'),
  -- The currency the country's return is filed in.
  currency    text NOT NULL
              CONSTRAINT vat_registrations_currency_check
              CHECK (currency ~ '^[A-Z]{3}$'),
  -- The country's VAT rates in percent (21.00, 9.00). 0 is never listed: a
  -- supply without VAT is a purpose, not a rate.
  rates       numeric(5,2)[] NOT NULL
              CONSTRAINT vat_registrations_rates_check
              CHECK (
                cardinality(rates) BETWEEN 1 AND 10
                AND array_position(rates, NULL) IS NULL
                AND 0 < ALL (rates)
                AND 100 > ALL (rates)
              ),
  valid_from  date,
  valid_to    date,
  -- No longer offered on new documents. The row stays: booked documents name it.
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vat_registrations_period_check
    CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to),
  -- Target of the composite keys: a row never points at another company's.
  CONSTRAINT vat_registrations_id_company_key UNIQUE (id, company_id)
);

COMMENT ON TABLE public.vat_registrations IS
  'VAT registrations a company holds outside Sweden: country, VAT number, the return''s currency and the local rates in percent. The Swedish number is company_settings.vat_number. Archived, never deleted, once a document names it.';

CREATE UNIQUE INDEX vat_registrations_one_live_per_country
  ON public.vat_registrations (company_id, country)
  WHERE archived_at IS NULL;

ALTER TABLE public.vat_registrations ENABLE ROW LEVEL SECURITY;

CREATE POLICY vat_registrations_select ON public.vat_registrations
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

-- The invoicing role reads what an invoice prints and books on
-- (20261027130000), and writes neither table.
CREATE POLICY vat_registrations_select_invoicer ON public.vat_registrations
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.invoicer_company_ids()));

CREATE POLICY vat_registrations_insert ON public.vat_registrations
  FOR INSERT TO authenticated
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

CREATE POLICY vat_registrations_update ON public.vat_registrations
  FOR UPDATE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write())
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

-- Archived, never deleted: no session has DELETE, whatever the schema's
-- default privileges give a new table.
REVOKE ALL ON TABLE public.vat_registrations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.vat_registrations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vat_registrations TO service_role;
-- no-grant: anon on public.vat_registrations (company data: signed-in members and the service role only)

CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.vat_registrations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

-- Archived migration-reset source companies are static (20260818084050).
CREATE TRIGGER vat_registrations_block_migration_reset_source_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.vat_registrations
  FOR EACH ROW EXECUTE FUNCTION public.block_migration_reset_source_mutation();

CREATE TRIGGER set_updated_at_vat_registrations
  BEFORE UPDATE ON public.vat_registrations
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_vat_registrations
  AFTER INSERT OR UPDATE OR DELETE ON public.vat_registrations
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 2. What each account is for
-- =============================================================================
CREATE TABLE public.vat_registration_accounts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Its own key to companies, beside the one through the registration: a
  -- deleted company takes these rows before the kontoplan is asked for them.
  company_id          uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  vat_registration_id uuid NOT NULL,
  account_number      text NOT NULL,
  -- sales_local            sale with the country's VAT (class 3, takes a rate)
  -- sales_reverse_charge   sale in the country where the buyer owes the VAT
  -- sales_eu               goods sent from the country to a buyer in another EU country
  -- sales_export           goods sent from the country out of the EU
  -- output_vat             VAT charged on sales_local
  -- output_vat_self        VAT the company owes as the buyer
  -- input_vat              VAT suppliers charged, deductible in the country
  -- input_vat_self         the deduction of output_vat_self
  -- settlement             what is owed to or by the country's tax authority
  purpose             text NOT NULL
                      CONSTRAINT vat_registration_accounts_purpose_check
                      CHECK (purpose IN (
                        'sales_local', 'sales_reverse_charge', 'sales_eu', 'sales_export',
                        'output_vat', 'output_vat_self', 'input_vat', 'input_vat_self',
                        'settlement'
                      )),
  -- Percent. Required for sales_local, optional on an output VAT account (NULL:
  -- the account holds every rate), never on the others.
  rate                numeric(5,2),
  -- The account new documents take for this purpose and rate.
  is_default          boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT vat_registration_accounts_registration_fkey
    FOREIGN KEY (vat_registration_id, company_id)
    REFERENCES public.vat_registrations (id, company_id) ON DELETE CASCADE,
  -- NO ACTION: an account leaves the registration before it leaves the
  -- kontoplan, never by being deleted (deleteAccount says so first).
  CONSTRAINT vat_registration_accounts_account_fkey
    FOREIGN KEY (company_id, account_number)
    REFERENCES public.chart_of_accounts (company_id, account_number),
  -- One account, one registration, one purpose.
  CONSTRAINT vat_registration_accounts_account_key UNIQUE (company_id, account_number),
  CONSTRAINT vat_registration_accounts_rate_check
    CHECK (
      CASE
        WHEN purpose = 'sales_local' THEN rate IS NOT NULL AND rate > 0 AND rate < 100
        WHEN purpose IN ('output_vat', 'output_vat_self') THEN rate IS NULL OR (rate > 0 AND rate < 100)
        ELSE rate IS NULL
      END
    ),
  -- 2610-2649 are the Swedish declaration's accounts and 2650 nets it. A move
  -- from 2641 to 1650 or 1630 (skattekontot) is read as a momsredovisning
  -- (vat_declaration_special_entries), and 2670 is the OSS return's VAT account.
  CONSTRAINT vat_registration_accounts_class_check
    CHECK (
      CASE
        WHEN purpose LIKE 'sales\_%' THEN account_number ~ '^3[0-9]{3,}$'
        WHEN purpose = 'settlement' THEN account_number ~ '^(16|26[5-9])[0-9]+$'
        ELSE account_number ~ '^26[5-9][0-9]+$'
      END
      AND account_number NOT IN ('1630', '1650', '2650', '2670')
    )
);

COMMENT ON TABLE public.vat_registration_accounts IS
  'What an account in the kontoplan is for in a foreign VAT registration (purpose) and at which local rate in percent. One account belongs to one registration at most, so a posted line on it names its country.';

CREATE INDEX vat_registration_accounts_registration_idx
  ON public.vat_registration_accounts (vat_registration_id, company_id);

CREATE UNIQUE INDEX vat_registration_accounts_one_default
  ON public.vat_registration_accounts (vat_registration_id, purpose, rate) NULLS NOT DISTINCT
  WHERE is_default;

ALTER TABLE public.vat_registration_accounts ENABLE ROW LEVEL SECURITY;

CREATE POLICY vat_registration_accounts_select ON public.vat_registration_accounts
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.user_company_ids()));

CREATE POLICY vat_registration_accounts_select_invoicer ON public.vat_registration_accounts
  FOR SELECT TO authenticated
  USING (company_id IN (SELECT public.invoicer_company_ids()));

CREATE POLICY vat_registration_accounts_insert ON public.vat_registration_accounts
  FOR INSERT TO authenticated
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

CREATE POLICY vat_registration_accounts_update ON public.vat_registration_accounts
  FOR UPDATE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write())
  WITH CHECK (company_id = public.current_active_company_id() AND public.current_user_can_write());

CREATE POLICY vat_registration_accounts_delete ON public.vat_registration_accounts
  FOR DELETE TO authenticated
  USING (company_id = public.current_active_company_id() AND public.current_user_can_write());

REVOKE ALL ON TABLE public.vat_registration_accounts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vat_registration_accounts TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vat_registration_accounts TO service_role;
-- no-grant: anon on public.vat_registration_accounts (company data: signed-in members and the service role only)

CREATE TRIGGER aa_enforce_company_writer_role
  BEFORE INSERT OR UPDATE OR DELETE ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_company_writer_role();

CREATE TRIGGER vat_registration_accounts_block_migration_reset_source_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.block_migration_reset_source_mutation();

CREATE TRIGGER set_updated_at_vat_registration_accounts
  BEFORE UPDATE ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER audit_vat_registration_accounts
  AFTER INSERT OR UPDATE OR DELETE ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.write_audit_log();

-- =============================================================================
-- 3. The VAT code of a sales account taxed in another country
-- =============================================================================
ALTER TABLE public.chart_of_accounts
  DROP CONSTRAINT IF EXISTS chart_of_accounts_default_vat_treatment_check;

ALTER TABLE public.chart_of_accounts
  ADD CONSTRAINT chart_of_accounts_default_vat_treatment_check
  CHECK (
    default_vat_treatment IS NULL
    OR (
      account_class = 3
      AND default_vat_treatment IN (
        'standard_25', 'reduced_12', 'reduced_6', 'exempt',
        'reverse_charge_domestic', 'reverse_charge_eu_goods',
        'reverse_charge_eu_services', 'export_goods', 'export_services',
        'vmb', 'rental_voluntary', 'oss', 'triangulation_eu_goods',
        'own_use', 'foreign_registration'
      )
    )
    OR (
      account_class BETWEEN 4 AND 6
      AND default_vat_treatment IN (
        'reverse_charge_domestic', 'reverse_charge_eu_goods',
        'reverse_charge_eu_services', 'reverse_charge_non_eu_services',
        'triangulation_eu_goods', 'import_goods'
      )
    )
  ) NOT VALID;

COMMENT ON COLUMN public.chart_of_accounts.default_vat_treatment IS
  'Per-account momsdeklaration treatment. Explicit values override the built-in BAS account mapping; ''oss'' keeps revenue out of the Swedish declaration (declared in OSS), ''foreign_registration'' does the same for a sale taxed in a country the company is registered in (vat_registration_accounts), ''triangulation_eu_goods'' files ruta 38 on revenue and ruta 37 on purchases, ''own_use'' files ruta 06 and ''import_goods'' ruta 50.';

-- =============================================================================
-- 4. An account in a registration stays out of the Swedish declaration
-- =============================================================================
-- Joining: an account that already has a Swedish VAT code, a momsruta or an
-- OSS country is refused, since changing it would move sales already declared.
-- A sales account without one gets the code. The row is locked first, so an
-- edit of its code at the same moment waits and meets the guard below.
CREATE FUNCTION public.vat_registration_account_joins()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_account public.chart_of_accounts%ROWTYPE;
BEGIN
  SELECT * INTO v_account
    FROM public.chart_of_accounts c
   WHERE c.company_id = NEW.company_id
     AND c.account_number = NEW.account_number
     FOR UPDATE;
  IF NOT FOUND THEN
    -- vat_registration_accounts_account_fkey answers.
    RETURN NEW;
  END IF;

  IF v_account.vat_box IS NOT NULL
     OR v_account.oss_country IS NOT NULL
     OR coalesce(v_account.default_vat_treatment, 'foreign_registration') <> 'foreign_registration' THEN
    RAISE EXCEPTION 'account % already has a VAT code for the Swedish declaration or OSS', NEW.account_number
      USING ERRCODE = 'check_violation', HINT = 'account_has_vat_code';
  END IF;

  IF v_account.account_class = 3 AND v_account.default_vat_treatment IS NULL THEN
    UPDATE public.chart_of_accounts c
       SET default_vat_treatment = 'foreign_registration',
           default_vat_rate = NULL
     WHERE c.id = v_account.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER vat_registration_account_joins
  BEFORE INSERT OR UPDATE OF company_id, account_number ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.vat_registration_account_joins();

-- Leaving: the code goes with the registration. Kept, it would hold the sales
-- out of the Swedish declaration with no country left to report them in;
-- without it the declaration names the account as one no ruta reads. A row
-- pointed at another account leaves the first one just the same.
CREATE FUNCTION public.vat_registration_account_leaves()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.company_id = OLD.company_id AND NEW.account_number = OLD.account_number THEN
    RETURN NULL;
  END IF;
  UPDATE public.chart_of_accounts c
     SET default_vat_treatment = NULL
   WHERE c.company_id = OLD.company_id
     AND c.account_number = OLD.account_number
     AND c.default_vat_treatment = 'foreign_registration';
  RETURN NULL;
END;
$$;

CREATE TRIGGER vat_registration_account_leaves
  AFTER DELETE OR UPDATE OF company_id, account_number ON public.vat_registration_accounts
  FOR EACH ROW EXECUTE FUNCTION public.vat_registration_account_leaves();

-- Staying: no Swedish code, momsruta or OSS country while the account is in a
-- registration. Asked only when one of them changes, so an ordinary edit of
-- the kontoplan reads nothing more than before.
CREATE FUNCTION public.vat_registration_account_keeps_its_code()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.vat_box IS NULL
     AND NEW.oss_country IS NULL
     AND (NEW.account_class <> 3 OR NEW.default_vat_treatment IS NOT DISTINCT FROM 'foreign_registration') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM public.vat_registration_accounts a
     WHERE a.company_id = NEW.company_id
       AND a.account_number = NEW.account_number
  ) THEN
    RAISE EXCEPTION 'account % belongs to a VAT registration in another country and takes no Swedish VAT code', NEW.account_number
      USING ERRCODE = 'check_violation', HINT = 'account_in_vat_registration';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER vat_registration_account_keeps_its_code
  BEFORE UPDATE OF default_vat_treatment, vat_box, oss_country ON public.chart_of_accounts
  FOR EACH ROW
  WHEN (
    NEW.default_vat_treatment IS DISTINCT FROM OLD.default_vat_treatment
    OR NEW.vat_box IS DISTINCT FROM OLD.vat_box
    OR NEW.oss_country IS DISTINCT FROM OLD.oss_country
  )
  EXECUTE FUNCTION public.vat_registration_account_keeps_its_code();

-- =============================================================================
-- 5. One save
-- =============================================================================
-- The registration, the accounts it adds to the kontoplan and what each account
-- is for are written together or not at all. SECURITY INVOKER: a session writes
-- under its own row security, and the API and MCP doors call it with the
-- service role after their own company check. The refusals a person reads come
-- first, from lib/vat/vat-registrations.ts; the constraints and guards above
-- hold whoever calls.
CREATE FUNCTION public.save_vat_registration(
  p_company_id      uuid,
  -- Owner of the new kontoplan rows when the caller is the service role.
  p_user_id         uuid,
  -- NULL: a new registration.
  p_registration_id uuid,
  -- The columns to set, archived as true or false. An absent one keeps its value.
  p_registration    jsonb,
  -- Accounts to add: account_number, account_name, account_type, normal_balance, sru_code.
  p_new_accounts    jsonb DEFAULT '[]'::jsonb,
  -- Accounts to place: account_number, purpose, rate, is_default. purpose null
  -- takes the account out; an account not listed stays as it is.
  p_accounts        jsonb DEFAULT '[]'::jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_id     uuid;
  v_placed integer;
BEGIN
  IF p_registration_id IS NULL THEN
    INSERT INTO public.vat_registrations
      (company_id, country, vat_number, currency, rates, valid_from, valid_to)
    VALUES (
      p_company_id,
      p_registration->>'country',
      p_registration->>'vat_number',
      p_registration->>'currency',
      ARRAY(SELECT r::numeric FROM jsonb_array_elements_text(p_registration->'rates') AS r),
      (p_registration->>'valid_from')::date,
      (p_registration->>'valid_to')::date
    )
    RETURNING id INTO v_id;
  ELSE
    -- The lock makes two saves of one registration run one after the other.
    SELECT v.id INTO v_id
      FROM public.vat_registrations v
     WHERE v.id = p_registration_id AND v.company_id = p_company_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'VAT registration % not found', p_registration_id
        USING ERRCODE = 'no_data_found', HINT = 'vat_registration_not_found';
    END IF;

    IF p_registration <> '{}'::jsonb THEN
      UPDATE public.vat_registrations v
         SET vat_number = CASE WHEN p_registration ? 'vat_number' THEN p_registration->>'vat_number' ELSE v.vat_number END,
             currency = CASE WHEN p_registration ? 'currency' THEN p_registration->>'currency' ELSE v.currency END,
             rates = CASE
               WHEN p_registration ? 'rates'
                 THEN ARRAY(SELECT r::numeric FROM jsonb_array_elements_text(p_registration->'rates') AS r)
               ELSE v.rates
             END,
             valid_from = CASE WHEN p_registration ? 'valid_from' THEN (p_registration->>'valid_from')::date ELSE v.valid_from END,
             valid_to = CASE WHEN p_registration ? 'valid_to' THEN (p_registration->>'valid_to')::date ELSE v.valid_to END,
             archived_at = CASE
               WHEN NOT p_registration ? 'archived' THEN v.archived_at
               WHEN (p_registration->>'archived')::boolean THEN coalesce(v.archived_at, now())
             END
       WHERE v.id = v_id;
    END IF;
  END IF;

  INSERT INTO public.chart_of_accounts
    (company_id, user_id, account_number, account_name, account_class, account_group,
     account_type, normal_balance, plan_type, is_active, is_system_account, sru_code, sort_order)
  SELECT p_company_id, coalesce(auth.uid(), p_user_id), a.account_number, a.account_name,
         left(a.account_number, 1)::integer, left(a.account_number, 2),
         a.account_type, a.normal_balance, 'k1', true, false, a.sru_code, a.account_number::integer
    FROM jsonb_to_recordset(p_new_accounts)
      AS a(account_number text, account_name text, account_type text, normal_balance text, sru_code text);

  DELETE FROM public.vat_registration_accounts a
   USING jsonb_to_recordset(p_accounts) AS i(account_number text, purpose text)
   WHERE i.purpose IS NULL
     AND a.vat_registration_id = v_id
     AND a.account_number = i.account_number;

  -- A default is given up before it is taken: one per purpose and rate.
  UPDATE public.vat_registration_accounts a
     SET is_default = false
    FROM jsonb_to_recordset(p_accounts) AS i(account_number text, purpose text, rate numeric, is_default boolean)
   WHERE a.vat_registration_id = v_id
     AND a.is_default
     AND i.purpose IS NOT NULL
     AND (
       a.account_number = i.account_number
       OR (i.is_default AND a.purpose = i.purpose AND a.rate IS NOT DISTINCT FROM i.rate)
     );

  INSERT INTO public.vat_registration_accounts AS a
    (company_id, vat_registration_id, account_number, purpose, rate, is_default)
  SELECT p_company_id, v_id, i.account_number, i.purpose, i.rate, i.is_default
    FROM jsonb_to_recordset(p_accounts) AS i(account_number text, purpose text, rate numeric, is_default boolean)
   WHERE i.purpose IS NOT NULL
  ON CONFLICT (company_id, account_number) DO UPDATE
     SET purpose = EXCLUDED.purpose, rate = EXCLUDED.rate, is_default = EXCLUDED.is_default
   WHERE a.vat_registration_id = EXCLUDED.vat_registration_id;
  GET DIAGNOSTICS v_placed = ROW_COUNT;

  -- The conflict above skips an account another registration holds.
  IF v_placed <> (
    SELECT count(*)
      FROM jsonb_to_recordset(p_accounts) AS i(account_number text, purpose text)
     WHERE i.purpose IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'an account belongs to another VAT registration'
      USING ERRCODE = 'check_violation', HINT = 'account_in_vat_registration';
  END IF;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_vat_registration(uuid, uuid, uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_vat_registration(uuid, uuid, uuid, jsonb, jsonb, jsonb) TO authenticated, service_role;

COMMENT ON FUNCTION public.save_vat_registration(uuid, uuid, uuid, jsonb, jsonb, jsonb) IS
  'Saves a VAT registration in another country with the accounts it adds to the kontoplan and what each account is for, all or nothing. The one write behind the dashboard, the API and MCP (lib/vat/vat-registrations.ts).';

NOTIFY pgrst, 'reload schema';
