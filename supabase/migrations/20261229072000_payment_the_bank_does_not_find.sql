-- pg-test: tests/pg/payment-not-found-at-bank.pg.test.ts
--
-- A payment the bank does not find has probably left all the same.
--
-- A bank can answer "not found" (404) to every read and to the cancel of a
-- payment whose BankID has finished, and still carry the payment out on its
-- day. Nobody at the bank can say which way it goes, and in the cases known the
-- money left. The app met that answer at every door and wrote it only to its
-- log: the payment went on reading as on its way, and a new payment of the same
-- amount to the same payee could be made beside it.
--
-- This migration:
--   1. adds two facts to a bank payment. provider_not_found_at: since when the
--      bank answers that it does not find it. seen_at_bank_at: when a person
--      found it in the online bank. The bank's next answer that says more than
--      that it has received the payment (provider_status_at) ends the first by
--      being newer, and a new "not found" after that asks again; nothing has
--      to be cleared;
--   2. adds the two events that say so: not_found_at_bank, and seen_at_bank
--      with who looked;
--   3. gives the state one home in the database, payments_not_found_at_bank().
--      The application's is isNotFoundAtBank (src/lib/payments/orders/status.ts),
--      and a unit test holds the two together;
--   4. refuses a new payment of the same amount to the same payee while nobody
--      has looked, whatever makes it: a payment order when it is made, when an
--      amount is added to it, when it is sent to be signed and at every BankID
--      after that; an invoice put in a payment file, and that file each time it
--      is fetched; an invoice handed over to a payment provider; the payment
--      file of another salary run, and one made earlier when it is handed out;
--      and the one that pays a period's tax and contributions to the
--      skattekonto. The hint same_payment_not_found_at_bank is how every door
--      names it (a hand-over: the reason in its refusal's own shape);
--   5. dates when a payment stops waiting for its second signature
--      (second_signature_wait_ended_at): given in the online bank, that
--      signature signs the whole signing and is heard of nowhere else;
--   6. replaces resolve_payment_order (same signature), where a person says
--      what the online bank showed. New: at_bank, the payment is there. Changed:
--      not_at_bank for a payment the bank does not find waits until the payment
--      day has passed, and the day after the last signing or bank answer, not
--      two weeks. A bank that cannot be asked keeps the two weeks, and so does
--      one that gives no answer any more about a payment it did not find
--      (no_answer, new). Changed:
--      one awaiting its signature is held back by a second signature only while
--      another payment of its signing still waits for it, one the bank does not
--      find is held back so whatever it awaits itself, and when the others were
--      signed, or stopped waiting for a second signature, is a sign of life too.
--      Changed: paid is also taken for one still awaiting its signature here when
--      the bank does not find it.
--
-- What one payment is to pay (an invoice, a salary, an expense claim) stays
-- covered by its order as before; 4 is about every other payment. No data is
-- changed: a payment is marked the next time the bank answers.

-- The writers of the tables changed below wait at most this long.
SELECT set_config('lock_timeout', '5s', true);

-- ---------------------------------------------------------------------------
-- 1. What the bank answered, and what a person saw
-- ---------------------------------------------------------------------------
ALTER TABLE public.payment_orders
  ADD COLUMN IF NOT EXISTS provider_not_found_at timestamptz,
  ADD COLUMN IF NOT EXISTS seen_at_bank_at timestamptz,
  ADD COLUMN IF NOT EXISTS second_signature_wait_ended_at timestamptz;

COMMENT ON COLUMN public.payment_orders.provider_not_found_at IS
  'When the bank first answered that it does not find the payment, since it last answered about it (provider_status_at). Later than that: the bank does not find it, and the money has probably left all the same (payments_not_found_at_bank). That it has received the payment is then no answer about it.';
COMMENT ON COLUMN public.payment_orders.seen_at_bank_at IS
  'When a person last said that the payment the bank does not find is there in the online bank (resolve_payment_order, at_bank). Who: the seen_at_bank event.';
COMMENT ON COLUMN public.payment_orders.second_signature_wait_ended_at IS
  'When the payment last stopped waiting for its second signature, as far as the bank says: accepted, paid, ended or not found any more (date_end_of_second_signature_wait). That signature may have been given right before, and it signs every payment of the signing.';

-- ---------------------------------------------------------------------------
-- 2. Two more events on a payment order
-- ---------------------------------------------------------------------------
-- The list is the CHECK on payment_order_events.event_type (newest:
-- 20261224063700); this widens it by two values and changes nothing else. One
-- statement, so the old check is never dropped without the new one.
ALTER TABLE public.payment_order_events
  DROP CONSTRAINT IF EXISTS payment_order_events_event_type_check,
  ADD CONSTRAINT payment_order_events_event_type_check CHECK (event_type IN (
    'created', 'edited', 'approved', 'unapproved', 'submitted',
    'signing_started', 'status_changed', 'cancel_requested',
    'cancelled', 'matched', 'unmatched', 'error',
    'outcome_unknown', 'provider_cancelled', 'released', 'rebatched',
    'invoice_closed', 'recreated_after_expired_signing', 'claims_released',
    'earlier_pay_answered', 'not_found_at_bank', 'seen_at_bank')) NOT VALID;
ALTER TABLE public.payment_order_events
  VALIDATE CONSTRAINT payment_order_events_event_type_check;

-- ---------------------------------------------------------------------------
-- 3. payments_not_found_at_bank(): the one definition in the database
-- ---------------------------------------------------------------------------
-- The company's payments the bank was given and does not find, with what tells
-- another payment from the same one: the amount and the payee, by account and by
-- name. seen: a person has found it in the online bank since. Called only by the
-- functions below, so nobody is granted it.
CREATE OR REPLACE FUNCTION public.payments_not_found_at_bank(p_company_id uuid)
RETURNS TABLE (order_id uuid, employee_id uuid, amount numeric, currency text, payee_key text, payee_name text, seen boolean)
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT po.id, po.employee_id, po.amount, po.currency,
         public.payment_order_payee_key(po.payee_type, po.payee_bankgiro, po.payee_plusgiro, po.payee_clearing, po.payee_account, po.payee_iban),
         nullif(lower(btrim(po.payee_name)), ''),
         coalesce(po.seen_at_bank_at >= po.provider_not_found_at, false)
    FROM public.payment_orders po
   WHERE po.company_id = p_company_id
     AND po.status IN ('submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted')
     AND po.provider_payment_id IS NOT NULL
     AND po.provider_not_found_at > coalesce(po.provider_status_at, '-infinity')
$$;

COMMENT ON FUNCTION public.payments_not_found_at_bank(uuid) IS
  'The payments of a company that its bank was given and now answers it does not find: the money has probably left all the same. Mirrors isNotFoundAtBank and seenAtBankAt in src/lib/payments/orders/status.ts.';

REVOKE ALL ON FUNCTION public.payments_not_found_at_bank(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. No new payment like one nobody has looked for
-- ---------------------------------------------------------------------------
-- Like it: the same amount in the same currency to the same payee, known by the
-- account, by the name (a payee can have two accounts) or, of a salary, by the
-- employee. The same amount alone would hold two employees with one net pay up
-- for each other. The one definition, asked by everything below. The payment
-- comes as jsonb, so one body serves an order, a line of a payment file (no
-- currency, always SEK, and no IBAN) and what no table holds: an employee of a
-- salary file, the tax of a declaration. The payment itself is never like
-- itself. Without amounts any amount is like it: for what pays amounts that are
-- not known. Called only by the functions below, so nobody is granted it.
CREATE OR REPLACE FUNCTION public.is_like_payment_not_found_at_bank(p_company_id uuid, p_payment jsonb, p_amounts numeric[])
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.payments_not_found_at_bank(p_company_id) n
     WHERE NOT n.seen
       AND n.order_id IS DISTINCT FROM (p_payment ->> 'id')::uuid
       AND (p_amounts IS NULL OR n.amount = ANY (p_amounts))
       AND n.currency = coalesce(p_payment ->> 'currency', 'SEK')
       AND (n.payee_key = public.payment_order_payee_key(
              p_payment ->> 'payee_type', p_payment ->> 'payee_bankgiro', p_payment ->> 'payee_plusgiro',
              p_payment ->> 'payee_clearing', p_payment ->> 'payee_account', p_payment ->> 'payee_iban')
            OR n.payee_name = lower(btrim(p_payment ->> 'payee_name'))
            OR n.employee_id = (p_payment ->> 'employee_id')::uuid))
$$;

COMMENT ON FUNCTION public.is_like_payment_not_found_at_bank(uuid, jsonb, numeric[]) IS
  'Whether a payment is of the same amount and to the same payee as one the bank does not find and nobody has looked for in the online bank (payments_not_found_at_bank): made or signed now, it may pay twice.';

REVOKE ALL ON FUNCTION public.is_like_payment_not_found_at_bank(uuid, jsonb, numeric[]) FROM PUBLIC, anon, authenticated, service_role;

-- An unsigned payment that grows (create_skattekonto_payment_order adds to the
-- day's) may pay again what it paid before, what is added to it, or its sum.
--
-- SECURITY DEFINER, as the other refusals below: it calls what nobody is
-- granted. It writes nothing and says nothing about the other payment but that
-- there is one.
CREATE OR REPLACE FUNCTION public.refuse_payment_like_one_not_found_at_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_amounts numeric[] := ARRAY[NEW.amount];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_amounts := v_amounts || OLD.amount || (NEW.amount - OLD.amount);
  END IF;
  IF public.is_like_payment_not_found_at_bank(NEW.company_id, to_jsonb(NEW), v_amounts) THEN
    RAISE EXCEPTION 'the bank does not find a payment of the same amount to the same payee, and it has probably left the account: nobody has looked for it in the online bank yet'
      USING ERRCODE = 'check_violation',
            HINT = 'same_payment_not_found_at_bank';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_payment_like_one_not_found_at_bank() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_payment_like_one_not_found_at_bank
  BEFORE INSERT ON public.payment_orders
  FOR EACH ROW EXECUTE FUNCTION public.refuse_payment_like_one_not_found_at_bank();
-- One that was made before the bank lost the other is stopped when it is sent to
-- be signed, and an amount when it is added to one.
CREATE TRIGGER refuse_changed_payment_like_one_not_found_at_bank
  BEFORE UPDATE OF status, amount ON public.payment_orders
  FOR EACH ROW
  WHEN ((OLD.status = 'approved' AND NEW.status = 'submitted') OR NEW.amount > OLD.amount)
  EXECUTE FUNCTION public.refuse_payment_like_one_not_found_at_bank();
CREATE TRIGGER refuse_payment_like_one_not_found_at_bank
  BEFORE INSERT ON public.supplier_payment_batch_items
  FOR EACH ROW EXECUTE FUNCTION public.refuse_payment_like_one_not_found_at_bank();

-- One that already waited unsigned at the bank when the bank lost the other is
-- not written again before its next BankID (Signera igen, Kontrasignera), which
-- is what lets its money leave. So the server asks right before every BankID,
-- with the payments it would sign.
CREATE OR REPLACE FUNCTION public.payment_orders_like_one_not_found_at_bank(p_company_id uuid, p_order_ids uuid[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.payment_orders po
     WHERE po.company_id = p_company_id
       AND po.id = ANY (p_order_ids)
       AND public.is_like_payment_not_found_at_bank(p_company_id, to_jsonb(po), ARRAY[po.amount]))
$$;

COMMENT ON FUNCTION public.payment_orders_like_one_not_found_at_bank(uuid, uuid[]) IS
  'Whether one of the payments may pay the same as one the bank does not find (is_like_payment_not_found_at_bank). Asked by the server right before a BankID signs them (src/lib/payments/orders/signing.ts).';

REVOKE ALL ON FUNCTION public.payment_orders_like_one_not_found_at_bank(uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.payment_orders_like_one_not_found_at_bank(uuid, uuid[]) TO service_role;

-- A payment file of supplier invoices is made from its lines each time it is
-- fetched, and stamped with it. One whose lines were written before the bank lost
-- the other is stopped there.
CREATE OR REPLACE FUNCTION public.refuse_supplier_payment_file_like_not_found_at_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.supplier_payment_batch_items i
     WHERE i.batch_id = NEW.id
       AND i.company_id = NEW.company_id
       AND public.is_like_payment_not_found_at_bank(NEW.company_id, to_jsonb(i), ARRAY[i.amount])) THEN
    RAISE EXCEPTION 'the bank does not find a payment of the same amount to a payee of payment file %, and it has probably left the account: nobody has looked for it in the online bank yet', NEW.id
      USING ERRCODE = 'check_violation',
            HINT = 'same_payment_not_found_at_bank';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_supplier_payment_file_like_not_found_at_bank() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_supplier_payment_file_like_not_found_at_bank
  BEFORE UPDATE OF file_generated_at ON public.supplier_payment_batches
  FOR EACH ROW
  WHEN (NEW.file_generated_at IS DISTINCT FROM OLD.file_generated_at AND NEW.file_generated_at IS NOT NULL)
  EXECUTE FUNCTION public.refuse_supplier_payment_file_like_not_found_at_bank();

-- A supplier invoice handed over to a payment provider is paid there, to the
-- payee and with the amount that are kept on the hand-over as they are sent.
-- Named after guard_supplier_invoice_handoff_insert, so that one has locked the
-- invoice first; the refusal has its shape, which the application reads.
CREATE OR REPLACE FUNCTION public.refuse_handoff_like_payment_not_found_at_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_payee jsonb := NEW.request -> 'payee';
BEGIN
  IF public.is_like_payment_not_found_at_bank(
       NEW.company_id,
       jsonb_build_object('payee_type', v_payee ->> 'type',
                          'payee_bankgiro', v_payee ->> 'bankgiro',
                          'payee_plusgiro', v_payee ->> 'plusgiro',
                          'payee_clearing', v_payee ->> 'clearing',
                          'payee_account', v_payee ->> 'account',
                          'payee_iban', v_payee ->> 'iban',
                          'payee_name', NEW.request -> 'supplier' ->> 'name',
                          'currency', NEW.currency),
       ARRAY[NEW.amount]) THEN
    RAISE EXCEPTION 'SI_HANDOFF_REFUSED'
      USING ERRCODE = 'check_violation',
            DETAIL = jsonb_build_object('reason', 'same_payment_not_found_at_bank', 'supplier_invoice_id', NEW.supplier_invoice_id)::text;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_handoff_like_payment_not_found_at_bank() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_handoff_like_payment_not_found_at_bank
  BEFORE INSERT ON public.supplier_invoice_provider_handoffs
  FOR EACH ROW EXECUTE FUNCTION public.refuse_handoff_like_payment_not_found_at_bank();

-- A salary run is paid to its employees, each with what is left to pay them,
-- worked out only when there is a payment to compare with. A payment file of the
-- run a payment is in is refused already
-- (refuse_salary_payment_file_in_bank_payment); this is about another run's. A
-- file made before the bank lost the payment can be fetched again as it was:
-- that writes nothing, so the server asks before it hands the file out. It may
-- pay other amounts than the run would today, so then any payment the bank does
-- not find to one of the run's employees is like it.
CREATE OR REPLACE FUNCTION public.salary_run_like_one_not_found_at_bank(p_company_id uuid, p_salary_run_id uuid, p_made_earlier boolean DEFAULT false)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.payments_not_found_at_bank(p_company_id) n WHERE NOT n.seen) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM public.salary_run_payable_amounts(p_company_id, p_salary_run_id) pa
      JOIN public.employees e ON e.id = pa.employee_id AND e.company_id = p_company_id
     WHERE public.is_like_payment_not_found_at_bank(
             p_company_id,
             jsonb_build_object('employee_id', e.id,
                                'payee_name', coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, ''),
                                'payee_type', 'bank_account',
                                'payee_clearing', e.clearing_number,
                                'payee_account', e.bank_account_number),
             CASE WHEN NOT p_made_earlier THEN ARRAY[pa.payable] END));
