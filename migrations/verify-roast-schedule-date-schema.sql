SELECT EXISTS(SELECT 1 FROM pg_constraint
  WHERE conrelid=to_regclass('public.roast_schedule_date') AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (day)') AS ok;
