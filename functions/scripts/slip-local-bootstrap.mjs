import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import sharp from 'sharp';
import {catalog, preview} from '../test/slips/fixtures.mjs';
import {localSession, slipCall, submitAndPoll} from './slip-http.mjs';

const url = new URL(process.env.SLIPS_LOCAL_DATABASE_URL ?? '');
assert.equal(process.env.GCLOUD_PROJECT, 'demo-mtl');
assert.equal(url.hostname, '127.0.0.1');
const pool = new Pool({connectionString: url.href});
try {
  const deadline = Date.now() + 30000;
  for (;;) {
    const {rows: [schema]} = await pool.query(
      "SELECT to_regclass('public.order_slip_task') IS NOT NULL AND to_regclass('public.product') IS NOT NULL AS ready");
    if (schema.ready) break;
    if (Date.now() >= deadline) throw new Error('SQL Connect did not initialize the local slip and product tables');
    await delay(250);
  }
  for (const name of ['order-slip-tasks.sql', 'order-slip-deepseek-provider.sql']) {
    await pool.query(await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8'));
  }
  await pool.query(`CREATE TABLE local_slip_photo (
    object_key text PRIMARY KEY, photo bytea NOT NULL, checksum text NOT NULL,
    generation bigint NOT NULL GENERATED ALWAYS AS IDENTITY
  )`);
  for (const [index, item] of [...catalog, {id: randomUUID(), name: 'Roast Chicken retired', chineseName: null}].entries()) {
    await pool.query(`INSERT INTO public.product(id,name,chinese_name,price_cents,is_active,revision,created_at)
      VALUES ($1,$2,$3,1000,$4,0,now())`, [item.id, item.name, item.chineseName, index < catalog.length]);
  }
  if (process.env.SLIPS_LOCAL_MODE === 'fixture') {
    const businessCounts = async () => Promise.all(
      ['client', 'customer_order', 'order_capacity_allocation', 'payment'].map(async table =>
        (await pool.query(`SELECT count(*) FROM public.${table}`)).rows[0].count));
    const before = await businessCounts();
    const token = await localSession();
    const staff = await localSession('staff');
    const otherAdmin = await localSession('other-admin');
    const photo = await sharp({create: {width: 100, height: 200, channels: 3, background: 'white'}}).jpeg().toBuffer();
    const input = {requestId: randomUUID(), photoBase64: photo.toString('base64')};
    await assert.rejects(slipCall('submitOrderSlipTask', input, staff), {cause: 403});
    const ready = await submitAndPoll(photo, token, undefined, input.requestId, 25000);
    assert.equal(ready.status, 'READY', JSON.stringify(ready));
    const {rows: [saved]} = await pool.query(
      'SELECT status, attempts, provider, preview FROM public.order_slip_task WHERE id=$1', [ready.taskId]);
    assert.deepEqual(saved, {status: 'READY', attempts: 1, provider: process.env.SLIPS_LLM_PROVIDER, preview: ready.preview});
    assert.equal(ready.preview.prefill.contactPhoneNumber.value, '+14165550100');
    assert.equal(ready.preview.prefill.depositReceivedCents.value, preview().paperAmounts.payCents.value);
    assert.equal(ready.preview.prefill.items[0].productId.value, catalog[0].id);
    const get = {action: 'get', taskId: ready.taskId};
    const detail = await slipCall('readOrderSlipTasks', {...get, includePhoto: true}, otherAdmin);
    assert.deepEqual(detail.preview, ready.preview);
    assert.equal((await sharp(Buffer.from(detail.photoBase64, 'base64')).metadata()).format, 'jpeg');
    await assert.rejects(slipCall('readOrderSlipTasks', get, staff), {cause: 403});
    const list = await slipCall('readOrderSlipTasks', {action: 'list'}, otherAdmin);
    assert.equal(list.tasks[0].taskId, ready.taskId);
    assert.deepEqual(await businessCounts(), before);
    console.log('Local slip inbox verified through Auth, Functions, SQL Connect PostgreSQL and Tasks.');
  }
} finally {
  await pool.end();
}

if (process.env.SLIPS_LOCAL_MODE === 'live') {
  console.log('Local slip inbox ready. Run npm --prefix functions run slips:submit -- /path/to/synthetic.jpg');
  const stop = setInterval(() => {}, 60000);
  process.once('SIGINT', () => clearInterval(stop));
  process.once('SIGTERM', () => clearInterval(stop));
}
