SELECT EXISTS (
  SELECT 1 FROM pg_proc
  WHERE oid = to_regprocedure('public.apply_native_order_pickup(uuid,integer,uuid,integer)')
    AND prosecdef AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    AND NOT EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(proacl, acldefault('f', proowner)))
      WHERE grantee = 0 AND privilege_type = 'EXECUTE'
    )
) AND to_regclass('public.native_order_pickup_context') IS NOT NULL
AND (
  SELECT count(*) = 2 FROM pg_trigger
  WHERE tgenabled = 'O' AND (tgrelid, tgfoid) IN (
    ('public.customer_order'::regclass, 'public.guard_native_order_status()'::regprocedure),
    ('public.payment'::regclass, 'public.guard_native_payment()'::regprocedure)
  )
) AS ok;
