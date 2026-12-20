-- A webshop payment method can be set to "Bokförs inte här" (mode
-- 'not_booked' in webshop_store_settings.payment_method_account_map): its
-- orders are booked some other way. A shop whose till sends its orders to
-- WooCommerce books them through the till's daily Z report, and booking them
-- from the Orders page too doubles the sale and the VAT.
--
-- The rule hides rows (hidden_at, 20261130034000), it never leaves them out
-- of the sync: every order the store sends is still stored and still shown,
-- under Dolda, where Visa igen brings one back.
--
-- The rule lives here and not in the sync, so each platform's rows follow it
-- whichever path writes them, and a change of the setting moves its open rows
-- in the transaction that stores it:
--
-- - the setting turned on hides the method's open rows, orders and refunds;
-- - the setting turned off shows the rows the rule hid, never one a person
--   hid (Dölj): hidden_by_payment_method tells the two apart;
-- - a new row with such a method is stored hidden, and a row whose method the
--   store changes follows its new method;
-- - a refund whose order is booked or invoiced here is never hidden by the
--   rule. The sale and its VAT stand in these books, so the refund belongs
--   here too, and hiding it would leave them overstated with nothing said. An
--   order marked as booked counts when the mark names a verifikat here;
-- - Visa igen on one row lasts: the next sync leaves the method as it was, so
--   the rule is not read again for it. Hidden once more (Ångra, Dölj) while
--   the setting is on, the row is the rule's again.
--
-- A row that is booked, invoiced or marked is never touched, which the check
-- webshop_orders_hidden_is_open would refuse anyway.
--
-- The functions run as the caller: a member's change of the setting writes
-- through the member UPDATE policy of webshop_orders, the sync as the service
-- role, which has no RLS: every statement names the company itself, a refund's
-- order too (parent_order_id alone does not say it is the same company's). No
-- grant for the column: a column of an existing table.

SELECT set_config('lock_timeout', '3s', true);

ALTER TABLE public.webshop_orders
  ADD COLUMN hidden_by_payment_method boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.webshop_orders.hidden_by_payment_method IS
  'The row is hidden because its store sets the payment method to Bokförs inte här (mode not_booked), not because a person hid it: turning the setting off shows it again. Kept by the triggers of 20261220151700; false whenever hidden_at is null.';
COMMENT ON COLUMN public.webshop_orders.hidden_at IS
  'When the row was hidden from the Orders page, by a person (Dölj) or by its store''s setting for the payment method (hidden_by_payment_method): it leaves the to-book set without being booked or marked; null = shown. Cleared by Visa igen.';

-- One row. The store's setting is read when the answer can change (a new row,
-- another payment method, a refund linked to its order, a row hidden by hand),
-- never on an ordinary re-sync.
--
-- A row stored while the setting is being saved waits for the save, or the save
-- for the row, so neither is decided on what the other replaces. The lock is on
-- the store's payment methods, not on its settings row: a store that saves its
-- first setting has no row to lock. A refund's order is locked for the same
-- reason: it may be being booked. A row hidden by hand, or only linked to its
-- order, takes no lock on the methods: it holds its own row, which the save may
-- want, and each would wait for the other. At worst, a row hidden by hand in the
-- instant the setting is turned off counts as the rule's: it stays hidden.
CREATE FUNCTION public.webshop_order_follow_payment_method()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_new_method boolean := TG_OP = 'INSERT' OR NEW.payment_method IS DISTINCT FROM OLD.payment_method;
  v_linked boolean := TG_OP = 'UPDATE' AND NEW.parent_order_id IS DISTINCT FROM OLD.parent_order_id;
  v_hidden_by_hand boolean := TG_OP = 'UPDATE'
    AND OLD.hidden_at IS NULL
    AND NEW.hidden_at IS NOT NULL
    AND NOT NEW.hidden_by_payment_method;
  v_not_booked boolean;
  v_order_booked boolean;
