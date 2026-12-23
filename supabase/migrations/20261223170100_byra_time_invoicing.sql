-- The byrå's time register, invoicing: what a client pays for the hours, and the
-- invoice draft the hours are on.
-- pg-test: tests/pg/byra-time-invoicing.pg.test.ts
--
-- WHY
-- ---
-- The register (20261223170000) says who worked how long for which client.
-- The firm still had to add the hours up, look up what was agreed and type an
-- invoice for each client by hand, with nothing to say which hours were
-- already billed.
--
-- WHAT
-- ----
-- 1. byra_invoicing: the company the firm invoices from (its own books) and the
--    hourly price used when nothing else says one. One row per byrå team.
-- 2. byra_client_agreements: what one client pays. Hourly, a fixed price per
--    interval, or a fixed price up to a number of hours. activity_prices
--    names the activities with a price of their own; under a fixed price
--    those are billed by the hour on top of it. The intervals are counted
--    from starts_on. One agreement per client; none is the same as hourly at
--    the firm's own prices, so an agreement is changed and never deleted.
-- 3. byra_time_entries.invoice_id: the invoice the hours are on. While it is
--    set nothing said about the work changes (55006), locked week or not.
--    Only the service role puts hours on an invoice.
-- 4. byra_billed_periods: the interval a fixed price has been billed for.
-- 5. byra_time_bill(): puts hours and intervals on a draft in one
--    transaction, or refuses (55006) when one of them is already billed or
--    was changed since the caller read it. Two calls at once never bill the
--    same hour twice.
-- 6. The hours and intervals come free again when the invoice no longer asks
--    for them: its draft deleted (the foreign keys), or its status cancelled
--    or credited (a trigger, in the transaction that sets it, as
--    release_webshop_order_on_invoice_cancel, 20260916200000).
-- 7. In a locked week the hours to bill may still be changed by who runs the
--    team: the lock is for the hours worked, and what is billed is decided
--    later, when the invoice is made.
--
-- ACCESS
-- ------
-- Prices are for the firm's owners and admins only: the team's other members
-- read none of the three tables, and a client company's users never do.
--
-- ROLLING DEPLOY
-- --------------
-- Additive: new tables, one nullable column, one function and a trigger that
-- finds nothing until hours are billed. The guard keeps every rule it had.

-- The foreign keys and the trigger take a short lock on invoices, customers
-- and companies: fail the job and retry rather than queue requests behind a
-- long transaction.
SELECT set_config('lock_timeout', '5s', true);

-- =============================================================================
-- 1. public.byra_invoicing
-- =============================================================================

CREATE TABLE public.byra_invoicing (
  team_id              uuid PRIMARY KEY REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id           uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  default_hourly_rate  numeric(10,2),
  updated_by           uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_invoicing_rate CHECK (default_hourly_rate IS NULL OR default_hourly_rate > 0)
);

COMMENT ON TABLE public.byra_invoicing IS
  'The company a byrå team invoices its hours from, and the hourly price (SEK, excluding VAT) used when neither the agreement nor an article says one. Owners and admins only.';

CREATE INDEX idx_byra_invoicing_company ON public.byra_invoicing (company_id);
CREATE INDEX idx_byra_invoicing_updated_by ON public.byra_invoicing (updated_by) WHERE updated_by IS NOT NULL;

-- =============================================================================
-- 2. public.byra_client_agreements
-- =============================================================================

