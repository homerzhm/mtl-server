BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL DateStyle = 'ISO, MDY';

-- The session-local routine is also exercised with synthetic orders in dev.
CREATE OR REPLACE FUNCTION pg_temp.reassign_holiday_roast_blocks(
  dates date[], expected_orders integer, reviewed_fingerprint text
) RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  fixed_blocks constant integer[] := ARRAY[540,660,810,960,1110,1260];
  migration_actor constant text := 'system:migration-026-roast-blocks';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('booking-capacity',0));
  IF expected_orders<=0 OR cardinality(dates)=0 OR
    (SELECT count(*) FROM public.roast_schedule_date r
      JOIN mtl_operations.roast_schedule_snapshot s USING(day)
      WHERE r.day=ANY(dates))<>cardinality(dates) THEN
    RAISE EXCEPTION 'Expected preserved six-block dates are missing';
  END IF;

  CREATE TEMP TABLE holiday_roast_moves AS
  SELECT a.id, a.order_id, a.group_id, a.pickup_day, a.quantity, a.block_minute AS old_block,
    o.scheduled_for, o.status, o.booking_managed,
    (SELECT max(minute) FROM unnest(fixed_blocks) AS minute
      WHERE make_interval(mins=>minute) <=
        (o.scheduled_for AT TIME ZONE 'America/Toronto')::time-time '00:00') AS new_block
  FROM public.order_capacity_allocation a JOIN public.customer_order o ON o.id=a.order_id
  WHERE a.pickup_day=ANY(dates) AND o.status<>'CANCELLED' AND a.block_minute<>ALL(fixed_blocks);

  IF (SELECT count(*) FROM pg_temp.holiday_roast_moves)<>expected_orders OR
    (SELECT count(DISTINCT order_id) FROM pg_temp.holiday_roast_moves)<>expected_orders OR
    (SELECT encode(sha256(convert_to(string_agg(concat_ws('|',id,order_id,group_id,pickup_day::text,old_block,quantity,
      extract(epoch FROM scheduled_for),status),E'\n' ORDER BY id),'UTF8')),'hex')
      FROM pg_temp.holiday_roast_moves) IS DISTINCT FROM reviewed_fingerprint THEN
    RAISE EXCEPTION 'Reviewed roast assignments or pickup times have changed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_temp.holiday_roast_moves m JOIN public.capacity_group g ON g.id=m.group_id
    WHERE m.status<>'CONFIRMED' OR NOT m.booking_managed OR g.archived OR m.new_block IS NULL
      OR m.pickup_day IS DISTINCT FROM (m.scheduled_for AT TIME ZONE 'America/Toronto')::date
      OR ((m.pickup_day+make_interval(mins=>m.new_block)) AT TIME ZONE 'America/Toronto')<=clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'Reviewed roast assignments are no longer eligible';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.order_capacity_allocation a
    JOIN public.customer_order o ON o.id=a.order_id
    JOIN public.capacity_group g ON g.id=a.group_id
    LEFT JOIN pg_temp.holiday_roast_moves m ON m.id=a.id
    WHERE a.pickup_day=ANY(dates) AND o.status<>'CANCELLED'
    GROUP BY a.pickup_day,a.group_id,g.capacity_per_block,coalesce(m.new_block,a.block_minute)
    HAVING sum(a.quantity)>public.effective_block_capacity(a.group_id,a.pickup_day,g.capacity_per_block)
  ) THEN
    RAISE EXCEPTION 'Proposed roast assignments exceed capacity';
  END IF;

  PERFORM o.id FROM public.customer_order o JOIN pg_temp.holiday_roast_moves m ON m.order_id=o.id
    ORDER BY o.id FOR UPDATE OF o;
  INSERT INTO public.native_order_edit_context(backend_pid,transaction_id,order_id)
    SELECT pg_backend_pid(),txid_current(),order_id FROM pg_temp.holiday_roast_moves;
  UPDATE public.order_capacity_allocation a SET block_minute=m.new_block
    FROM pg_temp.holiday_roast_moves m WHERE a.id=m.id;
  UPDATE public.customer_order o SET revision=o.revision+1,updated_at=clock_timestamp()
    FROM pg_temp.holiday_roast_moves m WHERE o.id=m.order_id;
  INSERT INTO public.order_audit_event(id,order_id,action,actor_uid,occurred_at,order_revision,changes)
    SELECT gen_random_uuid(),o.id,'ROAST_BLOCK_ASSIGNED',migration_actor,clock_timestamp(),o.revision,
      jsonb_build_object(
        'before',jsonb_build_object('scheduledFor',o.scheduled_for,'allocations',jsonb_build_array(jsonb_build_object(
          'groupId',m.group_id,'blockMinute',m.old_block,'quantity',m.quantity))),
        'after',jsonb_build_object('scheduledFor',o.scheduled_for,'allocations',jsonb_build_array(jsonb_build_object(
          'groupId',m.group_id,'blockMinute',m.new_block,'quantity',m.quantity))),
        'allocationId',m.id)
    FROM public.customer_order o JOIN pg_temp.holiday_roast_moves m ON m.order_id=o.id;
  DELETE FROM public.native_order_edit_context c USING pg_temp.holiday_roast_moves m
    WHERE c.backend_pid=pg_backend_pid() AND c.transaction_id=txid_current() AND c.order_id=m.order_id;

  DELETE FROM mtl_operations.roast_schedule_snapshot WHERE day=ANY(dates);
  UPDATE public.booking_settings SET revision=revision+1,updated_at=clock_timestamp(),updated_by=migration_actor
    WHERE id='default';
  IF NOT FOUND THEN RAISE EXCEPTION 'Booking settings are missing'; END IF;
  DROP TABLE pg_temp.holiday_roast_moves;
  RETURN expected_orders;
END $$;

-- The managed release verifies the environment row before executing migrations.
-- Dev rehearses the routine with disposable synthetic orders.
SELECT pg_temp.reassign_holiday_roast_blocks(
  ARRAY[DATE '2026-12-24',DATE '2026-12-25',DATE '2026-12-31'],93,
  '041fdbb1996fe5e9284e1b5a376aa172621d1537deb97633bb936769e5986649')
WHERE EXISTS(SELECT 1 FROM mtl_operations.environment WHERE singleton AND project_id='mtl-service-production');

COMMIT;
