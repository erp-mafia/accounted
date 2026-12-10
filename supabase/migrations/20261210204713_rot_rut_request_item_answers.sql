-- The two answers each ärende of a begäran om utbetalning states, kept on the
-- request item of its invoice.
--
-- From 2027-01-01 a begäran for rot, rut or grön teknik states whether
-- underentreprenörer or bemanningsföretag have or have not been used for the
-- work, and "Uppgifterna ska lämnas på heder och samvete" (lag 2009:194 9 § 6,
-- lag 2020:1066 9 § 7; SFS 2026:1905 and 2026:1906). Begaran.xsd V1.1 carries
-- them as Underentreprenor and Bemanningsforetag in every Arende. The user
-- answers both for every invoice in the begäran, with no default, and the
-- item keeps what the file stated.
--
-- Both are NULL on items made before this migration and on every begäran made
-- before 2027-01-01: the older schemas (V6, V1.0) cannot carry them.

ALTER TABLE public.rot_rut_payout_request_items
  ADD COLUMN IF NOT EXISTS underentreprenor boolean NULL,
  ADD COLUMN IF NOT EXISTS bemanningsforetag boolean NULL;

ALTER TABLE public.rot_rut_payout_request_items
  DROP CONSTRAINT IF EXISTS rot_rut_payout_request_items_answers_together;
ALTER TABLE public.rot_rut_payout_request_items
  ADD CONSTRAINT rot_rut_payout_request_items_answers_together
  CHECK ((underentreprenor IS NULL) = (bemanningsforetag IS NULL));

COMMENT ON COLUMN public.rot_rut_payout_request_items.underentreprenor IS
  'Whether underentreprenörer were used for the work, as the user stated it on heder och samvete in this begäran (lag 2009:194 9 § 6, lag 2020:1066 9 § 7). NULL on a begäran made before 2027-01-01.';
COMMENT ON COLUMN public.rot_rut_payout_request_items.bemanningsforetag IS
  'Whether bemanningsföretag were used for the work, as the user stated it on heder och samvete in this begäran. NULL on a begäran made before 2027-01-01.';