CREATE TABLE public.byra_client_agreements (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id           uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  company_id        uuid REFERENCES public.companies(id) ON DELETE CASCADE,
  client_name       text NOT NULL,
  customer_id       uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  model             text NOT NULL DEFAULT 'hourly',
  hourly_rate       numeric(10,2),
  fixed_price       numeric(12,2),
  billing_interval  text,
  included_hours    numeric(6,2),
  activity_prices   jsonb NOT NULL DEFAULT '[]'::jsonb,
  starts_on         date NOT NULL,
  updated_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_client_agreements_client_name CHECK (client_name = btrim(client_name) AND char_length(client_name) BETWEEN 1 AND 300),
  CONSTRAINT byra_client_agreements_model CHECK (
    (model = 'hourly' AND fixed_price IS NULL AND billing_interval IS NULL AND included_hours IS NULL)
    OR (model = 'fixed' AND fixed_price IS NOT NULL AND billing_interval IS NOT NULL AND included_hours IS NULL)
    OR (model = 'capped' AND fixed_price IS NOT NULL AND billing_interval IS NOT NULL AND included_hours IS NOT NULL)
  ),
  CONSTRAINT byra_client_agreements_interval CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'quarter', 'year')),
  CONSTRAINT byra_client_agreements_amounts CHECK (
    (hourly_rate IS NULL OR hourly_rate > 0)
    AND (fixed_price IS NULL OR fixed_price > 0)
    AND (included_hours IS NULL OR included_hours > 0)
  ),
  CONSTRAINT byra_client_agreements_activity_prices CHECK (jsonb_typeof(activity_prices) = 'array'),
  -- Intervals are whole months counted from this day.
  CONSTRAINT byra_client_agreements_starts_on CHECK (EXTRACT(day FROM starts_on) = 1)
);

COMMENT ON TABLE public.byra_client_agreements IS
  'What a client pays a byrå team for its hours: hourly, a fixed price per interval, or a fixed price up to included_hours. One per client; no row is hourly at the firm''s own prices. Owners and admins only.';
COMMENT ON COLUMN public.byra_client_agreements.company_id IS
  'The client company. NULL for a customer outside Accounted (client_name says who, as on its hours).';
COMMENT ON COLUMN public.byra_client_agreements.customer_id IS
  'The customer card in the firm''s own company the invoice is made out to, when one is chosen. NULL: found by organisation number, or by name.';
COMMENT ON COLUMN public.byra_client_agreements.hourly_rate IS
  'SEK per hour excluding VAT. Hourly: every activity without a price of its own. Capped: the hours above included_hours.';
COMMENT ON COLUMN public.byra_client_agreements.activity_prices IS
  '[{"activity": text, "hourly_rate": number or null}]: activities with a price of their own. Under a fixed price they are billed by the hour on top of it; a null rate follows the firm''s price.';
COMMENT ON COLUMN public.byra_client_agreements.starts_on IS
  'The first day of a month. The intervals of a fixed price are counted from it, and hours before it are billed by the hour.';

CREATE UNIQUE INDEX byra_client_agreements_company
  ON public.byra_client_agreements (team_id, company_id) WHERE company_id IS NOT NULL;
CREATE UNIQUE INDEX byra_client_agreements_outside
  ON public.byra_client_agreements (team_id, lower(client_name)) WHERE company_id IS NULL;
CREATE INDEX idx_byra_client_agreements_company_id
  ON public.byra_client_agreements (company_id) WHERE company_id IS NOT NULL;
