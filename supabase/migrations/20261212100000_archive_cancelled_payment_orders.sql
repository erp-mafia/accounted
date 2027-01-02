-- pg-test: covered-by tests/pg/archive-cancelled-payments.pg.test.ts
-- Hide cancelled worklist entries while retaining the bank instruction and audit trail.
ALTER TABLE public.payment_orders
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by uuid REFERENCES auth.users(id),
  ADD CONSTRAINT payment_orders_archive_cancelled_only CHECK (
    (archived_at IS NULL AND archived_by IS NULL) OR
    (archived_at IS NOT NULL AND archived_by IS NOT NULL AND status = 'cancelled')
  );

CREATE FUNCTION public.archive_cancelled_payment_orders(p_company_id uuid, p_user_id uuid, p_order_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ids uuid[];
  v_found integer;
  v_changed uuid[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.company_members
    WHERE company_id=p_company_id AND user_id=p_user_id AND role IN ('owner','admin','member')) THEN
    RETURN jsonb_build_object('ok',false,'code','forbidden');
  END IF;
  IF p_order_ids IS NULL OR cardinality(p_order_ids) NOT BETWEEN 1 AND 200
     OR array_position(p_order_ids,NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('ok',false,'code','invalid_payload');
  END IF;
  SELECT array_agg(DISTINCT id ORDER BY id) INTO v_ids FROM unnest(p_order_ids) AS id;
  -- Lock before validating, so cancellation/status changes cannot race this action.
  PERFORM id FROM public.payment_orders
    WHERE company_id=p_company_id AND id=ANY(v_ids) ORDER BY id FOR UPDATE;
  SELECT count(*) INTO v_found FROM public.payment_orders WHERE company_id=p_company_id AND id=ANY(v_ids);
  IF v_found <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('ok',false,'code','not_found');
  END IF;
  IF EXISTS (SELECT 1 FROM public.payment_orders WHERE company_id=p_company_id AND id=ANY(v_ids) AND status<>'cancelled') THEN
    RETURN jsonb_build_object('ok',false,'code','wrong_status');
  END IF;
  WITH changed AS (
    UPDATE public.payment_orders SET archived_at=now(),archived_by=p_user_id
      WHERE company_id=p_company_id AND id=ANY(v_ids) AND archived_at IS NULL RETURNING id
  ) SELECT array_agg(id) INTO v_changed FROM changed;
  INSERT INTO public.payment_order_events(company_id,payment_order_id,event_type,from_status,to_status,actor_user_id,detail)
    SELECT p_company_id,id,'edited','cancelled','cancelled',p_user_id,
      jsonb_build_object('action','archived_cancelled_order') FROM unnest(v_changed) AS id;
  RETURN jsonb_build_object('ok',true,'archived',to_jsonb(v_ids));
END;
$$;
REVOKE ALL ON FUNCTION public.archive_cancelled_payment_orders(uuid,uuid,uuid[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.archive_cancelled_payment_orders(uuid,uuid,uuid[]) TO service_role;
