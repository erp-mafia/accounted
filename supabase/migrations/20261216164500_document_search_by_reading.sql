-- The command palette finds a company's documents by what was read off them:
-- the file name, the seller and the invoice number (a word typed in the
-- palette), and the total (an amount typed there).
--
-- The reading lives on the document row (document_attachments.extracted_data,
-- written by the inbox's reading and by a person's corrections of it). A
-- company with 50,000 documents read through PostgREST had every one of its
-- rows read and its reading unpacked for each typed word: no index holds the
-- reading, and an ILIKE is not leakproof, so under the row policy no index on
-- it could be used for a signed-in person anyway (the same trap as
-- 20261107213000). So:
--
-- 1. document_search_text(file_name, reading): the text a typed word is
--    looked for in, one definition for the index (20261216164510) and the
--    read below. IMMUTABLE: it reads only its arguments. Changing it means
--    rebuilding that index in the same migration.
-- 2. search_documents_by_reading: the palette's read. SECURITY DEFINER so the
--    trigram index (20261216164510) and the total index (20261216164520) are
--    used; it checks the caller's membership once, as the select policy on
--    document_attachments does (user_company_ids), and every row it reads is
--    filtered to that company by its own column. It returns the documents the
--    Arkiv lists show (admitted or held, not a structured archive such as a
--    bank JSON), newest first, at most 50.
--
-- pg-test: tests/pg/document-search-by-reading.pg.test.ts

CREATE OR REPLACE FUNCTION public.document_search_text(p_file_name text, p_reading jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT coalesce(p_file_name, '')
    || ' ' || coalesce(p_reading #>> '{supplier,name}', '')
    || ' ' || coalesce(p_reading #>> '{invoice,invoiceNumber}', '')
$$;

COMMENT ON FUNCTION public.document_search_text(text, jsonb) IS
  'The text the command palette looks for a typed word in: the file name, the seller and the invoice number read off the document. Indexed by idx_document_attachments_search_text: changing it means rebuilding that index.';

REVOKE ALL ON FUNCTION public.document_search_text(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.document_search_text(text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.search_documents_by_reading(
  p_company_id uuid,
  p_pattern text DEFAULT NULL,
  p_amount numeric DEFAULT NULL,
  p_limit integer DEFAULT 10
)
RETURNS TABLE (
  id uuid,
  file_name text,
  created_at timestamptz,
  doc_type text,
  journal_entry_id uuid,
  supplier_name text,
  invoice_number text,
  invoice_date text,
  total numeric,
  currency text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
BEGIN
  -- Membership once, for the whole call: the read below is filtered to this
  -- company by its own column.
  IF v_jwt_role IN ('anon', 'authenticated') AND NOT public.caller_is_company_member(p_company_id) THEN
    RAISE EXCEPTION 'search_documents_by_reading: not a member of the company' USING ERRCODE = '42501';
  END IF;

  -- A typed word: the file name, the seller or the invoice number holds it.
  -- p_pattern is an ILIKE pattern with its wildcards escaped by the caller.
  IF p_pattern IS NOT NULL THEN
    RETURN QUERY
    SELECT
      d.id,
      d.file_name,
      d.created_at,
      d.doc_type,
      d.journal_entry_id,
      d.extracted_data #>> '{supplier,name}',
      d.extracted_data #>> '{invoice,invoiceNumber}',
      d.extracted_data #>> '{invoice,invoiceDate}',
      CASE WHEN jsonb_typeof(d.extracted_data #> '{totals,total}') = 'number' THEN (d.extracted_data #>> '{totals,total}')::numeric END,
      d.extracted_data #>> '{invoice,currency}'
    FROM public.document_attachments d
    WHERE d.company_id = p_company_id
      AND d.admission_state IN ('admitted', 'held')
      AND (d.mime_type IS NULL OR d.mime_type NOT IN ('application/xml', 'text/xml', 'application/json'))
      AND public.document_search_text(d.file_name, d.extracted_data) ILIKE p_pattern
    ORDER BY d.created_at DESC, d.id
    LIMIT v_limit;
  END IF;

  -- A typed amount: the total read off the document, to the öre.
  IF p_amount IS NOT NULL THEN
    RETURN QUERY
    SELECT
      d.id,
      d.file_name,
      d.created_at,
      d.doc_type,
      d.journal_entry_id,
      d.extracted_data #>> '{supplier,name}',
      d.extracted_data #>> '{invoice,invoiceNumber}',
      d.extracted_data #>> '{invoice,invoiceDate}',
      CASE WHEN jsonb_typeof(d.extracted_data #> '{totals,total}') = 'number' THEN (d.extracted_data #>> '{totals,total}')::numeric END,
      d.extracted_data #>> '{invoice,currency}'
    FROM public.document_attachments d
    WHERE d.company_id = p_company_id
      AND d.extracted_data #> '{totals,total}' = to_jsonb(p_amount)
      AND d.admission_state IN ('admitted', 'held')
      AND (d.mime_type IS NULL OR d.mime_type NOT IN ('application/xml', 'text/xml', 'application/json'))
    ORDER BY d.created_at DESC, d.id
    LIMIT v_limit;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.search_documents_by_reading(uuid, text, numeric, integer) IS
  'The command palette''s document search: the company''s documents whose file name, seller or invoice number matches p_pattern (ILIKE), then those whose read total is p_amount, each newest first and at most p_limit (50). Checks the caller''s membership; SECURITY DEFINER so the trigram and total indexes serve it.';

REVOKE ALL ON FUNCTION public.search_documents_by_reading(uuid, text, numeric, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_documents_by_reading(uuid, text, numeric, integer) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