CREATE INDEX idx_byra_client_agreements_customer
  ON public.byra_client_agreements (customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX idx_byra_client_agreements_updated_by
  ON public.byra_client_agreements (updated_by) WHERE updated_by IS NOT NULL;

-- =============================================================================
-- 3. The invoice the hours are on, and the intervals billed
-- =============================================================================

ALTER TABLE public.byra_time_entries
  ADD COLUMN invoice_id uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  ADD CONSTRAINT byra_time_entries_billed_is_client CHECK (invoice_id IS NULL OR kind = 'client');

COMMENT ON COLUMN public.byra_time_entries.invoice_id IS
  'The invoice of the firm the hours are on. While it is set the entry takes no change. NULL again when the draft is deleted, or the invoice cancelled or credited.';

CREATE INDEX idx_byra_time_entries_invoice
  ON public.byra_time_entries (invoice_id) WHERE invoice_id IS NOT NULL;
-- What waits to be billed: read for the whole team each time the page opens.
CREATE INDEX idx_byra_time_entries_unbilled
  ON public.byra_time_entries (team_id, worked_on)
  WHERE invoice_id IS NULL AND kind = 'client' AND billable_hours > 0;

CREATE TABLE public.byra_billed_periods (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id       uuid NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  agreement_id  uuid NOT NULL REFERENCES public.byra_client_agreements(id) ON DELETE CASCADE,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  invoice_id    uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT byra_billed_periods_order CHECK (period_end > period_start),
  CONSTRAINT byra_billed_periods_once UNIQUE (agreement_id, period_start)
);

COMMENT ON TABLE public.byra_billed_periods IS
  'An interval of a fixed price that is on an invoice. Written by byra_time_bill() only; gone when the draft is deleted, or the invoice cancelled or credited, so the interval can be billed again.';

CREATE INDEX idx_byra_billed_periods_team ON public.byra_billed_periods (team_id);
CREATE INDEX idx_byra_billed_periods_invoice ON public.byra_billed_periods (invoice_id);

-- =============================================================================
-- 4. Guards
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_invoicing_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.team_id := OLD.team_id;
    NEW.created_at := OLD.created_at;
  END IF;
  IF auth.uid() IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    -- Invoice drafts are written there: only a company the caller keeps the books of.
    IF NOT EXISTS (
      SELECT 1 FROM public.company_members cm
      WHERE cm.company_id = NEW.company_id AND cm.user_id = auth.uid() AND cm.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'byra_invoicing: the caller does not keep the books of this company'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  IF auth.uid() IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.updated_by IS NOT NULL) THEN
    NEW.updated_by := auth.uid();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.byra_invoicing_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_invoicing_guard() TO authenticated, service_role;

CREATE TRIGGER byra_invoicing_guard
  BEFORE INSERT OR UPDATE ON public.byra_invoicing
  FOR EACH ROW EXECUTE FUNCTION public.byra_invoicing_guard();

CREATE OR REPLACE FUNCTION public.byra_client_agreements_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- An agreement is one client's for good: the billed intervals hang on it.
    NEW.team_id := OLD.team_id;
    NEW.company_id := OLD.company_id;
    NEW.client_name := OLD.client_name;
    NEW.created_at := OLD.created_at;
  ELSIF NEW.company_id IS NOT NULL THEN
    SELECT left(COALESCE(NULLIF(btrim(cs.company_name), ''), c.name), 300)
    INTO NEW.client_name
    FROM public.companies c
    LEFT JOIN public.company_settings cs ON cs.company_id = c.id
    WHERE c.id = NEW.company_id AND c.team_id = NEW.team_id AND c.archived_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'byra_client_agreements: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  IF NEW.customer_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.customer_id IS DISTINCT FROM OLD.customer_id) AND NOT EXISTS (
    SELECT 1
    FROM public.customers cu
    JOIN public.byra_invoicing b ON b.company_id = cu.company_id
    WHERE cu.id = NEW.customer_id AND b.team_id = NEW.team_id
  ) THEN
    RAISE EXCEPTION 'byra_client_agreements: the customer is not in the company the firm invoices from'
      USING ERRCODE = '22023';
  END IF;
  IF auth.uid() IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.updated_by IS NOT NULL) THEN
    NEW.updated_by := auth.uid();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.byra_client_agreements_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.byra_client_agreements_guard() TO authenticated, service_role;

CREATE TRIGGER byra_client_agreements_guard
  BEFORE INSERT OR UPDATE ON public.byra_client_agreements
  FOR EACH ROW EXECUTE FUNCTION public.byra_client_agreements_guard();

