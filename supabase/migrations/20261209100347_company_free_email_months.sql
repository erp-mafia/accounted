-- The free plan's monthly emails (src/lib/usage/free-email.ts): every plan
-- emails its customers and employees, and a company without the email_send
-- capability sends a number of emails a month. One row per company and
-- month counts what it sent.
--
-- Each email claims its place here just before the provider is called, with
-- one conditional UPDATE: the row lock serialises sends at the same moment,
-- and the WHERE is re-read after the lock, so they can never pass the limit
-- together. A send the provider refused gives its place back. The table is
-- written only through these two functions, by the service role: company
-- members read their company's rows and write nothing, so no member can
-- lower the count.
--
-- pg-test: covered-by tests/pg/company-free-email-months.pg.test.ts

CREATE TABLE public.company_free_email_months (
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- YYYY-MM, Stockholm time.
  period     text NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  sent       integer NOT NULL DEFAULT 0 CHECK (sent >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, period)
);

ALTER TABLE public.company_free_email_months ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_free_email_months TO service_role;
GRANT SELECT ON TABLE public.company_free_email_months TO authenticated;
-- no-grant: anon on public.company_free_email_months (company usage, never public)

CREATE POLICY "view own-company company_free_email_months"
  ON public.company_free_email_months
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

-- Claim p_count emails of the month for a company: the month's new count, or
-- NULL when they would pass p_included (nothing is claimed then).
CREATE OR REPLACE FUNCTION public.claim_free_emails(
  p_company_id uuid,
  p_period text,
  p_count integer,
  p_included integer
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_sent integer;
BEGIN
  IF p_count IS NULL OR p_count < 1 THEN
    RAISE EXCEPTION 'claim_free_emails: p_count must be at least 1' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.company_free_email_months (company_id, period)
  VALUES (p_company_id, p_period)
  ON CONFLICT (company_id, period) DO NOTHING;

  UPDATE public.company_free_email_months
     SET sent = sent + p_count,
         updated_at = now()
   WHERE company_id = p_company_id
     AND period = p_period
     AND sent + p_count <= p_included
  RETURNING sent INTO v_sent;

  RETURN v_sent;
END;
$$;

-- Give back p_count claimed emails whose send the provider refused.
CREATE OR REPLACE FUNCTION public.release_free_emails(
  p_company_id uuid,
  p_period text,
  p_count integer
)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  UPDATE public.company_free_email_months
     SET sent = greatest(sent - p_count, 0),
         updated_at = now()
   WHERE company_id = p_company_id
     AND period = p_period
     AND p_count > 0;
$$;

REVOKE ALL ON FUNCTION public.claim_free_emails(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_free_emails(uuid, text, integer, integer) TO service_role;
REVOKE ALL ON FUNCTION public.release_free_emails(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_free_emails(uuid, text, integer) TO service_role;

COMMENT ON TABLE public.company_free_email_months IS
  'Emails a company without email_send sent per month; written only by claim_free_emails/release_free_emails (src/lib/usage/free-email.ts).';

NOTIFY pgrst, 'reload schema';
