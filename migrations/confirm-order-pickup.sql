-- Allow the native pickup action to settle a balance and complete an active order.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.native_order_pickup_context (
  backend_pid integer NOT NULL,
  transaction_id bigint NOT NULL,
  order_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  PRIMARY KEY (backend_pid, transaction_id, order_id)
);
REVOKE ALL ON public.native_order_pickup_context FROM PUBLIC;
DO $$
DECLARE role_name name;
BEGIN
  FOR role_name IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'firebasereader_%' OR rolname LIKE 'firebasewriter_%'
  LOOP
    EXECUTE format('REVOKE ALL ON public.native_order_pickup_context FROM %I', role_name);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.guard_native_order_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE total integer;
BEGIN
  IF OLD.booking_managed AND NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'PAID' THEN
      IF OLD.status <> 'CONFIRMED' THEN RAISE EXCEPTION 'ORDER_LOCKED'; END IF;
      total := COALESCE(OLD.final_total_cents, OLD.subtotal_cents - OLD.discount_cents);
      IF NEW.final_total_cents IS DISTINCT FROM total THEN RAISE EXCEPTION 'ORDER_TOTAL_REVIEW'; END IF;
    ELSIF NEW.status = 'COMPLETED' AND OLD.status <> 'PAID' AND NOT (
      OLD.status = 'CONFIRMED' AND EXISTS (
        SELECT 1 FROM public.native_order_pickup_context
        WHERE backend_pid = pg_backend_pid() AND transaction_id = txid_current() AND order_id = OLD.id
      )
    ) THEN
      RAISE EXCEPTION 'ORDER_NOT_PAID';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.guard_native_payment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE parent public.customer_order;
BEGIN
  SELECT * INTO parent FROM public.customer_order WHERE id = NEW.order_id FOR UPDATE;
  IF parent.booking_managed AND parent.status <> 'CONFIRMED' AND NOT (
    parent.status = 'PAID' AND NEW.method = 'CASH' AND NEW.status = 'SUCCEEDED' AND EXISTS (
      SELECT 1 FROM public.native_order_pickup_context
      WHERE backend_pid = pg_backend_pid() AND transaction_id = txid_current()
        AND order_id = NEW.order_id AND receipt_id = NEW.id
    )
  ) THEN
    RAISE EXCEPTION 'ORDER_LOCKED';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.apply_native_order_pickup(
  target uuid, expected_revision integer, receipt_id uuid, reviewed_cash integer
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE parent public.customer_order; total integer; net_paid numeric;
BEGIN
  IF target IS NULL OR expected_revision IS NULL OR receipt_id IS NULL OR
    reviewed_cash IS NULL OR reviewed_cash < 0 OR expected_revision >= 2147483647
  THEN RAISE EXCEPTION 'ORDER_PICKUP_AMOUNT'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('booking-capacity', 0));
  SELECT * INTO parent FROM public.customer_order WHERE id = target FOR UPDATE;
  IF NOT FOUND OR parent.revision <> expected_revision THEN RAISE EXCEPTION 'ORDER_CONFLICT'; END IF;
  IF parent.status NOT IN ('CONFIRMED', 'PAID') THEN RAISE EXCEPTION 'ORDER_LOCKED'; END IF;

  total := COALESCE(parent.final_total_cents, parent.subtotal_cents - parent.discount_cents);
  SELECT COALESCE((SELECT sum(p.amount_cents) FROM public.payment p
    WHERE p.order_id = target AND p.status = 'SUCCEEDED'), 0)::numeric
    - COALESCE((SELECT sum(r.amount_cents) FROM public.refund r JOIN public.payment p ON p.id = r.payment_id
    WHERE p.order_id = target AND r.status = 'SUCCEEDED'), 0)::numeric
    INTO net_paid;
  IF reviewed_cash <> greatest(total - net_paid, 0) THEN RAISE EXCEPTION 'ORDER_CONFLICT'; END IF;

  INSERT INTO public.native_order_pickup_context VALUES (pg_backend_pid(), txid_current(), target, receipt_id);
  -- Advance the parent revision before writing the receipt.
  UPDATE public.customer_order SET revision = expected_revision + 1, updated_at = now() WHERE id = target;
  IF reviewed_cash > 0 THEN
    INSERT INTO public.payment (id, order_id, amount_cents, method, status, received_at, created_at)
      VALUES (receipt_id, target, reviewed_cash, 'CASH', 'SUCCEEDED', now(), now());
  END IF;
  UPDATE public.customer_order SET status = 'COMPLETED', final_total_cents = total, completed_at = now()
    WHERE id = target;
  DELETE FROM public.native_order_pickup_context
    WHERE backend_pid = pg_backend_pid() AND transaction_id = txid_current() AND order_id = target;
END $$;

REVOKE ALL ON FUNCTION public.apply_native_order_pickup(uuid,integer,uuid,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_native_order_status(), public.guard_native_payment() FROM PUBLIC;
COMMIT;