-- The guard of 20261223170000 with the billing rules (3 and 7 above); every
-- other line as it was.
CREATE OR REPLACE FUNCTION public.byra_time_entries_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- The team itself is being deleted, and its rows with it.
    IF NOT EXISTS (SELECT 1 FROM public.teams t WHERE t.id = OLD.team_id) THEN
      RETURN OLD;
    END IF;
    IF OLD.invoice_id IS NOT NULL THEN
      RAISE EXCEPTION 'byra_time_entries: the hours are on an invoice'
        USING ERRCODE = '55006';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    -- Who first wrote the row, from where and when, stays (an import sends them again); a hard-deleted
    -- account or company sets its column to NULL.
    NEW.source := OLD.source;
    NEW.created_at := OLD.created_at;
    IF NEW.created_by IS NOT NULL OR EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.created_by) THEN
      NEW.created_by := OLD.created_by;
    END IF;
    IF NEW.team_id IS DISTINCT FROM OLD.team_id
       OR (NEW.user_id IS DISTINCT FROM OLD.user_id
           AND (NEW.user_id IS NOT NULL OR EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id))) THEN
      RAISE EXCEPTION 'byra_time_entries: the team and the person of a time entry never change'
        USING ERRCODE = '22023';
    END IF;
    -- Hours go on an invoice through byra_time_bill() (the service role), and come off when the invoice is
    -- deleted, cancelled or credited, whoever does it. A session's own write never moves them.
    IF NEW.invoice_id IS DISTINCT FROM OLD.invoice_id AND v_caller IS NOT NULL AND (
      NEW.invoice_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = OLD.invoice_id AND i.status NOT IN ('cancelled', 'credited'))
    ) THEN
      NEW.invoice_id := OLD.invoice_id;
    END IF;
    IF NEW.company_id IS NOT DISTINCT FROM OLD.company_id AND NEW.company_id IS NOT NULL THEN
      NEW.client_name := OLD.client_name;
    END IF;
    -- Nothing said about the work changed: let through, locked week or not.
    IF ROW(NEW.kind, NEW.client_name, NEW.activity, NEW.worked_on, NEW.hours, NEW.billable_hours, NEW.note, NEW.external_reference)
         IS NOT DISTINCT FROM
         ROW(OLD.kind, OLD.client_name, OLD.activity, OLD.worked_on, OLD.hours, OLD.billable_hours, OLD.note, OLD.external_reference)
       AND (NEW.company_id IS NOT DISTINCT FROM OLD.company_id
            OR (NEW.company_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id))) THEN
      RETURN NEW;
    END IF;
    IF OLD.invoice_id IS NOT NULL THEN
      RAISE EXCEPTION 'byra_time_entries: the hours are on an invoice'
        USING ERRCODE = '55006';
    END IF;
    NEW.updated_at := now();
    -- What is billed is decided when the invoice is made, after the week is locked: by who runs the team
    -- (the service-role doors check it themselves).
    IF NEW.company_id IS NOT DISTINCT FROM OLD.company_id
       AND ROW(NEW.kind, NEW.client_name, NEW.activity, NEW.worked_on, NEW.hours, NEW.note, NEW.external_reference)
         IS NOT DISTINCT FROM
         ROW(OLD.kind, OLD.client_name, OLD.activity, OLD.worked_on, OLD.hours, OLD.note, OLD.external_reference)
       AND (v_caller IS NULL OR EXISTS (SELECT 1 FROM public.byra_time_teams() t WHERE t.team_id = OLD.team_id AND t.manages)) THEN
      RETURN NEW;
    END IF;
  ELSE
    IF v_caller IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.byra_time_teams() t WHERE t.team_id = NEW.team_id) THEN
        RAISE EXCEPTION 'new row violates row-level security policy for table "byra_time_entries"'
          USING ERRCODE = '42501';
      END IF;
      NEW.source := 'app';
      NEW.created_by := v_caller;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM public.team_members tm
      JOIN public.teams t ON t.id = tm.team_id AND t.kind = 'byra'
      WHERE tm.team_id = NEW.team_id AND tm.user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'byra_time_entries: the person is not a member of this byrå team'
        USING ERRCODE = '22023';
    END IF;
    NEW.created_at := now();
    NEW.updated_at := now();
    NEW.invoice_id := NULL;
  END IF;

  -- The client, when it is set or changed: its name follows it.
  IF (TG_OP = 'INSERT' AND NEW.company_id IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND NEW.company_id IS NOT NULL AND NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    IF v_caller IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.byra_task_clients(false) r
      WHERE r.team_id = NEW.team_id AND r.company_id = NEW.company_id
    ) THEN
      RAISE EXCEPTION 'byra_time_entries: the caller does not reach this client'
        USING ERRCODE = '42501';
    END IF;
    SELECT left(COALESCE(NULLIF(btrim(cs.company_name), ''), c.name), 300)
    INTO NEW.client_name
    FROM public.companies c
    LEFT JOIN public.company_settings cs ON cs.company_id = c.id
    WHERE c.id = NEW.company_id
      AND c.team_id = NEW.team_id
      AND c.archived_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'byra_time_entries: the company is not a client of this byrå team'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- The lock. An insert that meets its own external_reference becomes an update, which answers for itself.
  IF TG_OP = 'INSERT' AND NEW.external_reference IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.byra_time_entries e
    WHERE e.team_id = NEW.team_id AND e.external_reference = NEW.external_reference
  ) THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.byra_time_weeks w
    WHERE (TG_OP <> 'INSERT' AND w.team_id = OLD.team_id AND w.user_id = OLD.user_id
           AND w.week_start = date_trunc('week', OLD.worked_on)::date)
       OR (TG_OP <> 'DELETE' AND w.team_id = NEW.team_id AND w.user_id = NEW.user_id
           AND w.week_start = date_trunc('week', NEW.worked_on)::date)
  ) THEN
    RAISE EXCEPTION 'byra_time_entries: the week is locked'
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;


