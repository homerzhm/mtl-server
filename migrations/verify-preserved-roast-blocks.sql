SELECT public.effective_roast_blocks(ARRAY[660,780,930,1080],'-infinity'::date)=ARRAY[660,780,930,1080]
  AND NOT EXISTS (
    SELECT 1 FROM public.roast_schedule_date r
    LEFT JOIN mtl_operations.roast_schedule_snapshot s USING (day)
    WHERE public.effective_roast_blocks(ARRAY[660,780,930,1080],r.day)
      IS DISTINCT FROM COALESCE(s.block_minutes, ARRAY[540,660,810,960,1110,1260])
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.order_capacity_allocation a
    JOIN public.customer_order o ON o.id=a.order_id
    CROSS JOIN public.booking_settings s
    WHERE s.id='default' AND o.status<>'CANCELLED'
      AND a.pickup_day >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Toronto')::date
      AND a.block_minute <> ALL(public.effective_roast_blocks(s.block_minutes,a.pickup_day))
  )
  AND EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.roast_schedule_date'::regclass
      AND tgname='roast_schedule_date_guard' AND tgenabled='O'
      AND tgtype=29 AND tgfoid='public.guard_roast_schedule_date()'::regprocedure
  ) AS ok;
