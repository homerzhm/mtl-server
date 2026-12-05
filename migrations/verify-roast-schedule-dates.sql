SELECT to_regclass('public.roast_schedule_date') IS NOT NULL
  AND EXISTS(SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.roast_schedule_date'::regclass AND tgname='roast_schedule_date_guard' AND tgenabled='O')
  AND EXISTS(SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.roast_schedule_date'::regclass AND tgname='booking_capacity_lock' AND tgenabled='O')
  AND position('effective_roast_blocks' IN pg_get_functiondef('public.guard_capacity_allocation()'::regprocedure))>0
  AND position('effective_roast_blocks' IN pg_get_functiondef(
    'public.apply_native_order_edit(uuid,integer,jsonb,jsonb,jsonb)'::regprocedure))>0 AS ok;
