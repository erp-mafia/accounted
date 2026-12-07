-- Kundorder invoiced by an invoice registered from the books.
--
-- An order's invoiced quantity is derived from the invoice lines that point
-- at its lines (invoice_items.sales_order_item_id, 20260902130000). An
-- invoice registered from the books has no lines, on purpose: it was issued
-- in another system and is held here as a header linked to the verifikat
-- that booked it (src/lib/bookkeeping/registered-from-books.ts). A company
-- that brings its history to Accounted together with its old orders could
-- therefore never say that an old order was invoiced: the order read as not
-- invoiced, with its whole quantity left to invoice.
--
-- The header back-pointer invoices.sales_order_id now carries that link: a
-- registration that points at an order invoices the order in full. A
-- registration is what get_invoice_register_coverage and
-- isRegisteredFromBooks read: an issued faktura with a verifikat, no lines,
-- and not a credit note. A cancelled or credited one stops counting, as a
-- linked line on such an invoice does. A draft never counts: the order's own
-- "create invoice" writes its draft header before the draft's lines.
--
-- Bodies as in 20260902130000 except:
--   * sales_order_invoiced_by_registration(order, other_than): new, the
--     rule in SQL.
--   * sales_order_invoiced_quantities: a covered order's lines read as
--     invoiced in full.
--   * enforce_sales_order_item_invoiced_qty: a covered order has nothing
--     left to invoice.
--   * refresh_sales_order_completion: a covered order is complete.
--   * sales_order_completion_from_invoice_link: new trigger on invoices.
--     Linking, unlinking, crediting or cancelling a registration refreshes
--     the order's completion; the status trigger finds orders through line
--     links only, and a registration has none.

-- =============================================================================
-- 1. The rule
-- =============================================================================
-- p_other_than leaves one invoice out: the over-invoice guard runs before a
-- line is written, and the invoice that gets the line is no registration
-- once it has one.
CREATE OR REPLACE FUNCTION public.sales_order_invoiced_by_registration(
  p_order_id uuid,
  p_other_than uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.invoices r
    WHERE r.sales_order_id = p_order_id
      AND r.id IS DISTINCT FROM p_other_than
      AND r.document_type = 'invoice'
      AND r.status NOT IN ('draft', 'cancelled', 'credited')
      AND r.journal_entry_id IS NOT NULL
      AND r.credited_invoice_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.invoice_items it WHERE it.invoice_id = r.id)
  )
$$;

COMMENT ON FUNCTION public.sales_order_invoiced_by_registration(uuid, uuid) IS
  'True when an invoice registered from the books (issued, with a verifikat, no lines, not a credit note, neither cancelled nor credited) points at the order through invoices.sales_order_id: the order is invoiced in full. SECURITY INVOKER.';

