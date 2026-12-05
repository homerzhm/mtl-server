import {up as registerCompatibleSchema} from './deploy-automatic-roast-schema.mjs';

async function configureTable(client, owner, runtime, forRegistration) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query(`SET LOCAL ROLE ${owner}`);
    await client.query(`CREATE TABLE IF NOT EXISTS public.roast_schedule_date (day date PRIMARY KEY);
      REVOKE ALL ON public.roast_schedule_date FROM PUBLIC;
      GRANT SELECT, INSERT, DELETE ON public.roast_schedule_date TO ${runtime}`);
    const {rows:roles}=await client.query(`SELECT quote_ident(rolname) AS role FROM pg_roles
      WHERE rolname LIKE 'firebasereader_%' OR rolname LIKE 'firebasewriter_%'`);
    for (const {role} of roles) {
      await client.query(`REVOKE ALL ON public.roast_schedule_date FROM ${role}`);
      if (forRegistration) await client.query(`GRANT REFERENCES ON public.roast_schedule_date TO ${role}`);
    }
    await client.query('COMMIT');
  } catch(error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function up(client, context) {
  const ordersUser=context.parameters?.ORDERS_SQL_USER;
  if (!ordersUser) throw new Error('Missing Orders runtime identity');
  const {rows:[{owner,runtime}]}=await client.query(`
    SELECT quote_ident(pg_get_userbyid(relowner)) AS owner, quote_ident($1) AS runtime
    FROM pg_class WHERE oid='public.booking_settings'::regclass`,[ordersUser]);
  try {
    await configureTable(client,owner,runtime,true);
    await registerCompatibleSchema(client,context);
  } finally {
    await configureTable(client,owner,runtime,false);
  }
}
