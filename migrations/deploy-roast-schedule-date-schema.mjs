import {up as registerCompatibleSchema} from './deploy-automatic-roast-schema.mjs';

const assignmentSnapshot = 'mtl_operations.roast_assignment_check_snapshot';
const assignmentCheck = 'customer_order_assignment_check';
const assignmentPause = 'mtl_roast_assignment_schema_pause';

async function transaction(client, work) {
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await work();
    await client.query('COMMIT');
  } catch(error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function configureTable(client, owner, runtime, forRegistration) {
  await transaction(client, async () => {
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
  });
}

async function pauseAssignmentCheck(client, orderOwner) {
  await transaction(client, async () => {
    await client.query(`CREATE TABLE ${assignmentSnapshot} (definition text NOT NULL)`);
    await client.query(`SET LOCAL ROLE ${orderOwner}`);
    await client.query('LOCK TABLE public.customer_order IN ACCESS EXCLUSIVE MODE');
    const {rows: [check]} = await client.query(`
      SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='public.customer_order'::regclass AND conname=$1 AND contype='c' AND convalidated`,
      [assignmentCheck]);
    if (!check) throw new Error('Missing validated roast assignment check');
    await client.query(`CREATE FUNCTION public.${assignmentPause}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Roast schedule schema maintenance: retry later' USING ERRCODE='55000'; END $$;
      CREATE TRIGGER ${assignmentPause} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.customer_order
        FOR EACH STATEMENT EXECUTE FUNCTION public.${assignmentPause}();
      ALTER TABLE public.customer_order DROP CONSTRAINT ${assignmentCheck}`);
    await client.query('RESET ROLE');
    await client.query(`INSERT INTO ${assignmentSnapshot} VALUES ($1)`, [check.definition]);
  });
}

async function restoreAssignmentCheck(client, orderOwner) {
  await transaction(client, async () => {
    if (!(await client.query('SELECT to_regclass($1) AS snapshot', [assignmentSnapshot])).rows[0].snapshot) return;
    const {rows} = await client.query(`SELECT definition FROM ${assignmentSnapshot}`);
    if (rows.length !== 1) throw new Error('Invalid roast assignment check snapshot');
    await client.query(`SET LOCAL ROLE ${orderOwner}`);
    await client.query(`ALTER TABLE public.customer_order ADD CONSTRAINT ${assignmentCheck} ${rows[0].definition};
      DROP TRIGGER ${assignmentPause} ON public.customer_order;
      DROP FUNCTION public.${assignmentPause}()`);
    await client.query('RESET ROLE');
    await client.query(`DROP TABLE ${assignmentSnapshot}`);
  });
}

export async function up(client, context) {
  const ordersUser=context.parameters?.ORDERS_SQL_USER;
  if (!ordersUser) throw new Error('Missing Orders runtime identity');
  const {rows:[{owner,order_owner:orderOwner,runtime}]}=await client.query(`
    SELECT quote_ident(pg_get_userbyid(settings.relowner)) AS owner,
      quote_ident(pg_get_userbyid(orders.relowner)) AS order_owner, quote_ident($1) AS runtime
    FROM pg_class settings CROSS JOIN pg_class orders
    WHERE settings.oid='public.booking_settings'::regclass AND orders.oid='public.customer_order'::regclass`,[ordersUser]);
  await restoreAssignmentCheck(client, orderOwner);
  try {
    await configureTable(client,owner,runtime,true);
    await registerCompatibleSchema(client,{...context,firebase:async (...args) => {
      await pauseAssignmentCheck(client, orderOwner);
      try {
        await context.firebase(...args);
      } finally {
        await restoreAssignmentCheck(client, orderOwner);
      }
    }});
  } finally {
    await configureTable(client,owner,runtime,false);
  }
}
