-- Dokument shows the corrected type of a document in a closed period (2027-01-01).
--
-- arkiv_document_rows read a document's type off its row, and asked the current
-- classification only when the row had none (20261112214301). The period lock
-- (enforce_period_lock_documents, 20240101000017) refuses every update of a
-- document whose verifikat is in a closed or locked period, so a type corrected
-- after that, by a person or by the classifier, reaches the classification
-- alone. The row kept the old type and the document stayed on the old shelf:
-- "Ändra typ" answered that it was saved, and nothing moved.
--
-- A booked document now has the type its current classification carries, and
-- the row's when it has no classification. Every writer of a classification
-- writes the row as well, so the two differ where the lock refused the row, and
-- there the classification is the later one. The same rule in code, with its one
-- exception: shownType in src/lib/documents/locked-period.ts.
--
-- Nothing stored is changed. Signature, result columns, dating and privileges
-- (CREATE OR REPLACE keeps them) are as before; only the type rule and the
-- join that feeds it differ.

CREATE OR REPLACE FUNCTION public.arkiv_document_rows(p_company_id uuid, p_with_day boolean)
RETURNS TABLE (id uuid, created_at timestamptz, doc_type text, booked boolean, doc_day text)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH docs AS MATERIALIZED (
    SELECT d.id,
           d.created_at,
           d.journal_entry_id,
           d.journal_entry_line_id,
           (d.journal_entry_id IS NOT NULL OR d.journal_entry_line_id IS NOT NULL) AS booked,
           -- The effective type: for a booked document the type its current
           -- classification carries (a closed period keeps a later type off
           -- the row), else the type on the row. The join below finds a
           -- classification for booked documents only.
           COALESCE(c.doc_type, d.doc_type) AS doc_type,
           -- Only a receipt or an invoice is dated by the date read off it.
           CASE
             WHEN p_with_day IS NOT FALSE AND COALESCE(c.doc_type, d.doc_type) IN ('receipt', 'supplier_invoice', 'customer_invoice')
               THEN d.extracted_data -> 'invoice' ->> 'invoiceDate'
           END AS invoice_date
    FROM public.document_attachments d
    LEFT JOIN public.document_classifications c
      ON c.document_id = d.id
     AND c.is_current
     AND c.company_id = p_company_id
     AND (d.journal_entry_id IS NOT NULL OR d.journal_entry_line_id IS NOT NULL)
    WHERE d.company_id = p_company_id
      AND d.admission_state IN ('admitted', 'held')
      AND (d.mime_type IS NULL OR d.mime_type NOT IN ('application/xml', 'text/xml', 'application/json'))
  ),
  -- The company's verifikat dates in one range scan, when there are enough
  -- booked documents for that to beat a probe per document. MATERIALIZED
  -- keeps the company filter inside the scan: joined directly, a generic plan
  -- hash-joined every company's entries (20261027185323).
  entry_dates AS MATERIALIZED (
    SELECT e.id, e.entry_date
    FROM public.journal_entries e
    WHERE p_with_day IS NOT FALSE
      AND e.company_id = p_company_id
      AND (SELECT count(*) FROM docs WHERE docs.journal_entry_id IS NOT NULL) >= 2000
  )
  SELECT d.id,
         d.created_at,
         d.doc_type,
         d.booked,
         CASE
           WHEN p_with_day IS FALSE THEN NULL
           WHEN d.invoice_date ~ '^\d{4}-\d{2}-\d{2}' THEN left(d.invoice_date, 10)
           ELSE to_char(
             COALESCE(
               -- A booked document is dated by its verifikat: the one it names,
               -- else the one whose line it names.
               CASE
                 WHEN d.journal_entry_id IS NOT NULL THEN
                   COALESCE(ed.entry_date, (SELECT e.entry_date FROM public.journal_entries e WHERE e.id = d.journal_entry_id))
                 WHEN d.journal_entry_line_id IS NOT NULL THEN
                   (SELECT e.entry_date FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id WHERE l.id = d.journal_entry_line_id)
               END,
               (d.created_at AT TIME ZONE 'UTC')::date
             ),
             'YYYY-MM-DD'
           )
         END AS doc_day
  FROM docs d
  LEFT JOIN entry_dates ed ON ed.id = d.journal_entry_id
$$;

NOTIFY pgrst, 'reload schema';
