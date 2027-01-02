-- The payer's own note is no part of what a transfer pays: two transfers that
-- differ only in it are the same payment, and the open-transfer guard must say so.
-- No stored transfer has a note yet, so the index built on this function still holds.
CREATE OR REPLACE FUNCTION public.northmill_transfer_fingerprint(p_plan jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT md5((p_plan - 'digest' - 'own_note' #- '{from,updated_at}' #- '{to,updated_at}'
    #- '{from,name}' #- '{to,name}' #- '{from,bank_name}' #- '{to,bank_name}' #- '{recipient,name}')::text)
$$;

NOTIFY pgrst, 'reload schema';