REVOKE EXECUTE ON FUNCTION public.sales_order_invoiced_by_registration(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sales_order_invoiced_by_registration(uuid, uuid) TO authenticated, service_role;

-- =============================================================================
-- 2. Derived invoiced quantity (read side, SECURITY INVOKER: RLS applies)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_invoiced_quantities(p_order_ids uuid[])
RETURNS TABLE (sales_order_id uuid, sales_order_item_id uuid, invoiced_qty numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT soi.sales_order_id,
         soi.id AS sales_order_item_id,
         CASE
           WHEN public.sales_order_invoiced_by_registration(soi.sales_order_id) THEN soi.quantity
           ELSE COALESCE(SUM(ii.quantity) FILTER (
             WHERE i.id IS NOT NULL
               AND i.status NOT IN ('cancelled', 'credited')
               AND i.credited_invoice_id IS NULL
           ), 0)
         END AS invoiced_qty
  FROM public.sales_order_items soi
  LEFT JOIN public.invoice_items ii ON ii.sales_order_item_id = soi.id
  LEFT JOIN public.invoices i ON i.id = ii.invoice_id
  WHERE soi.sales_order_id = ANY (p_order_ids)
  GROUP BY soi.sales_order_id, soi.id
$$;

-- =============================================================================
-- 3. Over-invoicing guard on invoice_items (BEFORE INSERT/UPDATE)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enforce_sales_order_item_invoiced_qty()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_ordered numeric;
  v_item_company uuid;
  v_order uuid;
  v_invoice_company uuid;
  v_invoice_status text;
  v_other numeric;
BEGIN
  IF NEW.sales_order_item_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT soi.quantity, soi.company_id, soi.sales_order_id
  INTO v_ordered, v_item_company, v_order
  FROM public.sales_order_items soi
  WHERE soi.id = NEW.sales_order_item_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SALES_ORDER_ITEM_NOT_FOUND: order line % does not exist', NEW.sales_order_item_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT i.company_id, i.status
  INTO v_invoice_company, v_invoice_status
  FROM public.invoices i
  WHERE i.id = NEW.invoice_id;

  IF v_invoice_company IS DISTINCT FROM v_item_company THEN
    RAISE EXCEPTION 'SALES_ORDER_ITEM_COMPANY_MISMATCH: invoice and order line belong to different companies'
      USING ERRCODE = 'check_violation';
  END IF;

  -- A line on an already cancelled/credited invoice does not count and is
  -- not counted against; nothing to enforce.
  IF v_invoice_status IN ('cancelled', 'credited') THEN
    RETURN NEW;
  END IF;

  -- An order invoiced by a registration (other than this invoice, which a
  -- line makes no registration) has its whole quantity invoiced.
  IF public.sales_order_invoiced_by_registration(v_order, NEW.invoice_id) THEN
    v_other := v_ordered;
  ELSE
    SELECT COALESCE(SUM(ii.quantity), 0)
    INTO v_other
    FROM public.invoice_items ii
    JOIN public.invoices i ON i.id = ii.invoice_id
    WHERE ii.sales_order_item_id = NEW.sales_order_item_id
      AND ii.id <> NEW.id
      AND i.status NOT IN ('cancelled', 'credited')
      AND i.credited_invoice_id IS NULL;
  END IF;

  IF v_other + NEW.quantity > v_ordered THEN
    RAISE EXCEPTION 'SALES_ORDER_OVER_INVOICED: order line % has % of % already invoiced, cannot add %',
      NEW.sales_order_item_id, v_other, v_ordered, NEW.quantity
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$function$;

-- =============================================================================
-- 4. Completion maintenance: confirmed <-> completed from derived quantities
-- =============================================================================
CREATE OR REPLACE FUNCTION public.refresh_sales_order_completion(p_order_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_company uuid;
  v_trusted boolean;
  v_has_lines boolean;
  v_open_lines boolean;
  v_complete boolean;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN;
  END IF;

  -- Callable by authenticated (the confirm transition invokes it directly),
  -- so it carries the same fail-closed membership gate as the numbering
  -- RPCs. Trigger invocations run under the DML user's claims (a member's)
  -- or under a trusted no-claims connection.
  SELECT company_id INTO v_company FROM public.sales_orders WHERE id = p_order_id;
  IF v_company IS NULL THEN
    RETURN;
  END IF;
  v_trusted := auth.uid() IS NULL
    AND (
      COALESCE(auth.role(), '') = 'service_role'
      OR (auth.role() IS NULL AND session_user <> 'authenticator')
    );
  IF NOT v_trusted AND NOT EXISTS (
    SELECT 1 FROM public.company_members
    WHERE user_id = auth.uid() AND company_id = v_company
  ) THEN
    RAISE EXCEPTION 'unauthorized: caller is not a member of company %', v_company
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.sales_order_items soi
    WHERE soi.sales_order_id = p_order_id AND soi.line_type = 'product' AND soi.quantity > 0
  ) INTO v_has_lines;

  SELECT EXISTS (
    SELECT 1
    FROM public.sales_order_items soi
    WHERE soi.sales_order_id = p_order_id
      AND soi.line_type = 'product'
      AND soi.quantity > 0
      AND soi.quantity > (
        SELECT COALESCE(SUM(ii.quantity), 0)
        FROM public.invoice_items ii
        JOIN public.invoices i ON i.id = ii.invoice_id
        WHERE ii.sales_order_item_id = soi.id
          AND i.status NOT IN ('cancelled', 'credited')
          AND i.credited_invoice_id IS NULL
      )
  ) INTO v_open_lines;

  v_complete := v_has_lines
    AND (NOT v_open_lines OR public.sales_order_invoiced_by_registration(p_order_id));

  UPDATE public.sales_orders so
  SET status = CASE WHEN v_complete THEN 'completed' ELSE 'confirmed' END,
      completed_at = CASE WHEN v_complete THEN COALESCE(so.completed_at, now()) ELSE NULL END
  WHERE so.id = p_order_id
    AND so.status IN ('confirmed', 'completed')
    AND so.status IS DISTINCT FROM (CASE WHEN v_complete THEN 'completed' ELSE 'confirmed' END);
END;
$function$;

-- =============================================================================
-- 5. Completion from the header link
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_completion_from_invoice_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.sales_order_id IS NOT NULL THEN
    PERFORM public.refresh_sales_order_completion(NEW.sales_order_id);
  END IF;
  -- A link moved or removed reopens the order it left.
  IF TG_OP = 'UPDATE' AND OLD.sales_order_id IS NOT NULL
     AND OLD.sales_order_id IS DISTINCT FROM NEW.sales_order_id THEN
    PERFORM public.refresh_sales_order_completion(OLD.sales_order_id);
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS sales_order_completion_from_invoice_link ON public.invoices;
CREATE TRIGGER sales_order_completion_from_invoice_link
  AFTER INSERT OR UPDATE OF sales_order_id, status, journal_entry_id, credited_invoice_id ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.sales_order_completion_from_invoice_link();

NOTIFY pgrst, 'reload schema';
