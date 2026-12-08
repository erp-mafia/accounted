-- The BankID link for a staged proposal only a person may approve: today a
-- supplier's new bank details (pending_operations of type
-- confirm_supplier_payee, web-only in lib/pending-operations/risk-tiers.ts).
-- An agent stages the proposal and its staging answer carries the link
-- (/godkann/<token>), so a partner's own app can show it to its customer. The
-- person opens it without an Accounted login, sees the company, the supplier,
-- the invoice and both accounts in full, and approves or rejects it with
-- BankID. The decision counts only when that BankID belongs to someone who may
-- approve the proposal in Accounted today, matched on the personnummer hash of
-- their own BankID login (lib/pending-operations/bankid-link): the link alone
-- grants nothing.
--
-- The token is not stored. It is an HMAC of the proposal and the link's
-- expiry under a key derived from the server's secret, so handing a link out
-- writes nothing (the staging answer, the agent's list of pending proposals)
-- and a read of this table yields no usable link. A row is made the first
-- time a token is opened, one per token (the proposal and the expiry are
-- unique together). A link works until 72 hours after the end of the UTC day
-- it is handed out (at least 72 hours, the same link all day) and decides
-- once: the decision, who made it and the BankID evidence (the
-- signature, its OCSP response, the masked personnummer and its hash) are kept
-- here, and the proposal itself is approved or rejected through the same
-- commit and reject paths as in Accounted, as that person.
--
-- Service role only: the evidence identifies a person, and every reader (the
-- token routes, the staging answer, the agent's list) is the server.
--
-- pg-test: covered-by tests/pg/pending-operation-bankid-links.pg.test.ts

CREATE TABLE public.pending_operation_bankid_links (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id                uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  pending_operation_id      uuid NOT NULL REFERENCES public.pending_operations(id) ON DELETE CASCADE,
  expires_at                timestamptz NOT NULL DEFAULT (now() + interval '72 hours'),
  created_at                timestamptz NOT NULL DEFAULT now(),
  -- The BankID signing in progress and what it would decide.
  bankid_session_id         text,
  bankid_session_started_at timestamptz,
  bankid_decision           text CHECK (bankid_decision IN ('approve', 'reject')),
  poll_lease_until          timestamptz,
  last_error_code           text CHECK (last_error_code IS NULL OR char_length(last_error_code) <= 64),
  -- The decision: what, when, by whom (their own account) and the evidence.
  decided_at                timestamptz,
  decision                  text CHECK (decision IN ('approve', 'reject')),
  decided_by                uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  evidence                  jsonb,
  -- How the decision ended on the proposal: committed, rejected, or refused
  -- by the commit (the proposal then waits for a person in Accounted).
  outcome                   text CHECK (outcome IN ('committed', 'rejected', 'refused')),
  outcome_code              text CHECK (outcome_code IS NULL OR char_length(outcome_code) <= 64),
  CHECK (expires_at > created_at),
  CHECK ((decided_at IS NULL) = (decision IS NULL)),
  CHECK (decided_at IS NULL OR (evidence IS NOT NULL AND jsonb_typeof(evidence) = 'object')),
  CHECK (outcome IS NULL OR decided_at IS NOT NULL),
  CHECK (outcome_code IS NULL OR outcome IS NOT NULL),
  -- One row per token: the token names its proposal and its expiry.
  CONSTRAINT pending_operation_bankid_links_one_per_token UNIQUE (pending_operation_id, expires_at)
);

COMMENT ON TABLE public.pending_operation_bankid_links IS
  'BankID links for proposals only a person may approve (/godkann/<token>): a row per token, made when it is first opened; valid at least 72 hours, one decision, made with the BankID of someone who may approve the proposal in Accounted. The token is an HMAC of the proposal and the expiry, never stored. Service role only.';
COMMENT ON COLUMN public.pending_operation_bankid_links.evidence IS
  'The BankID signature behind the decision: given name, surname, personnummer hash and masked form, completed_at, the visible text, the signature XML and the OCSP response. The personnummer is kept in no field of its own; the signature XML and OCSP response carry it in full (BankID''s certificate), as in signing_signer_private, so the table stays service role only and out of the archive export.';
COMMENT ON COLUMN public.pending_operation_bankid_links.outcome IS
  'committed or rejected: the proposal was decided through this link. refused: the commit refused it (outcome_code says why) and the proposal waits for a person in Accounted.';

-- A decision is kept as made: once decided_at is set, the decision, its
-- evidence and when it was made never change, and the outcome is written once.
-- decided_by may still become NULL (the person's account deleted, ON DELETE
-- SET NULL).
CREATE FUNCTION public.pending_operation_bankid_links_keep_decision()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO ''
AS $$
BEGIN
  IF OLD.decided_at IS NOT NULL AND (
       NEW.decided_at IS DISTINCT FROM OLD.decided_at
    OR NEW.decision IS DISTINCT FROM OLD.decision
    OR NEW.evidence IS DISTINCT FROM OLD.evidence
    OR (NEW.decided_by IS NOT NULL AND NEW.decided_by IS DISTINCT FROM OLD.decided_by)
    OR (OLD.outcome IS NOT NULL AND (NEW.outcome IS DISTINCT FROM OLD.outcome OR NEW.outcome_code IS DISTINCT FROM OLD.outcome_code))
  ) THEN
    RAISE EXCEPTION 'A decision made through a BankID link is kept as it was made'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.pending_operation_bankid_links_keep_decision() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER pending_operation_bankid_links_keep_decision
  BEFORE UPDATE ON public.pending_operation_bankid_links
  FOR EACH ROW EXECUTE FUNCTION public.pending_operation_bankid_links_keep_decision();

ALTER TABLE public.pending_operation_bankid_links ENABLE ROW LEVEL SECURITY;

-- No policies: no browser session reads or writes a link. The service role
-- bypasses RLS; a company's own cascade and a person's deletion reach it
-- through the foreign keys.
GRANT SELECT, INSERT, UPDATE ON TABLE public.pending_operation_bankid_links TO service_role;
REVOKE ALL ON TABLE public.pending_operation_bankid_links FROM anon, authenticated;

NOTIFY pgrst, 'reload schema';
