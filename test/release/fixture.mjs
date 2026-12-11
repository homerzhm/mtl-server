import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {Client,transactionBody} from '../../scripts/release/database.mjs';
import {root,json} from '../../scripts/release/config.mjs';
import {policies} from '../../scripts/release/permissions.mjs';
export async function fixture() {
  if(process.env.GCLOUD_PROJECT!=='demo-mtl'||process.env.MTL_RELEASE_TEST_DATABASE_URL!=='postgresql://postgres:test-only@127.0.0.1:15433/restaurant?sslmode=disable') throw new Error('Release integration tests require isolated local runner');
  const encode=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
  const token=`${encode({alg:'none'})}.${encode({sub:'release-test',aud:'demo-mtl',iss:'https://securetoken.google.com/demo-mtl',firebase:{sign_in_provider:'google.com'},iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600})}.`;
  if(process.env.MTL_RELEASE_TEST_SQL_REGION!=='northamerica-northeast2') throw new Error('Release test requires production SQL region');
  const response=await fetch(`http://127.0.0.1:9399/v1/projects/demo-mtl/locations/${process.env.MTL_RELEASE_TEST_SQL_REGION}/services/restaurant/connectors/staff-admin:executeQuery`,{method:'POST',headers:{'Content-Type':'application/json','x-firebase-auth-token':token},body:JSON.stringify({operationName:'ListProducts',variables:{}})});
  const body=await response.json();if(!response.ok||body.errors?.length) throw new Error(JSON.stringify(body));
  const client=new Client({connectionString:process.env.MTL_RELEASE_TEST_DATABASE_URL});await client.connect();
  const manifest=await json(join(root,'release/manifest.json'));
  await client.query(await readFile(join(root,'release/operations.sql'),'utf8'));
  const superseded=new Set(manifest.migrations.map(migration=>migration.supersedes));
  for(const migration of manifest.migrations.filter(x=>x.mode==='transaction'&&!superseded.has(x.id))) {
    const sql = await readFile(join(root,migration.file),'utf8');
    await client.query(`BEGIN;${transactionBody(sql)}COMMIT;`);
  }
  return client;
}
export async function grantFixtures(client) {
  await client.query(`CREATE ROLE release_staff; CREATE ROLE release_orders; CREATE ROLE release_report; CREATE ROLE release_slips;
    CREATE ROLE firebasereader_release; CREATE ROLE firebasewriter_release;
    CREATE ROLE firebasereader_restaurant_public; CREATE ROLE firebasewriter_restaurant_public;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  for(const [topic,policy] of Object.entries(policies)) {
    const role=`release_${topic.toLowerCase()}`;
    await client.query(`GRANT CONNECT ON DATABASE restaurant TO ${role}; GRANT USAGE ON SCHEMA public TO ${role}`);
    for(const [privilege,tables] of [['SELECT',policy.select],['INSERT',policy.insert],['DELETE',policy.delete??[]]]) for(const table of tables) await client.query(`GRANT ${privilege} ON public.${table} TO ${role}`);
    for(const [table,columns] of Object.entries(policy.selectColumns??{})) await client.query(`GRANT SELECT(${columns.join(',')}) ON public.${table} TO ${role}`);
    for(const [table,columns] of Object.entries(policy.update)) await client.query(`GRANT UPDATE${columns==='*'?'':`(${columns.join(',')})`} ON public.${table} TO ${role}`);
    for(const name of policy.execute) await client.query(`GRANT EXECUTE ON FUNCTION public.${name} TO ${role}`);
  }
}
export const parameters={STAFF_SQL_USER:'release_staff',ORDERS_SQL_USER:'release_orders',REPORT_SQL_USER:'release_report',SLIPS_SQL_USER:'release_slips'};
