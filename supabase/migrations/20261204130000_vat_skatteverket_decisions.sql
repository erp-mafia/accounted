-- Skatteverket's beslut on momsdeklarationer, kept when the app reads them.
--
-- A change of redovisningsperiod to a beskattningsår applies after the end of
-- the beskattningsår in which Skatteverket was told (SFL 26 kap. 16 §). A
-- company that moves from kvartalsmoms to helårsmoms therefore declares that
-- räkenskapsår in quarters, and the period ending with it covers only the
-- months after the last quarter. The app placed every helårsmoms period over
-- its whole räkenskapsår, so the momsdeklaration and the momsredovisning of
-- such a year counted the quarters already declared a second time. The books
-- cannot tell that year from a helårsmoms year; Skatteverket's decisions can,
-- and nothing kept them: the Skatteverket connection read a beslut and passed
-- it on.
--
-- vat_skatteverket_decisions keeps one row per redovisningsperiod (YYYYMM,
-- the period's last month, as Skatteverket names it) that Skatteverket
-- answered with a beslut: the decided ruta 49 (summaMoms, whole kronor) and
-- when it was decided. The server writes it with the service role after each
-- read of /beslutat (lib/reports/vat-skatteverket-decisions.ts, called from the
-- Skatteverket extension); a browser session reads its company's rows and has
-- no INSERT, UPDATE or DELETE, so no row can claim a beslut Skatteverket did
-- not give. resolvePeriodDates (lib/reports/vat-declaration.ts) reads them to
-- start a helårsmoms period after the periods decided on their own, and only
-- when the decision for the period ending with the räkenskapsår equals the
-- books' net for the months after them.
--
-- pg-test: tests/pg/vat-skatteverket-decisions.pg.test.ts

CREATE TABLE public.vat_skatteverket_decisions (
  company_id          uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  redovisningsperiod  text NOT NULL CHECK (redovisningsperiod ~ '^(19|20)[0-9]{2}(0[1-9]|1[0-2])$'),
  summa_moms          bigint,
  decided_at          timestamptz,
  fetched_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, redovisningsperiod)
);

COMMENT ON TABLE public.vat_skatteverket_decisions IS
  'Skatteverket''s beslut per momsdeklaration period, as the Skatteverket connection last read it (/beslutat). '
  'Written only by the server on the service role; resolvePeriodDates reads it to start a helårsmoms period '
  'after the periods Skatteverket decided on their own in the same räkenskapsår.';
COMMENT ON COLUMN public.vat_skatteverket_decisions.redovisningsperiod IS
  'YYYYMM: the decided period''s last month, as Skatteverket names it. A month, a quarter and a helårsmoms period share the format.';
COMMENT ON COLUMN public.vat_skatteverket_decisions.summa_moms IS
  'Ruta 49 as decided (momsuppgift.summaMoms), whole kronor, positive att betala, negative att återfå. Null when the beslut carried none.';
COMMENT ON COLUMN public.vat_skatteverket_decisions.decided_at IS
  'beslutadTidpunkt from the beslut, when it carried one.';
COMMENT ON COLUMN public.vat_skatteverket_decisions.fetched_at IS
  'When the connection last read the beslut; a newer read replaces the row.';

ALTER TABLE public.vat_skatteverket_decisions ENABLE ROW LEVEL SECURITY;

CREATE POLICY vat_skatteverket_decisions_select ON public.vat_skatteverket_decisions
  FOR SELECT USING (company_id IN (SELECT public.user_company_ids()));

-- A browser session reads only: the server writes a decision after reading
-- it from Skatteverket, so authenticated gets no INSERT, UPDATE or DELETE.
GRANT SELECT ON TABLE public.vat_skatteverket_decisions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vat_skatteverket_decisions TO service_role;