BEGIN
  IF v_new_method OR v_linked OR v_hidden_by_hand THEN
    IF v_new_method THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(
        'webshop-payment-methods:' || NEW.company_id::text || ':' || NEW.platform || ':' || NEW.store_scope, 0));
    END IF;

    SELECT s.payment_method_account_map -> NEW.payment_method ->> 'mode' = 'not_booked'
      INTO v_not_booked
      FROM public.webshop_store_settings s
     WHERE s.company_id = NEW.company_id
       AND s.platform = NEW.platform
       AND s.store_scope = NEW.store_scope;

    IF v_not_booked AND NEW.parent_order_id IS NOT NULL THEN
      SELECT COALESCE(p.journal_entry_id, p.invoice_id, p.manually_booked_journal_entry_id) IS NOT NULL
        INTO v_order_booked
        FROM public.webshop_orders p
       WHERE p.id = NEW.parent_order_id
         AND p.company_id = NEW.company_id
         FOR SHARE;
    END IF;

    IF COALESCE(v_not_booked, false) AND NOT COALESCE(v_order_booked, false) THEN
      IF v_hidden_by_hand THEN
        NEW.hidden_by_payment_method := true;
      ELSIF v_new_method
        AND NEW.hidden_at IS NULL
        AND NEW.journal_entry_id IS NULL
        AND NEW.invoice_id IS NULL
        AND NEW.manually_booked_at IS NULL
      THEN
        NEW.hidden_at := now();
        NEW.hidden_by := NULL;
        NEW.hidden_by_payment_method := true;
      END IF;
    ELSIF NEW.hidden_by_payment_method THEN
      NEW.hidden_at := NULL;
      NEW.hidden_by := NULL;
    END IF;
  END IF;

  IF NEW.hidden_at IS NULL THEN
    NEW.hidden_by_payment_method := false;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.webshop_order_follow_payment_method() FROM PUBLIC, anon;

COMMENT ON FUNCTION public.webshop_order_follow_payment_method() IS
  'Trigger on webshop_orders: a new row, or one whose payment method changed, is hidden when its store sets the method to Bokförs inte här, and shown when the rule hid it and no longer covers it. Never a refund whose order is booked or invoiced here (20261220151700).';

CREATE TRIGGER webshop_order_follow_payment_method
  BEFORE INSERT OR UPDATE OF payment_method, parent_order_id, hidden_at ON public.webshop_orders
  FOR EACH ROW EXECUTE FUNCTION public.webshop_order_follow_payment_method();

-- An order a person shows again and books, invoices, or marks as booked on a
-- verifikat here, after its refund was hidden: the refund is to be booked here
-- from then on.
CREATE FUNCTION public.webshop_order_booked_shows_refunds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  UPDATE public.webshop_orders r
     SET hidden_at = NULL,
         hidden_by = NULL
   WHERE r.parent_order_id = NEW.id
     AND r.company_id = NEW.company_id
     AND r.hidden_by_payment_method;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.webshop_order_booked_shows_refunds() FROM PUBLIC, anon;

COMMENT ON FUNCTION public.webshop_order_booked_shows_refunds() IS
  'Trigger on webshop_orders: an order booked or invoiced here shows the refunds that its store''s Bokförs inte här had hidden (20261220151700).';

CREATE TRIGGER webshop_order_booked_shows_refunds
  AFTER UPDATE OF journal_entry_id, invoice_id, manually_booked_journal_entry_id ON public.webshop_orders
  FOR EACH ROW
  WHEN (
    COALESCE(OLD.journal_entry_id, OLD.invoice_id, OLD.manually_booked_journal_entry_id) IS NULL
    AND COALESCE(NEW.journal_entry_id, NEW.invoice_id, NEW.manually_booked_journal_entry_id) IS NOT NULL
  )
  EXECUTE FUNCTION public.webshop_order_booked_shows_refunds();

-- The setting: only methods whose mode changed, so saving another part of the
-- form never hides again a row a person chose to show.
CREATE FUNCTION public.webshop_store_settings_follow_payment_methods()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
DECLARE
  v_before text[] := '{}';
  v_after text[];
  v_hide text[];
  v_show text[];
