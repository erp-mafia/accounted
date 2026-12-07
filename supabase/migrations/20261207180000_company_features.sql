-- company_features: per-company feature switches that operators flip without
-- a deploy.
--
-- A feature that rolls out per company is on for a company when its
-- environment allow-list names the company (or is `*`) OR this table holds an
-- enabled row for the company under the feature's key
-- (src/lib/company-features/rollout.ts: companyFeatureOn). The environment
-- lists stay the default: an empty table changes nothing, and a row never
-- switches off a company the environment names.
--
-- Written only on the ops path: set_company_feature(), executable by the
-- service role and the database owner, never by a user session or the anon
-- key. The server reads the table with the service role into memory and
-- refreshes it every minute (src/lib/company-features/load.ts); members never
-- read it, so authenticated gets no grant and no policy.
--
-- The CHECK holds the keys src/lib/company-features/registry.ts names, so a
-- key typed wrong is refused at write time;
-- tests/pg/company-features.pg.test.ts keeps the two lists equal.
--
-- No audit trigger: write_audit_log keys its rows on an id column and writes
-- the company's behandlingshistorik, and a switch is configuration of the
-- installation, not a record of the company. The row says who set it, why
-- and when.
--
-- The foreign key takes a brief lock on companies, which RLS reads on most
-- requests: wait at most 5 s for it rather than queue those reads.

SELECT set_config('lock_timeout', '5s', true);

CREATE TABLE public.company_features (
  company_id  uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  feature_key text NOT NULL,
  enabled     boolean NOT NULL,
  set_by      text NOT NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, feature_key),
  CONSTRAINT company_features_set_by_present CHECK (length(btrim(set_by)) > 0),
  CONSTRAINT company_features_feature_key_check CHECK (feature_key IN (
    'bolaget',
    'bolaget_registers',
    'company_questions',
    'question_reply_reader',
    'arkiv',
    'arkiv_brain',
    'agents_page',
    'agent_picture',
    'assistant_chat',
    'support_assistant',
    'inkorg_v2',
    'booking_screen',
    'booking_precedent',
    'salary_extra_runs',
    'autogiro',
    'digital_mailbox',
    'google_mail_connect',
    'receipt_hunt',
    'signing',
    'signing_arsredovisning',
    'open_payments',
    'open_payments_cross_border',
    'open_payments_reading',
    'open_payments_uncovered_banks',
    'collections_pilot'
  ))
);

COMMENT ON TABLE public.company_features IS
  'Per-company feature switches set by operators (set_company_feature). A feature is on when its environment allow-list names the company OR an enabled row here does.';
COMMENT ON COLUMN public.company_features.set_by IS
  'Who flipped the switch, as the operator wrote it.';

ALTER TABLE public.company_features ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_features TO service_role;
-- no-grant: authenticated, anon on public.company_features (ops-managed: the server reads it with the service role, set_company_feature writes it)

CREATE TRIGGER set_updated_at_company_features
  BEFORE UPDATE ON public.company_features
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- The ops path. SECURITY INVOKER: the caller's own rights on the table apply,
-- and only the service role and the owner have any. The guard refuses a user
-- session and the anon key in words of its own, should EXECUTE ever be
-- granted wider than below.
CREATE OR REPLACE FUNCTION public.set_company_feature(
  p_company_id  uuid,
  p_feature_key text,
  p_enabled     boolean,
  p_set_by      text,
  p_note        text DEFAULT NULL
)
RETURNS public.company_features
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_row public.company_features;
BEGIN
  IF auth.uid() IS NOT NULL OR current_user IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'company features are ops-managed; a user session cannot set them'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.company_features AS f (company_id, feature_key, enabled, set_by, note)
  VALUES (p_company_id, p_feature_key, p_enabled, btrim(p_set_by), NULLIF(btrim(p_note), ''))
  ON CONFLICT (company_id, feature_key) DO UPDATE
    SET enabled = EXCLUDED.enabled,
        set_by = EXCLUDED.set_by,
        note = EXCLUDED.note
  RETURNING f.* INTO v_row;

  RETURN v_row;
END;
$$;

COMMENT ON FUNCTION public.set_company_feature(uuid, text, boolean, text, text) IS
  'Ops only: switch a feature on (p_enabled true) or off (false) for one company. The row keeps who and why. Running servers pick it up within a minute.';

REVOKE ALL ON FUNCTION public.set_company_feature(uuid, text, boolean, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_company_feature(uuid, text, boolean, text, text) TO service_role;

NOTIFY pgrst, 'reload schema';
