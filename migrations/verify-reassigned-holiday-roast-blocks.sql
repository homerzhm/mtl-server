SELECT NOT EXISTS (
  SELECT 1 FROM mtl_operations.environment WHERE singleton AND project_id='mtl-service-production'
) OR (
  (SELECT count(*) FROM public.order_audit_event e WHERE e.actor_uid='system:migration-026-roast-blocks')=93
  AND NOT EXISTS (
    SELECT 1 FROM public.order_audit_event e JOIN public.customer_order o ON o.id=e.order_id
    LEFT JOIN public.order_capacity_allocation a ON a.id=(e.changes->>'allocationId')::uuid AND a.order_id=o.id
    WHERE e.actor_uid='system:migration-026-roast-blocks' AND (
      a.id IS NULL OR o.scheduled_for IS DISTINCT FROM (e.changes->'before'->>'scheduledFor')::timestamptz
      OR a.block_minute IS DISTINCT FROM (e.changes#>>'{after,allocations,0,blockMinute}')::integer
      OR a.block_minute IS DISTINCT FROM (SELECT max(minute) FROM unnest(ARRAY[540,660,810,960,1110,1260]) AS minute
        WHERE make_interval(mins=>minute)<=(o.scheduled_for AT TIME ZONE 'America/Toronto')::time-time '00:00')
    )
  )
  AND (SELECT count(*) FROM public.roast_schedule_date r CROSS JOIN public.booking_settings s
    WHERE s.id='default' AND r.day IN (DATE '2026-12-24',DATE '2026-12-25',DATE '2026-12-31')
      AND public.effective_roast_blocks(s.block_minutes,r.day)=ARRAY[540,660,810,960,1110,1260])=3
) AS ok;
