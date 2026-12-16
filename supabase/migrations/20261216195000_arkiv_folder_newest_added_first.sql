-- An Arkiv folder lists its documents newest added first (2026-12-16).
--
-- arkiv_document_page ordered a folder by the document's date (the date read
-- off a receipt or invoice, else its verifikat's date, else the upload day;
-- 20261112214301). A March receipt uploaded today was filed under March, so
-- what a person had just uploaded sat far down the folder and was not found.
-- The folder is storage: what came in last comes first.
--
-- Only the order changes. The year filter still reads the document's date
-- (arkiv_document_type_counts counts by it too, unchanged), every row still
-- carries that date, and the signature and result columns stay the same.
-- created_at ties are broken by id, as before.

CREATE OR REPLACE FUNCTION public.arkiv_document_page(
  p_company_id uuid,
  p_mode text,
  p_types text[],
  p_year int DEFAULT NULL,
  p_offset int DEFAULT 0,
  p_limit int DEFAULT 25
)
RETURNS TABLE (id uuid, doc_day text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT r.id, r.doc_day
  FROM public.arkiv_document_rows(p_company_id, true) r
  WHERE CASE p_mode
      WHEN 'in' THEN r.doc_type = ANY (p_types)
      WHEN 'not_in' THEN r.doc_type IS NOT NULL AND NOT (r.doc_type = ANY (coalesce(p_types, '{}')))
      WHEN 'untyped' THEN r.doc_type IS NULL AND NOT r.booked
      WHEN 'booked' THEN r.doc_type IS NULL AND r.booked
      ELSE false
    END
    AND (p_year IS NULL OR left(r.doc_day, 4) = p_year::text)
  ORDER BY r.created_at DESC, r.id
  OFFSET greatest(0, coalesce(p_offset, 0))
  LIMIT least(greatest(1, coalesce(p_limit, 25)), 200)
$$;

COMMENT ON FUNCTION public.arkiv_document_page(uuid, text, text[], int, int, int) IS
  'One page of one Arkiv folder, newest added first. p_year filters on the document date (doc_day), which every row carries.';

-- CREATE OR REPLACE keeps the function's privileges; stated again so this
-- file alone says who may call it.
REVOKE EXECUTE ON FUNCTION public.arkiv_document_page(uuid, text, text[], int, int, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.arkiv_document_page(uuid, text, text[], int, int, int) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
