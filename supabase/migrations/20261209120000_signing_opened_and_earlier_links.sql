-- =============================================================================
-- BankID document signing: who has opened it, and links that keep working
-- =============================================================================
-- Two gaps in the signing flow (lib/signing), next to how other signing
-- services treat a signer:
--
-- 1. The sender could not see whether a signer had even opened the document,
--    so a reminder was a guess. first_opened_at is set once, by the service
--    role, the first time the signer opens their signing page while still
--    pending (lib/signing/ceremony.ts noteSignerOpened). One audit row per
--    signer, which is also the "opened" event in the request's history.
--
-- 2. A reminder mints a new link and only the new link's hash is kept, so the
--    link in the first mail stopped working the moment anyone pressed Påminn:
--    the signer who opened the older mail met "Länken gäller inte längre".
--    The replaced hashes are now kept per signer in signing_signer_private
--    (service role only, no audit trigger, never exported as a table), and a
--    link opens the signer when its hash is the current one or an earlier
--    one (lib/signing/ceremony.ts resolveSignerByToken). A link still opens
--    only its own signer, and a closed request still opens on its end state.
--    At most 20 earlier links per signer; the oldest goes first.
--
-- No existing column changes meaning, and nothing here touches the signing
-- RPC or the guards: record_signing_signature's upsert of the private row
-- names its own columns, so earlier_token_hashes survives a signature, and
-- the private guard freezes the row once the signature is recorded.

-- 1. When the signer first opened the signing page.
ALTER TABLE public.signing_request_signers
  ADD COLUMN first_opened_at timestamptz;

COMMENT ON COLUMN public.signing_request_signers.first_opened_at IS
  'When the signer first opened their signing page (the mailed link, or Att göra for a member), set once while pending by the service role.';

-- Members read it beside the other signer columns (the column grant of
-- 20261025200000_signing_requests.sql lists what a session may read).
GRANT SELECT (first_opened_at) ON TABLE public.signing_request_signers TO authenticated;

-- 2. The hashes of the signer's earlier links.
ALTER TABLE public.signing_signer_private
  ADD COLUMN earlier_token_hashes text[] NOT NULL DEFAULT '{}'::text[];

ALTER TABLE public.signing_signer_private
  ADD CONSTRAINT signing_signer_private_earlier_token_hashes_shape CHECK (
    cardinality(earlier_token_hashes) <= 20
    AND array_to_string(earlier_token_hashes, ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'
  );

COMMENT ON COLUMN public.signing_signer_private.earlier_token_hashes IS
  'SHA-256 of the signer''s earlier links, replaced by a reminder; a link whose hash is here still opens the signer. At most 20, oldest first.';

-- A link is looked up by its hash among the earlier ones too.
CREATE INDEX signing_signer_private_earlier_token_hashes
  ON public.signing_signer_private USING gin (earlier_token_hashes);
