BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtextextended('booking-capacity',0));

CREATE TABLE IF NOT EXISTS mtl_operations.roast_schedule_snapshot (
  day date PRIMARY KEY CHECK (isfinite(day)),
  block_minutes integer[] NOT NULL CHECK (cardinality(block_minutes) > 0)
);
REVOKE ALL ON mtl_operations.roast_schedule_snapshot FROM PUBLIC;
DO $$
DECLARE role_name text;
BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles
    WHERE rolname LIKE 'firebasereader_%' OR rolname LIKE 'firebasewriter_%'
  LOOP
    EXECUTE format('REVOKE ALL ON mtl_operations.roast_schedule_snapshot FROM %I', role_name);
  END LOOP;
END
$$;

-- Preserve the full previous schedule for each upcoming date with a displaced
-- booking. A later cancellation must not switch that date's schedule.
INSERT INTO mtl_operations.roast_schedule_snapshot(day, block_minutes)
SELECT r.day, ARRAY(SELECT DISTINCT minute FROM unnest(s.block_minutes || ARRAY[540,1260]) minute ORDER BY minute)
FROM public.roast_schedule_date r
CROSS JOIN public.booking_settings s
WHERE s.id='default' AND r.day >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Toronto')::date
  AND EXISTS (
    SELECT 1 FROM public.order_capacity_allocation a
    JOIN public.customer_order o ON o.id=a.order_id
    WHERE a.pickup_day=r.day AND o.status<>'CANCELLED'
      AND a.block_minute <> ALL(ARRAY[540,660,810,960,1110,1260])
  )
ON CONFLICT (day) DO NOTHING;

CREATE OR REPLACE FUNCTION public.effective_roast_blocks(regular_minutes integer[], pickup_day date) RETURNS integer[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT CASE WHEN EXISTS(SELECT 1 FROM public.roast_schedule_date r WHERE r.day=pickup_day)
    THEN COALESCE(
      (SELECT s.block_minutes FROM mtl_operations.roast_schedule_snapshot s WHERE s.day=pickup_day),
      ARRAY[540,660,810,960,1110,1260])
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

-- Bump the revision and let the existing guard verify every upcoming allocation
-- against the final schedules before the release runner records the migration.
UPDATE public.booking_settings
SET revision=revision+1, updated_at=clock_timestamp()
WHERE id='default' AND EXISTS (
  SELECT 1 FROM public.roast_schedule_date
  WHERE day >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Toronto')::date
);

COMMIT;
