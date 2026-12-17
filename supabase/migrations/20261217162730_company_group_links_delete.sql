-- A group link entered by mistake (the wrong company, or the relation the
-- wrong way round) can be removed. 20261029230000 granted no delete, so that
-- an ended link keeps its history: an ended link still gets valid_to. But a
-- row that was never true could only be changed or dated away, and stayed in
-- the register for good.
--
-- Every row here is entered by a person or an API client (the public
-- ownership trees live in their own table), and nothing references a row. A
-- member who may write could already change every column of it, so this opens
-- no state an update did not. The removal is logged with who, when and the
-- whole row by audit_company_group_links, and aa_enforce_company_writer_role
-- already fires on DELETE.
GRANT DELETE ON TABLE public.company_group_links TO authenticated;

CREATE POLICY "delete own-company company_group_links"
  ON public.company_group_links FOR DELETE USING (
    company_id IN (SELECT public.user_company_ids()) AND public.caller_can_write_company(company_id)
  );
