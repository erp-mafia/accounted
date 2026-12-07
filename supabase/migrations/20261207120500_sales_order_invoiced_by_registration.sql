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
-- registration is what isRegisteredFromBooks and
-- get_invoice_register_coverage read (an issued faktura with a verifikat, no
-- lines, no credit link), and it is no credit note by its total either
-- (isCreditNoteDocument: a credit link or a total below zero). A cancelled
-- or credited one stops counting, as a linked line on such an invoice does.
-- A draft never counts: the order's own "create invoice" writes its draft
-- header before the draft's lines.
--
-- Lines or registrations invoice an order, never both: an order a
-- registration invoices refuses new invoice lines, and any change that
-- would leave an order with both (a link, a verifikat, a status, a line
-- removed) is refused by the completion refresh every such change runs.
--
-- Bodies as in 20260902130000 except:
--   * sales_order_registrations(orders): new, the rule in SQL. Set-based, so
--     the order list evaluates it once per call, not once per order line.
--   * sales_order_invoiced_quantities: a covered order's lines read as
--     invoiced in full.
--   * enforce_sales_order_item_invoiced_qty: a covered order has nothing
--     left to invoice.
--   * refresh_sales_order_completion: a covered order is complete. It takes
--     the order row before it reads (FOR NO KEY UPDATE, the lock its status
--     update took anyway), so changes to one order's invoicing take turns
--     and each reads what the one before it committed, and it refuses an
--     order invoiced both by lines and by a registration.
--   * sales_order_completion_from_invoice_items: a line added to or removed
--     from an issued invoice also refreshes the order its header points at.
--     The first line ends a registration and the loss of the last makes one.
--     The orders a line touches are refreshed in id order, so two writes
--     that touch the same orders take them in the same order and wait,
--     where they could deadlock now that a refresh holds its order.
--   * invoices_sales_order_company_fkey: new, the header link stays inside
--     one company, as sales_order_items_order_company_fkey (20260902180000)
--     does for order lines.
--   * sales_order_completion_from_invoice_link: new trigger on invoices.
--     Linking, moving, unlinking, booking, crediting, cancelling or deleting
--     refreshes the order, and a moved link both orders in id order; the
--     status trigger finds orders through line links only, and a
--     registration has none.

-- =============================================================================
-- 1. The rule
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_registrations(p_order_ids uuid[])
RETURNS TABLE (sales_order_id uuid, invoice_id uuid)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT r.sales_order_id, r.id
  FROM public.invoices r
  WHERE r.sales_order_id = ANY (p_order_ids)
    AND r.document_type = 'invoice'
    AND r.status NOT IN ('draft', 'cancelled', 'credited')
    AND r.journal_entry_id IS NOT NULL
    AND r.credited_invoice_id IS NULL
    AND COALESCE(r.total, 0) >= 0
    AND NOT EXISTS (SELECT 1 FROM public.invoice_items it WHERE it.invoice_id = r.id)
$$;

COMMENT ON FUNCTION public.sales_order_registrations(uuid[]) IS
  'The invoices registered from the books (issued, with a verifikat, no lines, not a credit note, neither cancelled nor credited) that point at the given orders through invoices.sales_order_id. Each one invoices its order in full. SECURITY INVOKER.';