END;
$$;

COMMENT ON FUNCTION public.salary_run_like_one_not_found_at_bank(uuid, uuid, boolean) IS
  'Whether a salary run, paid now, may pay an employee the same as a payment the bank does not find (is_like_payment_not_found_at_bank). Asked when a payment file of the run is made, and by the server before it hands out one made earlier (p_made_earlier), which may pay other amounts: then of any amount.';

REVOKE ALL ON FUNCTION public.salary_run_like_one_not_found_at_bank(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.salary_run_like_one_not_found_at_bank(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.refuse_salary_payment_file_like_not_found_at_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF public.salary_run_like_one_not_found_at_bank(NEW.company_id, NEW.salary_run_id) THEN
    RAISE EXCEPTION 'the bank does not find a payment of the same amount to an employee of salary run %, and it has probably left the account: nobody has looked for it in the online bank yet', NEW.salary_run_id
      USING ERRCODE = 'check_violation',
            HINT = 'same_payment_not_found_at_bank';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_salary_payment_file_like_not_found_at_bank() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_salary_payment_file_like_not_found_at_bank
  BEFORE INSERT ON public.salary_payment_files
  FOR EACH ROW EXECUTE FUNCTION public.refuse_salary_payment_file_like_not_found_at_bank();

-- The payment file of a period's tax and contributions is kept nowhere: its
-- declaration is stamped with it. It pays the declaration's sum to
-- Skatteverket's bankgiro, as a bank payment to the skattekonto does.
CREATE OR REPLACE FUNCTION public.refuse_tax_payment_file_like_not_found_at_bank()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF public.is_like_payment_not_found_at_bank(
       NEW.company_id,
       jsonb_build_object('payee_type', 'bankgiro', 'payee_bankgiro', '50501055'),
       ARRAY[round((NEW.total_tax + NEW.total_avgifter)::numeric, 2)]) THEN
    RAISE EXCEPTION 'the bank does not find a payment of the same amount to the skattekonto, and it has probably left the account: nobody has looked for it in the online bank yet'
      USING ERRCODE = 'check_violation',
            HINT = 'same_payment_not_found_at_bank';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.refuse_tax_payment_file_like_not_found_at_bank() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER refuse_tax_payment_file_like_not_found_at_bank
  BEFORE UPDATE OF tax_payment_file_generated_at ON public.agi_declarations
  FOR EACH ROW
  WHEN (NEW.tax_payment_file_generated_at IS DISTINCT FROM OLD.tax_payment_file_generated_at
        AND NEW.tax_payment_file_generated_at IS NOT NULL)
  EXECUTE FUNCTION public.refuse_tax_payment_file_like_not_found_at_bank();

-- ---------------------------------------------------------------------------
-- 5. When a payment stops waiting for its second signature
-- ---------------------------------------------------------------------------
-- A second signature signs the whole signing. Given in the online bank it is
-- heard of nowhere but on the payments that waited for it: the bank accepts one,
-- pays it, ends it or does not find it any more, and whichever it was, the
-- signature may have been given right before. The wait before another payment of
-- the signing is let go (6) counts from then. Written here, so that everything
-- that writes what became of a payment writes this too. A person who lets go of
-- one the bank does not find says nothing about a signature.
CREATE OR REPLACE FUNCTION public.date_end_of_second_signature_wait()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $$
BEGIN
  NEW.second_signature_wait_ended_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.date_end_of_second_signature_wait() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER date_end_of_second_signature_wait
  BEFORE UPDATE OF status, provider_not_found_at ON public.payment_orders
  FOR EACH ROW
  WHEN (OLD.status = 'awaiting_second_signer'
        AND (NEW.provider_not_found_at IS DISTINCT FROM OLD.provider_not_found_at
             OR NEW.status IN ('accepted', 'executed')
             OR (NEW.status <> 'awaiting_second_signer' AND upper(coalesce(NEW.provider_status, '')) IN ('CANC', 'RJCT'))))
  EXECUTE FUNCTION public.date_end_of_second_signature_wait();

-- ---------------------------------------------------------------------------
-- 6. resolve_payment_order(): what the online bank showed
-- ---------------------------------------------------------------------------
-- Copied from its newest body (20261223130500) with the changes the header
-- names. Why the wait of a payment the bank does not find is the payment day and
-- a day: before the payment day the online bank may show nothing of a payment
-- that will leave, and two weeks keeps a salary from an employee who was not
-- paid. Signed late, a payment leaves on the bank day after its signing, so the
-- last sign of life counts too. The application counts the same days in bank
-- days and is never less strict; what this refuses is what came after its count.
-- The lifecycle trigger is unchanged: it takes the event written here, whatever
-- the wait was (its own message still names the two weeks).
CREATE OR REPLACE FUNCTION public.resolve_payment_order(
  p_company_id                  uuid,
  p_order_id                    uuid,
  p_resolution                  text,
  p_user_id                     uuid,
  p_bank_answer                 text DEFAULT NULL,
  p_supplier_invoice_payment_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_jwt_role    text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', '');
  v_actor       uuid := p_user_id;
  v_caller_role text;
  v_order       public.payment_orders%ROWTYPE;
  v_payment     public.supplier_invoice_payments%ROWTYPE;
  v_not_found   boolean;
  v_answer      text;
  v_signing_at  timestamptz;
  v_recent_at   timestamptz;
  v_today       date;
  v_wait        int;
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'unauthorized: payment orders are resolved through the server only' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'unauthorized: no actor' USING ERRCODE = '42501';
  END IF;
  SELECT cm.role INTO v_caller_role
    FROM public.company_members cm
   WHERE cm.company_id = p_company_id AND cm.user_id = v_actor;
  IF v_caller_role IS NULL OR v_caller_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'unauthorized: caller has no write role in company %', p_company_id
      USING ERRCODE = '42501';
  END IF;
  IF p_resolution IS NULL OR p_resolution NOT IN ('not_at_bank', 'at_bank', 'paid')
     OR (p_resolution = 'paid' AND p_supplier_invoice_payment_id IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'invalid_payload', 'details', 'resolution not_at_bank, at_bank, or paid with a payment row');
  END IF;

  -- The invoice before the order (the claim's lock order).
  PERFORM si.id
     FROM public.supplier_invoices si
    WHERE si.company_id = p_company_id
      AND si.id = (SELECT po.supplier_invoice_id FROM public.payment_orders po
                    WHERE po.id = p_order_id AND po.company_id = p_company_id)
      FOR UPDATE;
  -- Then its signing, before the order, as a claim and a resign take them:
  -- a status sync moving the signing to a second signer finishes before the
  -- signing is read below.
  PERFORM b.id
     FROM public.payment_order_batches b
    WHERE b.company_id = p_company_id
      AND b.id = (SELECT po.batch_id FROM public.payment_orders po
                   WHERE po.id = p_order_id AND po.company_id = p_company_id)
      FOR UPDATE;
  SELECT * INTO v_order
    FROM public.payment_orders po
   WHERE po.id = p_order_id AND po.company_id = p_company_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_found', 'details', p_order_id);
  END IF;
  v_not_found := EXISTS (SELECT 1 FROM public.payments_not_found_at_bank(p_company_id) n WHERE n.order_id = p_order_id);

  -- The person found it in the online bank. The order stays as it is and still
  -- covers what it pays: the bank carries the payment out. What ends is that
  -- somebody has to look before another payment of the amount is made (section 4).
  IF p_resolution = 'at_bank' THEN
    IF NOT v_not_found THEN
      RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                'details', jsonb_build_object('status', v_order.status, 'not_found_at_bank', false));
    END IF;
    UPDATE public.payment_orders
       SET seen_at_bank_at = greatest(now(), v_order.provider_not_found_at)
     WHERE id = p_order_id;
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, 'seen_at_bank', v_actor,
       jsonb_build_object('by', 'person', 'provider_payment_id', v_order.provider_payment_id,
                          'not_found_at', v_order.provider_not_found_at));
    RETURN jsonb_build_object('ok', true, 'status', v_order.status);
  END IF;

  IF p_resolution = 'not_at_bank' THEN
    IF v_order.status = 'submitted' AND v_order.provider_payment_id IS NULL AND v_order.outcome_unknown_at IS NOT NULL THEN
      v_answer := 'outcome_unknown';
    ELSIF v_order.provider_payment_id IS NOT NULL
          AND v_order.status IN ('submitted', 'awaiting_signature', 'awaiting_second_signer', 'accepted')
          AND (p_bank_answer IN ('not_found', 'no_provider') OR (p_bank_answer = 'no_answer' AND v_not_found)) THEN
      -- Its signing and the bank's last answer as they stand now, not as the
      -- caller read them: a signing made, a BankID started or a bank answer
      -- lately may still mean the payment is signed and on its way out. A bank
      -- that cannot be asked or gives no answer: within two weeks
      -- (UNANSWERED_READ_STOP_DAYS). One that was asked and does not find it:
      -- within a day, and the payment day itself has to have passed. Counted by
      -- the Stockholm day, as the caller counts, so this refuses only what came
      -- after the caller's count.
      -- The signing was locked above, before the order. A second signature
      -- given in the online bank shows here only on the signing's payments, as
      -- when they were signed or stopped waiting for it (5). When one known to
      -- be signed was paid is no sign of it: each is paid on its own day, and
      -- the day a person was told to look would move with every one.
      SELECT greatest(b.created_at, b.signing_started_at,
                      (SELECT max(greatest(o.signed_at, o.second_signature_wait_ended_at)) FROM public.payment_orders o
                        WHERE o.company_id = p_company_id AND o.batch_id = b.id AND o.id <> p_order_id))
        INTO v_signing_at
        FROM public.payment_order_batches b
       WHERE b.id = v_order.batch_id AND b.company_id = p_company_id;
      -- While another payment of its signing awaits a second signer: that
      -- signature, begun at any time, may sign this one with the rest of the
      -- basket, whether it has its first here or not. One accepted has both.
      -- Not the signing's own status: it goes on awaiting the second signer
      -- for this payment alone when the bank does not find it, and nothing
      -- would ever end it. Nor another the bank does not find, unless this one
      -- awaits its first: the two would hold each other for good
      -- (mayStillBeSignedWith in the application is the same rule).
      IF EXISTS (
        SELECT 1 FROM public.payment_orders o
         WHERE o.company_id = p_company_id AND o.batch_id = v_order.batch_id
           AND o.id <> p_order_id AND o.status = 'awaiting_second_signer'
           AND (v_order.status = 'awaiting_signature'
                OR (p_bank_answer <> 'no_provider' AND v_order.status <> 'accepted'
                    AND NOT EXISTS (SELECT 1 FROM public.payments_not_found_at_bank(p_company_id) n WHERE n.order_id = o.id)))) THEN
        RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                  'details', jsonb_build_object('status', v_order.status, 'signing_status', 'awaiting_second_signer'));
      END IF;
      v_today := (now() AT TIME ZONE 'Europe/Stockholm')::date;
      IF p_bank_answer <> 'no_provider' AND v_order.requested_execution_date >= v_today THEN
        RETURN jsonb_build_object('ok', false, 'code', 'payment_day_ahead',
                                  'details', jsonb_build_object('status', v_order.status, 'payment_day', v_order.requested_execution_date));
      END IF;
      v_wait := CASE p_bank_answer WHEN 'not_found' THEN 2 ELSE 15 END;
      v_recent_at := greatest(v_signing_at, v_order.provider_status_at, v_order.second_signature_wait_ended_at);
      IF (v_recent_at AT TIME ZONE 'Europe/Stockholm')::date > v_today - v_wait THEN
        RETURN jsonb_build_object('ok', false,
                                  'code', CASE WHEN (v_signing_at AT TIME ZONE 'Europe/Stockholm')::date > v_today - v_wait
                                               THEN 'signing_recent' ELSE 'bank_answer_recent' END,
                                  'details', jsonb_build_object('status', v_order.status, 'at', v_recent_at));
      END IF;
      v_answer := p_bank_answer;
    ELSE
      RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                                'details', jsonb_build_object('status', v_order.status,
                                                              'has_payment_id', v_order.provider_payment_id IS NOT NULL,
                                                              'outcome_unknown', v_order.outcome_unknown_at IS NOT NULL));
    END IF;
    -- The event before the move: the lifecycle trigger ends a signed payment
    -- on the bank's answer, or on this event of it.
    INSERT INTO public.payment_order_events
      (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
    VALUES
      (p_company_id, p_order_id, 'cancelled', v_order.status, 'cancelled', v_actor,
       jsonb_strip_nulls(jsonb_build_object('resolution', 'not_at_bank', 'by', 'person', 'bank_answer', v_answer,
                                            'provider_payment_id', v_order.provider_payment_id)));
    UPDATE public.payment_orders
       SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor, outcome_unknown_at = NULL
     WHERE id = p_order_id;
    RETURN jsonb_build_object('ok', true, 'status', 'cancelled');
  END IF;

  -- 'paid'. One the bank does not find is often signed and still awaiting its
  -- signature here, since the bank never said that it was signed.
  IF NOT ((v_order.status = 'submitted' AND (v_order.provider_payment_id IS NOT NULL OR v_order.outcome_unknown_at IS NOT NULL))
          OR v_order.status IN ('awaiting_second_signer', 'accepted')
          OR (v_order.status = 'awaiting_signature' AND v_not_found)
          OR (v_order.status = 'executed' AND v_order.supplier_invoice_payment_id IS NULL)) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'not_resolvable',
                              'details', jsonb_build_object('status', v_order.status,
                                                            'has_payment_id', v_order.provider_payment_id IS NOT NULL,
                                                            'outcome_unknown', v_order.outcome_unknown_at IS NOT NULL));
  END IF;
  SELECT * INTO v_payment
    FROM public.supplier_invoice_payments p
   WHERE p.id = p_supplier_invoice_payment_id AND p.company_id = p_company_id;
  IF NOT FOUND OR v_payment.supplier_invoice_id IS DISTINCT FROM v_order.supplier_invoice_id THEN
    RETURN jsonb_build_object('ok', false, 'code', 'payment_not_found', 'details', p_supplier_invoice_payment_id);
  END IF;
  IF abs(v_payment.amount - v_order.amount) > 0.01
     OR EXISTS (SELECT 1 FROM public.payment_orders po WHERE po.supplier_invoice_payment_id = v_payment.id) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'payment_mismatch', 'details', p_supplier_invoice_payment_id);
  END IF;

  UPDATE public.payment_orders
     SET status = 'executed',
         executed_at = coalesce(executed_at, now()),
         outcome_unknown_at = NULL,
         supplier_invoice_payment_id = v_payment.id,
         matched_transaction_id = v_payment.transaction_id,
         matched_at = now()
   WHERE id = p_order_id;
  INSERT INTO public.payment_order_events
    (company_id, payment_order_id, event_type, from_status, to_status, actor_user_id, detail)
  VALUES
    (p_company_id, p_order_id, 'matched', v_order.status, 'executed', v_actor,
     jsonb_build_object('supplier_invoice_payment_id', v_payment.id, 'transaction_id', v_payment.transaction_id,
                        'by', 'person', 'resolution', 'paid'));
  RETURN jsonb_build_object('ok', true, 'status', 'executed');
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_payment_order(uuid, uuid, text, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_payment_order(uuid, uuid, text, uuid, text, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
