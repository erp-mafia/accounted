-- bankid_enrichment.company_roles: read by the server only.
-- pg-test: src/extensions/general/tic/__tests__/bankid-enrichment.pg.test.ts
--
-- WHY
-- ---
-- The pages that use a person's BankID engagements read them on the service
-- role and pass the browser the fields they show
-- (src/lib/company-lookup/own-engagements.ts). Nothing reads the column in a
-- person's own session any more, so the end-user roles have no use for the
-- privilege.
--
-- WHAT
-- ----
-- Column privileges, as 20260929173432 does. Table-level SELECT is revoked
-- from anon and authenticated, and authenticated gets SELECT back on the
-- other columns: the middleware asks, in the person's session, whether they
-- have a row. The select policy is unchanged (a person sees their own row),
-- and so is the service role.
--
-- A column added to the table later is not readable by authenticated until
-- its migration grants it.

REVOKE SELECT ON TABLE public.bankid_enrichment FROM anon, authenticated;
GRANT SELECT (user_id, enriched_at_utc, created_at, updated_at) ON TABLE public.bankid_enrichment TO authenticated;

NOTIFY pgrst, 'reload schema';