REVOKE EXECUTE ON FUNCTION public.sales_order_registrations(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sales_order_registrations(uuid[]) TO authenticated, service_role;

-- =============================================================================
-- 2. Derived invoiced quantity (read side, SECURITY INVOKER: RLS applies)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_invoiced_quantities(p_order_ids uuid[])
RETURNS TABLE (sales_order_id uuid, sales_order_item_id uuid, invoiced_qty numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH covered AS (
    SELECT DISTINCT reg.sales_order_id
    FROM public.sales_order_registrations(p_order_ids) reg
  )
  SELECT soi.sales_order_id,
         soi.id AS sales_order_item_id,
         CASE
           WHEN covered.sales_order_id IS NOT NULL THEN soi.quantity
           ELSE COALESCE(SUM(ii.quantity) FILTER (
             WHERE i.id IS NOT NULL
               AND i.status NOT IN ('cancelled', 'credited')
               AND i.credited_invoice_id IS NULL
           ), 0)
         END AS invoiced_qty
  FROM public.sales_order_items soi
  LEFT JOIN covered ON covered.sales_order_id = soi.sales_order_id
  LEFT JOIN public.invoice_items ii ON ii.sales_order_item_id = soi.id
  LEFT JOIN public.invoices i ON i.id = ii.invoice_id
  WHERE soi.sales_order_id = ANY (p_order_ids)
  GROUP BY soi.sales_order_id, soi.id, covered.sales_order_id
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
  IF EXISTS (
    SELECT 1 FROM public.sales_order_registrations(ARRAY[v_order]) reg
    WHERE reg.invoice_id <> NEW.invoice_id
  ) THEN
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
  v_registered boolean;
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

  -- Refreshes of one order take turns, so each reads what the one before it
  -- committed: two changes at once cannot each miss the other.
  PERFORM 1 FROM public.sales_orders WHERE id = p_order_id FOR NO KEY UPDATE;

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

  v_registered := EXISTS (SELECT 1 FROM public.sales_order_registrations(ARRAY[p_order_id]));

  -- Lines or registrations invoice an order, never both: the change that
  -- would leave it with both is refused.
  IF v_registered AND EXISTS (
    SELECT 1
    FROM public.sales_order_items soi
    JOIN public.invoice_items ii ON ii.sales_order_item_id = soi.id
    JOIN public.invoices i ON i.id = ii.invoice_id
    WHERE soi.sales_order_id = p_order_id
      AND i.status NOT IN ('cancelled', 'credited')
      AND i.credited_invoice_id IS NULL
  ) THEN
    RAISE EXCEPTION 'SALES_ORDER_INVOICED_BY_LINES: order % has invoice lines, so an invoice registered from the books cannot also invoice it', p_order_id
      USING ERRCODE = 'check_violation';
  END IF;

  v_complete := v_has_lines AND (NOT v_open_lines OR v_registered);

  UPDATE public.sales_orders so
  SET status = CASE WHEN v_complete THEN 'completed' ELSE 'confirmed' END,
      completed_at = CASE WHEN v_complete THEN COALESCE(so.completed_at, now()) ELSE NULL END
  WHERE so.id = p_order_id
    AND so.status IN ('confirmed', 'completed')
    AND so.status IS DISTINCT FROM (CASE WHEN v_complete THEN 'completed' ELSE 'confirmed' END);
END;
$function$;

-- =============================================================================
-- 5. Completion from invoice lines, also through the invoice's header link
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_completion_from_invoice_items()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_order uuid;
BEGIN
  -- Every order the line touches: through its order line (both, on a
  -- re-link from one order line to another) and, as it comes onto or leaves
  -- an issued invoice, through that invoice's header. An issued invoice that
  -- points at an order by its header is a registration only while it has no
  -- lines; a draft is never one. In id order, so two writes touching the
  -- same orders take them in the same order.
  FOR v_order IN
    SELECT soi.sales_order_id
    FROM public.sales_order_items soi
    WHERE soi.id IN (NEW.sales_order_item_id, OLD.sales_order_item_id)
    UNION
    SELECT i.sales_order_id
    FROM public.invoices i
    WHERE (TG_OP <> 'UPDATE' OR NEW.invoice_id IS DISTINCT FROM OLD.invoice_id)
      AND i.id IN (NEW.invoice_id, OLD.invoice_id)
      AND i.sales_order_id IS NOT NULL
      AND i.status <> 'draft'
    ORDER BY 1
  LOOP
    PERFORM public.refresh_sales_order_completion(v_order);
  END LOOP;
  RETURN NULL;
END;
$function$;

-- =============================================================================
-- 6. The header link stays inside one company
-- =============================================================================
ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_sales_order_company_fkey
  FOREIGN KEY (sales_order_id, company_id)
  REFERENCES public.sales_orders (id, company_id);

-- =============================================================================
-- 7. Completion from the header link
-- =============================================================================
CREATE OR REPLACE FUNCTION public.sales_order_completion_from_invoice_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_order uuid;
BEGIN
  -- The order the header points at, and the one a moved or removed link,
  -- or a deleted invoice, left. In id order, so two links moved opposite
  -- ways at once take the two orders in the same order and wait.
  FOR v_order IN
    SELECT DISTINCT o
    FROM unnest(ARRAY[
      CASE WHEN TG_OP <> 'DELETE' THEN NEW.sales_order_id END,
      CASE WHEN TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.sales_order_id IS DISTINCT FROM NEW.sales_order_id)
           THEN OLD.sales_order_id END
    ]) AS o
    WHERE o IS NOT NULL
    ORDER BY o
  LOOP
    PERFORM public.refresh_sales_order_completion(v_order);
  END LOOP;
  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.sales_order_completion_from_invoice_link() IS
  'AFTER trigger on invoices: refreshes the completion of the order an invoice header points at, and of the one it left. The refresh refuses an order invoiced both by lines and by a registration from the books (SALES_ORDER_INVOICED_BY_LINES).';

REVOKE EXECUTE ON FUNCTION public.sales_order_completion_from_invoice_link() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sales_order_completion_from_invoice_link() TO authenticated, service_role;

DROP TRIGGER IF EXISTS sales_order_completion_from_invoice_link ON public.invoices;
CREATE TRIGGER sales_order_completion_from_invoice_link
  AFTER INSERT
     OR UPDATE OF sales_order_id, status, journal_entry_id, credited_invoice_id, document_type, total
     OR DELETE
  ON public.invoices
  FOR EACH ROW EXECUTE FUNCTION public.sales_order_completion_from_invoice_link();

-- =============================================================================
-- 8. Orders a registration already pointed at
-- =============================================================================
-- Before this migration the only writer of the header link was "create
-- invoice" on an order, whose invoices carry lines, so this should find
-- none. It completes any that a database got by hand, and leaves one that
-- also has invoice lines as it was, with a warning.
DO $$
DECLARE
  v_order uuid;
BEGIN
  FOR v_order IN
    SELECT DISTINCT reg.sales_order_id
    FROM public.sales_order_registrations(
      ARRAY(SELECT DISTINCT i.sales_order_id FROM public.invoices i WHERE i.sales_order_id IS NOT NULL)
    ) reg
  LOOP
    BEGIN
      PERFORM public.refresh_sales_order_completion(v_order);
    EXCEPTION WHEN check_violation THEN
      RAISE WARNING 'sales order % has invoice lines and a registration from the books; left as it was', v_order;
    END;
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
