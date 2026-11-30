SELECT count(*) = 2 AND bool_and(p.prosecdef AND
  has_table_privilege(p.proowner, 'public.native_order_pickup_context', 'SELECT')) AS ok
FROM pg_proc p
WHERE p.oid IN ('public.guard_native_order_status()'::regprocedure,
  'public.guard_native_payment()'::regprocedure);
