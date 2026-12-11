BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtextextended('booking-capacity',0));

CREATE OR REPLACE FUNCTION public.effective_roast_blocks(regular_minutes integer[], pickup_day date) RETURNS integer[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN EXISTS(SELECT 1 FROM public.roast_schedule_date r WHERE r.day=pickup_day)
    THEN ARRAY[540,660,810,960,1110,1260]
    ELSE regular_minutes END
$$;

CREATE OR REPLACE FUNCTION public.guard_roast_schedule_date() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target date := CASE WHEN TG_OP='INSERT' THEN NEW.day ELSE OLD.day END;
BEGIN
  IF TG_OP='UPDATE' OR NOT isfinite(target) OR target<(clock_timestamp() AT TIME ZONE 'America/Toronto')::date THEN
    RAISE EXCEPTION 'BOOKING_CONFIGURATION_INVALID';
  END IF;
  IF EXISTS(
    SELECT 1 FROM order_capacity_allocation a
    JOIN customer_order o ON o.id=a.order_id
    JOIN booking_settings s ON s.id='default'
    WHERE a.pickup_day=target AND o.status<>'CANCELLED'
      AND NOT (a.block_minute=ANY(public.effective_roast_blocks(s.block_minutes,target)))
  ) THEN
    RAISE EXCEPTION 'BOOKING_BLOCK_IN_USE';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER roast_schedule_date_guard ON public.roast_schedule_date;
CREATE TRIGGER roast_schedule_date_guard AFTER INSERT OR UPDATE OR DELETE ON public.roast_schedule_date
  FOR EACH ROW EXECUTE FUNCTION public.guard_roast_schedule_date();

-- The booking settings guard rejects any upcoming allocation displaced by the new schedule.
UPDATE public.booking_settings
SET revision=revision+1, updated_at=clock_timestamp()
WHERE id='default' AND EXISTS (
  SELECT 1 FROM public.roast_schedule_date
  WHERE day>=(clock_timestamp() AT TIME ZONE 'America/Toronto')::date
);

COMMIT;
