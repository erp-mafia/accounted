-- A connected Nyehandel store counts where the other webshop connections do:
--
-- 1. get_dashboard_nav_flags(): an active connection shows the Orders row in
--    the navigation before the first order has arrived. Restated from its
--    latest definition (20260909100200).
-- 2. package_open_obligations(): a live connection keeps Kassa och webbshop in
--    use (active_webshop_connection), as the TypeScript probe does
--    (src/lib/modules/obligations.ts). Restated from its latest definition
--    (20261017140000).
--
-- Each is restated in full with the one EXISTS added and nothing else
-- changed. CREATE OR REPLACE keeps their grants.
--
-- pg-test: tests/pg/dashboard-nav-flags-rpc.pg.test.ts
-- pg-test: tests/pg/nyehandel-connections.pg.test.ts

SELECT set_config('lock_timeout', '5s', true);

CREATE OR REPLACE FUNCTION public.get_dashboard_nav_flags(p_company_id uuid)
RETURNS TABLE(has_webshop boolean, has_mileage_trips boolean)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO 'public'
AS $$
  SELECT
    (
      EXISTS (
        SELECT 1 FROM public.woocommerce_connections w
        WHERE w.company_id = p_company_id AND w.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.shopify_connections s
        WHERE s.company_id = p_company_id AND s.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.nyehandel_connections n
        WHERE n.company_id = p_company_id AND n.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.zettle_connections z
        WHERE z.company_id = p_company_id AND z.status = 'active'
      )
      OR EXISTS (
        SELECT 1 FROM public.webshop_orders o
        WHERE o.company_id = p_company_id
      )
    ) AS has_webshop,
    EXISTS (
      SELECT 1 FROM public.mileage_trips m
      WHERE m.company_id = p_company_id
    ) AS has_mileage_trips;
$$;

