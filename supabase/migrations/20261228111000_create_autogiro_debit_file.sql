-- create_autogiro_debit_file: a debit file and its debits, written together.
--
-- createDebitFile (src/lib/invoices/autogiro/service.ts) inserted the debits,
-- then the file, then put the file's id on the debits: three calls. Stopped
-- after the first, the invoices had live debits and no file: nothing to
-- upload to Bankgirot, skipped by every later file (one live debit per
-- invoice), and out of reach for a withdrawal, which goes through the file.
-- Stopped after the second, the file could be downloaded but its withdrawal
-- found no debits.
--
-- One function is one transaction: the file with every debit on it, or
-- nothing. A debit another request just wrote still refuses the whole file
-- (autogiro_debits_one_live_per_invoice, 23505).
--
-- SECURITY INVOKER: the rows are written under the caller's own rights, so
-- the tables' policies decide as they did for the separate inserts.
--
-- pg-test: covered-by tests/pg/autogiro.pg.test.ts

CREATE FUNCTION public.create_autogiro_debit_file(p_company_id uuid, p_user_id uuid, p_file jsonb, p_debits jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_file_id uuid;
BEGIN
  IF COALESCE(jsonb_array_length(p_debits), 0) = 0 THEN
    RAISE EXCEPTION 'create_autogiro_debit_file: a debit file needs at least one debit' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.autogiro_files (company_id, direction, kind, filename, file_hash, content, summary, created_by)
  VALUES (
    p_company_id, 'to_bankgirot', 'debits',
    p_file ->> 'filename', p_file ->> 'file_hash', p_file ->> 'content', p_file -> 'summary',
    COALESCE(auth.uid(), p_user_id)
  )
  RETURNING id INTO v_file_id;

  INSERT INTO public.autogiro_debits
    (company_id, invoice_id, mandate_id, payer_number, amount, debit_date, reference, status, file_id)
  SELECT p_company_id, d.invoice_id, d.mandate_id, d.payer_number, d.amount, d.debit_date, d.reference, 'sent', v_file_id
  FROM jsonb_to_recordset(p_debits)
    AS d(invoice_id uuid, mandate_id uuid, payer_number text, amount numeric, debit_date date, reference text);

  RETURN v_file_id;
END;
$$;

COMMENT ON FUNCTION public.create_autogiro_debit_file(uuid, uuid, jsonb, jsonb) IS
  'Writes an Autogiro debit file and its debits (status sent, each on the file) in one transaction, under the caller''s rights. Returns the file''s id. Called by createDebitFile, src/lib/invoices/autogiro/service.ts.';

REVOKE ALL ON FUNCTION public.create_autogiro_debit_file(uuid, uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_autogiro_debit_file(uuid, uuid, jsonb, jsonb) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
