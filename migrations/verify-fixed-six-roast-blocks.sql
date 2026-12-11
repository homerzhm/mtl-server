SELECT public.effective_roast_blocks(ARRAY[660,780,930,1080],'-infinity'::date)=ARRAY[660,780,930,1080]
  AND NOT EXISTS (
    SELECT 1 FROM public.roast_schedule_date
    WHERE public.effective_roast_blocks(ARRAY[660,780,930,1080],day)
      IS DISTINCT FROM ARRAY[540,660,810,960,1110,1260]
  )
  AND EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.roast_schedule_date'::regclass
      AND tgname='roast_schedule_date_guard' AND tgenabled='O'
      AND tgtype=29 AND tgfoid='public.guard_roast_schedule_date()'::regprocedure
  ) AS ok;