CREATE OR REPLACE FUNCTION public.package_open_obligations(p_company_id uuid, p_package_id text)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(array_agg(o.kind ORDER BY o.kind), ARRAY[]::text[])
  FROM (
    -- Bank: a live connection still reads bank lines in.
    SELECT 'active_bank_connection'::text AS kind
     WHERE p_package_id = 'bank'
       AND EXISTS (SELECT 1 FROM public.bank_connections b
                    WHERE b.company_id = p_company_id AND b.status IN ('active', 'pending_selection', 'error'))
    UNION ALL
    -- Kundfakturor: money still owed, invoices still generated, cases still open.
    SELECT 'unpaid_customer_invoices'
     WHERE p_package_id = 'customer-invoices'
       AND EXISTS (SELECT 1 FROM public.invoices i
                    WHERE i.company_id = p_company_id AND i.document_type = 'invoice'
                      AND i.status IN ('sent', 'overdue', 'partially_paid'))
    UNION ALL
    SELECT 'active_recurring_invoices'
     WHERE p_package_id = 'customer-invoices'
       AND EXISTS (SELECT 1 FROM public.recurring_invoice_schedules r
                    WHERE r.company_id = p_company_id AND r.status = 'active')
    UNION ALL
    SELECT 'open_collection_cases'
     WHERE p_package_id = 'customer-invoices'
       AND EXISTS (SELECT 1 FROM public.collection_cases c
                    WHERE c.company_id = p_company_id AND c.is_open)
    UNION ALL
    -- A ROT/RUT begäran whose payout is not booked yet: Skatteverket's share
    -- (1513) is still to arrive and match (20261017140000).
    SELECT 'open_rot_rut_payout_requests'
     WHERE p_package_id = 'customer-invoices'
       AND EXISTS (SELECT 1 FROM public.rot_rut_payout_requests r
                    WHERE r.company_id = p_company_id
                      AND r.status IN ('generated', 'submitted', 'paid', 'partially_paid')
                      AND r.settlement_journal_entry_id IS NULL)
    UNION ALL
    -- Leverantörsfakturor och betalningar: invoices still to pay, payments on their way.
    SELECT 'unpaid_supplier_invoices'
     WHERE p_package_id = 'supplier-invoices-and-payments'
       AND EXISTS (SELECT 1 FROM public.supplier_invoices s
                    WHERE s.company_id = p_company_id AND NOT s.is_credit_note
                      AND s.status IN ('registered', 'approved', 'partially_paid', 'overdue', 'disputed'))
    UNION ALL
    SELECT 'payments_in_flight'
     WHERE p_package_id = 'supplier-invoices-and-payments'
       AND EXISTS (SELECT 1 FROM public.payment_orders p
                    WHERE p.company_id = p_company_id
                      AND p.status IN ('draft', 'approved', 'submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted'))
    UNION ALL
    -- Kvitton och underlag: underlag not yet handled (the Att göra inbox row's predicate).
    SELECT 'unhandled_documents'
     WHERE p_package_id = 'receipts-and-documents'
       AND EXISTS (SELECT 1 FROM public.invoice_inbox_items i
                    WHERE i.company_id = p_company_id AND i.document_id IS NOT NULL
                      AND i.created_supplier_invoice_id IS NULL AND i.created_journal_entry_id IS NULL
                      AND i.matched_transaction_id IS NULL AND i.routed_to_arkiv_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM public.document_attachments d
                                       WHERE d.id = i.document_id AND d.journal_entry_id IS NOT NULL))
    UNION ALL
    -- Utlägg: people still to pay back, trips still to book.
    SELECT 'unpaid_expense_claims'
     WHERE p_package_id = 'expenses'
       AND EXISTS (SELECT 1 FROM public.expense_claims e
                    WHERE e.company_id = p_company_id AND e.status = 'registered')
    UNION ALL
    SELECT 'unbooked_mileage'
     WHERE p_package_id = 'expenses'
       AND EXISTS (SELECT 1 FROM public.mileage_trips m
                    WHERE m.company_id = p_company_id AND m.status = 'draft')
    UNION ALL
    -- Lön: people employed, runs not finished, declarations not filed.
    SELECT 'active_employees'
     WHERE p_package_id = 'payroll'
       AND EXISTS (SELECT 1 FROM public.employees e
                    WHERE e.company_id = p_company_id AND e.is_active
                      AND (e.employment_end IS NULL OR e.employment_end >= current_date))
    UNION ALL
    SELECT 'open_salary_runs'
     WHERE p_package_id = 'payroll'
       AND EXISTS (SELECT 1 FROM public.salary_runs r
                    WHERE r.company_id = p_company_id AND r.status IN ('draft', 'review', 'approved', 'paid'))
    UNION ALL
    SELECT 'unfiled_agi'
     WHERE p_package_id = 'payroll'
       AND EXISTS (SELECT 1 FROM public.agi_declarations a
                    WHERE a.company_id = p_company_id AND a.status IN ('generated', 'pending_signature', 'rejected'))
    UNION ALL
    -- Inventarier: an asset still in the register keeps being depreciated.
    SELECT 'active_assets'
     WHERE p_package_id = 'assets'
       AND EXISTS (SELECT 1 FROM public.assets a
                    WHERE a.company_id = p_company_id AND a.disposed_at IS NULL)
    UNION ALL
    -- Kassa och webbshop: connections still reading sales in, days and orders not booked.
    SELECT 'active_pos_connection'
     WHERE p_package_id = 'pos-and-webshop'
       AND EXISTS (SELECT 1 FROM public.pos_connections p
                    WHERE p.company_id = p_company_id AND p.status <> 'disconnected')
    UNION ALL
    SELECT 'unbooked_pos_days'
     WHERE p_package_id = 'pos-and-webshop'
       AND EXISTS (SELECT 1 FROM public.pos_sales_days d
                    WHERE d.company_id = p_company_id AND d.status IN ('ready', 'needs_review'))
    UNION ALL
    SELECT 'active_webshop_connection'
     WHERE p_package_id = 'pos-and-webshop'
       AND (EXISTS (SELECT 1 FROM public.woocommerce_connections w WHERE w.company_id = p_company_id AND w.status <> 'revoked')
         OR EXISTS (SELECT 1 FROM public.shopify_connections s WHERE s.company_id = p_company_id AND s.status <> 'revoked')
         OR EXISTS (SELECT 1 FROM public.nyehandel_connections n WHERE n.company_id = p_company_id AND n.status <> 'revoked')
         OR EXISTS (SELECT 1 FROM public.zettle_connections z WHERE z.company_id = p_company_id AND z.status <> 'revoked'))
    UNION ALL
    SELECT 'unbooked_webshop_orders'
     WHERE p_package_id = 'pos-and-webshop'
       AND EXISTS (SELECT 1 FROM public.webshop_orders o
                    WHERE o.company_id = p_company_id AND (o.is_paid OR o.row_type = 'refund')
                      AND o.journal_entry_id IS NULL AND o.invoice_id IS NULL AND o.manually_booked_at IS NULL)
    UNION ALL
    -- Anything else (Bokföring, an unknown id) is never free to switch off.
    SELECT 'not_switchable'
     WHERE p_package_id IS NULL
        OR p_package_id NOT IN ('bank', 'customer-invoices', 'supplier-invoices-and-payments', 'receipts-and-documents',
                                'expenses', 'payroll', 'assets', 'pos-and-webshop')
  ) o;
$$;

NOTIFY pgrst, 'reload schema';
