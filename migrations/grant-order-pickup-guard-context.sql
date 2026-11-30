BEGIN;
SET LOCAL lock_timeout = '10s';

DO $$
DECLARE guard_owner name;
BEGIN
  FOR guard_owner IN
    SELECT DISTINCT pg_get_userbyid(p.proowner)
    FROM pg_proc p
    WHERE p.oid IN ('public.guard_native_order_status()'::regprocedure,
      'public.guard_native_payment()'::regprocedure)
  LOOP
    IF NOT has_table_privilege(guard_owner, 'public.native_order_pickup_context', 'SELECT') THEN
      EXECUTE format('GRANT SELECT ON public.native_order_pickup_context TO %I', guard_owner);
    END IF;
  END LOOP;
END $$;

COMMIT;