-- =============================================================================
-- 5. On an invoice, and off it again
-- =============================================================================

CREATE OR REPLACE FUNCTION public.byra_time_bill(
  p_team_id     uuid,
  p_invoice_id  uuid,
  p_entries     jsonb,
  p_periods     jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wanted integer;
  v_taken  integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.invoices i
    JOIN public.byra_invoicing b ON b.company_id = i.company_id AND b.team_id = p_team_id
    WHERE i.id = p_invoice_id AND i.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'byra_time_bill: not a draft of the company the firm invoices from'
      USING ERRCODE = '22023';
  END IF;

  -- One row lock at a time in id order, so two calls over the same hours wait for each other and never deadlock.
  PERFORM 1 FROM public.byra_time_entries e
  WHERE e.team_id = p_team_id
    AND e.id IN (SELECT x.id FROM jsonb_to_recordset(p_entries) AS x(id uuid))
  ORDER BY e.id
  FOR UPDATE;

  SELECT count(*) INTO v_wanted FROM jsonb_to_recordset(p_entries) AS x(id uuid);
  UPDATE public.byra_time_entries e
  SET invoice_id = p_invoice_id
  FROM jsonb_to_recordset(p_entries) AS x(id uuid, updated_at timestamptz)
  WHERE e.id = x.id
    AND e.team_id = p_team_id
    AND e.kind = 'client'
    AND e.invoice_id IS NULL
    AND e.updated_at = x.updated_at;
  GET DIAGNOSTICS v_taken = ROW_COUNT;
  IF v_taken <> v_wanted THEN
    RAISE EXCEPTION 'byra_time_bill: some of the hours are already on an invoice or were changed'
      USING ERRCODE = '55006';
  END IF;

  PERFORM 1 FROM public.byra_client_agreements a
  WHERE a.team_id = p_team_id
    AND a.id IN (SELECT p.agreement_id FROM jsonb_to_recordset(p_periods) AS p(agreement_id uuid))
  ORDER BY a.id
  FOR UPDATE;
  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_periods) AS p(agreement_id uuid, period_start date, period_end date)
    WHERE NOT EXISTS (SELECT 1 FROM public.byra_client_agreements a WHERE a.id = p.agreement_id AND a.team_id = p_team_id)
       OR EXISTS (
         SELECT 1 FROM public.byra_billed_periods b
         WHERE b.agreement_id = p.agreement_id AND b.period_start <= p.period_end AND b.period_end >= p.period_start
       )
  ) THEN
    RAISE EXCEPTION 'byra_time_bill: the period is already on an invoice'
      USING ERRCODE = '55006';
  END IF;
  INSERT INTO public.byra_billed_periods (team_id, agreement_id, period_start, period_end, invoice_id)
  SELECT p_team_id, p.agreement_id, p.period_start, p.period_end, p_invoice_id
  FROM jsonb_to_recordset(p_periods) AS p(agreement_id uuid, period_start date, period_end date);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.byra_time_bill(uuid, uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.byra_time_bill(uuid, uuid, jsonb, jsonb) TO service_role;

COMMENT ON FUNCTION public.byra_time_bill(uuid, uuid, jsonb, jsonb) IS
  'Puts hours ([{id, updated_at}]) and fixed-price intervals ([{agreement_id, period_start, period_end}]) of a byrå team on an invoice draft of its own company, all or none: 55006 when one is already billed or was changed since it was read. Service role only (src/lib/byra/time/invoicing/).';

-- SECURITY DEFINER: whoever cancels or credits the invoice in the firm's own
-- company need not run the byrå team.
CREATE OR REPLACE FUNCTION public.release_byra_time_on_invoice_end()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.byra_time_entries SET invoice_id = NULL WHERE invoice_id = NEW.id;
  DELETE FROM public.byra_billed_periods WHERE invoice_id = NEW.id;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.release_byra_time_on_invoice_end() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_byra_time_on_invoice_end() TO authenticated, service_role;

CREATE TRIGGER release_byra_time_on_invoice_end
  AFTER UPDATE OF status ON public.invoices
  FOR EACH ROW
  WHEN (NEW.status IN ('cancelled', 'credited') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.release_byra_time_on_invoice_end();

-- =============================================================================
-- 6. Row level security and grants
-- =============================================================================

ALTER TABLE public.byra_invoicing ENABLE ROW LEVEL SECURITY;
CREATE POLICY byra_invoicing_select ON public.byra_invoicing
  FOR SELECT TO authenticated
  USING (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
CREATE POLICY byra_invoicing_insert ON public.byra_invoicing
  FOR INSERT TO authenticated
  WITH CHECK (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
CREATE POLICY byra_invoicing_update ON public.byra_invoicing
  FOR UPDATE TO authenticated
  USING (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  WITH CHECK (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
GRANT SELECT, INSERT, UPDATE ON TABLE public.byra_invoicing TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_invoicing TO service_role;
-- no-grant: anon on public.byra_invoicing (owners and admins of a byrå team only)

ALTER TABLE public.byra_client_agreements ENABLE ROW LEVEL SECURITY;
CREATE POLICY byra_client_agreements_select ON public.byra_client_agreements
  FOR SELECT TO authenticated
  USING (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
CREATE POLICY byra_client_agreements_insert ON public.byra_client_agreements
  FOR INSERT TO authenticated
  WITH CHECK (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
CREATE POLICY byra_client_agreements_update ON public.byra_client_agreements
  FOR UPDATE TO authenticated
  USING (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages))
  WITH CHECK (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
GRANT SELECT, INSERT, UPDATE ON TABLE public.byra_client_agreements TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_client_agreements TO service_role;
-- no-grant: anon on public.byra_client_agreements (owners and admins of a byrå team only)

ALTER TABLE public.byra_billed_periods ENABLE ROW LEVEL SECURITY;
CREATE POLICY byra_billed_periods_select ON public.byra_billed_periods
  FOR SELECT TO authenticated
  USING (team_id IN (SELECT t.team_id FROM public.byra_time_teams() t WHERE t.manages));
GRANT SELECT ON TABLE public.byra_billed_periods TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.byra_billed_periods TO service_role;
-- no-grant: anon on public.byra_billed_periods (owners and admins of a byrå team only)

NOTIFY pgrst, 'reload schema';