BEGIN
  SELECT COALESCE(array_agg(m.key), '{}') INTO v_after
    FROM jsonb_each(NEW.payment_method_account_map) AS m
   WHERE m.value ->> 'mode' = 'not_booked';
  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(array_agg(m.key), '{}') INTO v_before
      FROM jsonb_each(OLD.payment_method_account_map) AS m
     WHERE m.value ->> 'mode' = 'not_booked';
  END IF;

  v_hide := ARRAY(SELECT unnest(v_after) EXCEPT SELECT unnest(v_before));
  v_show := ARRAY(SELECT unnest(v_before) EXCEPT SELECT unnest(v_after));

  IF cardinality(v_hide) + cardinality(v_show) > 0 THEN
    -- The rows being stored right now (webshop_order_follow_payment_method).
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'webshop-payment-methods:' || NEW.company_id::text || ':' || NEW.platform || ':' || NEW.store_scope, 0));
  END IF;

  IF cardinality(v_hide) > 0 THEN
    -- The refunds' orders: one being booked right now is waited for here, so
    -- the next statement reads it as booked.
    PERFORM 1
       FROM public.webshop_orders p
      WHERE p.company_id = NEW.company_id
        AND p.id IN (
          SELECT o.parent_order_id
            FROM public.webshop_orders o
           WHERE o.company_id = NEW.company_id
             AND o.platform = NEW.platform
             AND o.store_scope = NEW.store_scope
             AND o.payment_method = ANY (v_hide)
             AND o.hidden_at IS NULL
        )
      ORDER BY p.id
        FOR SHARE;

    UPDATE public.webshop_orders o
       SET hidden_at = now(),
           hidden_by = auth.uid(),
           hidden_by_payment_method = true
     WHERE o.company_id = NEW.company_id
       AND o.platform = NEW.platform
       AND o.store_scope = NEW.store_scope
       AND o.payment_method = ANY (v_hide)
       AND o.journal_entry_id IS NULL
       AND o.invoice_id IS NULL
       AND o.manually_booked_at IS NULL
       AND o.hidden_at IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.webshop_orders p
          WHERE p.id = o.parent_order_id
            AND p.company_id = o.company_id
            AND COALESCE(p.journal_entry_id, p.invoice_id, p.manually_booked_journal_entry_id) IS NOT NULL
       );
  END IF;

  IF cardinality(v_show) > 0 THEN
    UPDATE public.webshop_orders o
       SET hidden_at = NULL,
           hidden_by = NULL
     WHERE o.company_id = NEW.company_id
       AND o.platform = NEW.platform
       AND o.store_scope = NEW.store_scope
       AND o.payment_method = ANY (v_show)
       AND o.hidden_by_payment_method;
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.webshop_store_settings_follow_payment_methods() FROM PUBLIC, anon;

COMMENT ON FUNCTION public.webshop_store_settings_follow_payment_methods() IS
  'Trigger on webshop_store_settings: a payment method set to Bokförs inte här hides its open orders and refunds, one set to anything else again shows those the rule hid. Never hides a refund whose order is booked or invoiced here (20261220151700).';

CREATE TRIGGER webshop_store_settings_follow_payment_methods
  AFTER INSERT OR UPDATE OF payment_method_account_map ON public.webshop_store_settings
  FOR EACH ROW EXECUTE FUNCTION public.webshop_store_settings_follow_payment_methods();

-- The payment methods a store's orders carry, for the rows of Bokföring per
-- betalsätt. Read over every row, hidden ones included: the form read them off
-- the newest 200 shown orders, so a rare method (a gift card) had no row to
-- set, and a method whose orders are all hidden lost its name.
--
-- A needs_review row's title says why the order is held (Zettle: "Dricks
-- ingår: bokför manuellt"), not what the method is, so it never names one.
CREATE FUNCTION public.webshop_store_payment_methods(
  p_company_id uuid,
  p_platform text,
  p_store_scope text
)
RETURNS TABLE (method text, title text)
LANGUAGE sql
STABLE
SET search_path TO 'public'
AS $$
  SELECT o.payment_method,
         (array_agg(o.payment_method_title ORDER BY o.order_date DESC, o.created_at DESC)
            FILTER (WHERE o.payment_method_title <> '' AND o.status <> 'needs_review'))[1]
    FROM public.webshop_orders o
   WHERE o.company_id = p_company_id
     AND o.platform = p_platform
     AND o.store_scope = p_store_scope
     AND o.payment_method <> ''
   GROUP BY o.payment_method
   ORDER BY count(*) DESC, o.payment_method
$$;

REVOKE ALL ON FUNCTION public.webshop_store_payment_methods(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.webshop_store_payment_methods(uuid, text, text) TO authenticated, service_role;

COMMENT ON FUNCTION public.webshop_store_payment_methods(uuid, text, text) IS
  'The payment methods one store''s orders carry, hidden orders included, the most used first, each with its newest title (20261220151700). Runs as the caller: another company''s orders answer nothing.';

NOTIFY pgrst, 'reload schema';
