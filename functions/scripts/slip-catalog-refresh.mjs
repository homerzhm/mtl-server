import {target} from '../../scripts/release/config.mjs';
import {assertEnvironment, connect} from '../../scripts/release/database.mjs';
import {saveSlipCatalog} from './slip-catalog.mjs';

if (!process.env.MTL_RELEASE_PRODUCTION_SQL_USER) {
  console.error('Set MTL_RELEASE_PRODUCTION_SQL_USER to your production Cloud SQL IAM login.');
  process.exit(1);
}

try {
  const production = await target('production');
  const {client, close} = await connect(production);
  let products;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '15s'");
    await assertEnvironment(client, production);
    ({rows: products} = await client.query(`
      SELECT id,name,chinese_name AS "chineseName" FROM public.product WHERE is_active ORDER BY id`));
    await client.query('COMMIT');
  } finally {
    await close();
  }
  const {capturedAt} = await saveSlipCatalog(products);
  console.log(`Saved ${products.length} active production products at ${capturedAt}. Restart the slip launcher to load them.`);
} catch (error) {
  console.error(error.message === 'invalid_grant'
    ? 'Google rejected the saved credentials (invalid_grant). Sign in again before refreshing the catalog.'
    : `Could not refresh the production slip catalog. ${error.message}`);
  process.exitCode = 1;
}
