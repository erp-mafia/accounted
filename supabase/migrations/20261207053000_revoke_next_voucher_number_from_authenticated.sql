-- next_voucher_number is no longer callable by end-user sessions.
--
-- The function advances a company's voucher sequence and hands back the
-- number without writing a verifikat. commit_journal_entry draws the number in
-- the same transaction as the post, and the storno and correction paths post
-- through it too (voucher_number 0 until the commit), so nothing in the app
-- calls next_voucher_number any more. voucher_sequences refuses direct writes
-- (guard_voucher_sequence_writer). With EXECUTE for `authenticated` the
-- function was still the one door through which a member's own session could
-- take numbers that no verifikat ever carries: a gap in the series that needs a
-- written explanation (BFNAR 2013:2, voucher_gap_explanations).
-- reserve_voucher_range lost EXECUTE for the same reason (20261011125200).
--
-- PUBLIC and anon hold no EXECUTE today; they are named so the statement holds
-- whatever an earlier migration granted. service_role keeps EXECUTE. The body
-- is unchanged.
--
-- pg-test: covered-by tests/pg/next-voucher-number-not-session-callable.pg.test.ts

REVOKE EXECUTE ON FUNCTION public.next_voucher_number(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.next_voucher_number(uuid, uuid, text) TO service_role;
