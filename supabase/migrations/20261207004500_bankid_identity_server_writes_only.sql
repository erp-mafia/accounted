-- bankid_identities, bankid_enrichment: only the server writes a person's
-- BankID identity and the register roles their BankID login read.
-- pg-test: tests/pg/bankid-identity-server-writes.pg.test.ts
--
-- WHY
-- ---
-- A bankid_identities row says which personnummer a login belongs to, and
-- bankid_enrichment holds the Bolagsverket roles that BankID login read. Both
-- are proofs the product acts on: a BankID login signs a person in to the
-- account whose row holds their personnummer, a sole trader's firm is the
-- person's own when its org number is that personnummer
-- (src/lib/company-lookup/own-firm.ts), and a person signs for a company by
-- those roles (src/lib/company-lookup/signatory.ts).
--
-- Every legitimate write runs on the service role: the TIC extension's BankID
-- handlers (signup, login, link, unlink) and the auth callback that confirms a
-- pending link. The client roles could still write bankid_identities through
-- the Data API: an insert policy admitted a row for the caller's own user id
-- with any values, a delete policy removed the caller's own row, and the
-- table-level grants every public table gets allowed both.
--
-- WHAT
-- ----
-- The two write policies go, and anon and authenticated lose INSERT, UPDATE,
-- DELETE and TRUNCATE on both tables. SELECT stays, with the select policies
-- unchanged: a person still reads their own rows. bankid_enrichment never had
-- a write policy, so RLS already refused its writes; the revoke states the
-- same rule in the grants. The service role keeps its grants and bypasses
-- RLS, so no server path changes. Unlinking BankID stays the server route's
-- (POST /api/extensions/ext/tic/bankid/unlink), which also clears the login's
-- bankid_linked flag.

DROP POLICY IF EXISTS bankid_identities_insert ON public.bankid_identities;
DROP POLICY IF EXISTS bankid_identities_delete ON public.bankid_identities;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.bankid_identities FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.bankid_enrichment FROM anon, authenticated;
