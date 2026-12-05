import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, rm, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {catalog as fixtureProducts} from '../test/slips/fixtures.mjs';

export const snapshotPath = fileURLToPath(new URL('../../.local-slip-catalog/products.json', import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validate(snapshot) {
  if (snapshot?.version !== 1 || typeof snapshot.capturedAt !== 'string' ||
      !Number.isFinite(Date.parse(snapshot.capturedAt)) || !Array.isArray(snapshot.products)) {
    throw new Error('Invalid slip catalog snapshot');
  }
  const ids = new Set();
  const products = snapshot.products.map(product => {
    if (typeof product?.id !== 'string' || !uuid.test(product.id) || ids.has(product.id) ||
        typeof product.name !== 'string' || (product.chineseName !== null && typeof product.chineseName !== 'string')) {
      throw new Error('Invalid slip catalog product');
    }
    const {id, name, chineseName} = product;
    ids.add(id);
    return {id, name, chineseName};
  });
  return {version: 1, capturedAt: snapshot.capturedAt, products};
}

export async function saveSlipCatalog(products, path = snapshotPath) {
  const snapshot = validate({version: 1, capturedAt: new Date().toISOString(), products});
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  try {
    await writeFile(temporary, JSON.stringify(snapshot, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    await rename(temporary, path);
  } finally {
    await rm(temporary, {force: true});
  }
  return snapshot;
}

export async function loadSlipCatalog({fixture, path = snapshotPath}) {
  const synthetic = {products: fixtureProducts, source: 'synthetic', capturedAt: null, warning: null};
  if (fixture) return synthetic;
  try {
    const {products, capturedAt} = validate(JSON.parse(await readFile(path, 'utf8')));
    return {products, capturedAt, source: 'production', warning: null};
  } catch (error) {
    const reason = error.code === 'ENOENT' ? 'is missing' : 'could not be loaded';
    return {...synthetic, warning: `The production catalog snapshot ${reason}. Using synthetic products. Run npm --prefix functions run slips:catalog:refresh and restart to load it.`};
  }
}

export async function seedSlipCatalog(pool, {products, source}) {
  const synthetic = source === 'synthetic';
  const rows = products.map(product => ({...product, active: true}));
  if (synthetic) rows.push({id: randomUUID(), name: 'Roast Chicken retired', chineseName: null, active: false});
  await pool.query(`INSERT INTO public.product(id,name,chinese_name,price_cents,is_active,revision,created_at)
    SELECT id,name,"chineseName",$2,active,0,now()
    FROM jsonb_to_recordset($1::jsonb) AS product(id uuid,name text,"chineseName" text,active boolean)`,
  [JSON.stringify(rows), synthetic ? 1000 : 0]);
}
