import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFile, readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import sharp from 'sharp';
import {catalog, preview} from '../test/slips/fixtures.mjs';
import {loadSlipCatalog, seedSlipCatalog} from './slip-catalog.mjs';
import {localSession, slipCall, submitAndPoll} from './slip-http.mjs';
import {startSlipPortal} from './slip-portal/server.mjs';

const provider = process.env.SLIPS_LLM_PROVIDER;
const defaults = {deepseek: 'deepseek-flash', openai: process.env.SLIPS_OPENAI_MODEL};
const model = provider === 'vertex' ? 'gemini-3.8-flash' : defaults[provider];
const workerToken = process.env.SLIPS_LOCAL_PORTAL_TOKEN;
const check = process.env.SLIPS_LOCAL_CHECK === 'true';
const fixture = process.env.SLIPS_LOCAL_MODE === 'fixture';

const url = new URL(process.env.SLIPS_LOCAL_DATABASE_URL ?? '');
assert.equal(process.env.GCLOUD_PROJECT, 'demo-mtl');
assert.equal(url.hostname, '127.0.0.1');
if (!/^[0-9a-f]{64}$/.test(workerToken ?? '')) throw new Error('Local portal token unavailable');
const pool = new Pool({connectionString: url.href});
pool.on('error', () => console.warn('Local slip database connection closed.'));
async function readModelOutputs(taskId) {
  const {rows} = await pool.query(`
    SELECT task.provider, task.model, attempt, stage, elapsed_ms AS "elapsedMs",
      instructions, input_text AS "inputText", output, failure
    FROM local_slip_model_output AS trace
    JOIN public.order_slip_task AS task ON task.id = trace.task_id
    WHERE task.id = $1 AND task.expires_at > now()
    ORDER BY attempt, CASE stage WHEN 'order_slip_transcript' THEN 0 ELSE 1 END`, [taskId]);
  return rows.map(row => ({...row, output: row.output?.toString('utf8') ?? null}));
}
const require = createRequire(import.meta.url);
const promptModule = require.resolve(resolve('functions/lib/slips/model.js'));

function readCurrentPrompts() {
  // Match the build watched by the Functions emulator after each successful edit.
  delete require.cache[promptModule];
  const {transcriptionInstruction, reviewInstruction} = require(promptModule);
  return {transcription: transcriptionInstruction, review: reviewInstruction};
}

let portal;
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
  await pool.query(`CREATE TABLE local_slip_model_output (
    task_id uuid NOT NULL REFERENCES public.order_slip_task(id) ON DELETE CASCADE,
    attempt integer NOT NULL, stage text NOT NULL, elapsed_ms integer NOT NULL,
    instructions text NOT NULL, input_text jsonb NOT NULL, output bytea, failure text,
    PRIMARY KEY (task_id, attempt, stage)
  )`);
  const {products, ...catalogInfo} = await loadSlipCatalog({fixture});
  await seedSlipCatalog(pool, {products, source: catalogInfo.source});
  if (catalogInfo.warning) console.warn(catalogInfo.warning);
  portal = await startSlipPortal({
    provider, model, defaults, catalog: products, catalogInfo, workerToken, fixture,
    keys: {deepseek: process.env.DEEPSEEK_API_KEY?.trim(), openai: process.env.OPENAI_API_KEY?.trim()},
    readModelOutputs, readCurrentPrompts,
  });
  if (check) {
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
    const page = await fetch(portal.origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /id="catalog-status"/);
    const testKey = 'portal-fixture-key';
    const settingsUrl = `${portal.origin}/api/settings`;
    const modelChange = await fetch(settingsUrl, {
      method: 'POST', headers: {Origin: portal.origin, 'Content-Type': 'application/json'},
      body: JSON.stringify({provider: 'openai', model: 'fixture-openai-model', key: testKey}),
    });
    assert.equal(modelChange.status, 200);
    const updatedSettings = await modelChange.json();
    assert.deepEqual(updatedSettings.catalog, catalog);
    assert.deepEqual(updatedSettings.catalogInfo, {source: 'synthetic', capturedAt: null, warning: null});
    assert.equal(updatedSettings.configured.openai, true);
    assert.equal(updatedSettings.model, 'fixture-openai-model');
    assert.doesNotMatch(JSON.stringify(updatedSettings), /portal-fixture-key/);
    assert.doesNotMatch(await (await fetch(settingsUrl)).text(), /portal-fixture-key/);
    const internalKey = `${portal.origin}/internal/key/openai`;
    assert.equal((await fetch(internalKey)).status, 404);
    const internalResponse = await fetch(internalKey, {headers: {Authorization: `Bearer ${workerToken}`}});
    assert.equal((await internalResponse.json()).key, testKey);

    const requestId = randomUUID();
    const submitted = await fetch(`${portal.origin}/api/tasks`, {
      method: 'POST', headers: {Origin: portal.origin, 'Content-Type': 'image/jpeg', 'X-Slip-Request-Id': requestId}, body: photo,
    });
    assert.equal(submitted.status, 202, await submitted.clone().text());
    const taskUrl = `${portal.origin}/api/tasks/${requestId}`;
    const pollUntil = Date.now() + 25000;
    let portalTask;
    do {
      const response = await fetch(taskUrl);
      assert.equal(response.status, 200);
      portalTask = await response.json();
      if (portalTask.status === 'READY' || portalTask.status === 'FAILED') break;
      await delay(400);
    } while (Date.now() < pollUntil);
    assert.equal(portalTask.status, 'READY', JSON.stringify(portalTask));
    assert.deepEqual(portalTask.preview, ready.preview);
    const {rows} = await pool.query('SELECT provider, model FROM public.order_slip_task WHERE id=$1', [requestId]);
    assert.deepEqual(rows[0], {provider: 'openai', model: 'fixture-openai-model'});
    const savedPhoto = await fetch(`${taskUrl}/photo`);
    assert.equal(savedPhoto.headers.get('content-type'), 'image/jpeg');
    assert.equal((await sharp(Buffer.from(await savedPhoto.arrayBuffer())).metadata()).format, 'jpeg');
    const {tasks} = await (await fetch(`${portal.origin}/api/tasks`)).json();
    assert.equal(tasks[0].taskId, requestId);
    const stageOutputs = async taskId => {
      const response = await fetch(`${portal.origin}/api/tasks/${taskId}/model-outputs`);
      assert.equal(response.status, 200);
      return (await response.json()).outputs;
    };
    const outputs = await stageOutputs(requestId);
    assert.deepEqual(outputs.map(output => [output.attempt, output.stage, output.model, output.failure]), [
      [1, 'order_slip_transcript', 'fixture-openai-model', null],
      [1, 'order_slip_review', 'fixture-openai-model', null],
    ]);
    assert.deepEqual(JSON.parse(outputs[0].output), {sources: preview().sources});
    assert.equal(JSON.parse(outputs[1].output).prefill.contactPhoneNumber.value, '416-555-0100');
    const promptResponse = await fetch(`${portal.origin}/api/prompts`);
    assert.equal(promptResponse.status, 200);
    const {prompts} = await promptResponse.json();
    assert.equal(outputs[0].instructions, prompts.transcription);
    assert.equal(outputs[1].instructions, prompts.review);
    assert.match(prompts.transcription, /Transcribe one photographed/);
    assert.deepEqual(outputs[0].inputText, []);
    const [reviewInput] = outputs[1].inputText.map(text => JSON.parse(text));
    assert.deepEqual(reviewInput.sources, preview().sources);
    assert.deepEqual(reviewInput.catalog, catalog);
    assert.equal(portalTask.preview.prefill.contactPhoneNumber.value, '+14165550100');

    const invalidModel = await fetch(settingsUrl, {
      method: 'POST', headers: {Origin: portal.origin, 'Content-Type': 'application/json'},
      body: JSON.stringify({provider: 'openai', model: 'invalid-review-fixture'}),
    });
    assert.equal(invalidModel.status, 200);
    const invalidTask = await submitAndPoll(photo, token, undefined, undefined, 25000);
    assert.equal(invalidTask.failureCode, 'invalid_preview');
    const invalidOutputs = await stageOutputs(invalidTask.taskId);
    assert.equal(invalidOutputs.length, 2);
    assert.deepEqual(JSON.parse(invalidOutputs[1].output), {invalid: true});
    const promptEdit = ' Fixture prompt edit.';
    await appendFile(promptModule, `\nexports.transcriptionInstruction += ${JSON.stringify(promptEdit)};\n`);
    const refreshed = await (await fetch(`${portal.origin}/api/prompts`)).json();
    assert.equal(refreshed.prompts.transcription, prompts.transcription + promptEdit);
    assert.equal((await stageOutputs(requestId))[0].instructions, prompts.transcription);
    assert.deepEqual(await businessCounts(), before);
    console.log('Local slip inbox verified through Auth, Functions, SQL Connect PostgreSQL and Tasks.');
  }
} catch (error) {
  portal?.close();
  await pool.end();
  throw error;
}

function stop() {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  portal.close();
  return pool.end();
}
if (check) await stop();
else {
  console.log(`Local slip inbox ready. Open the Slip Debugger at ${portal.origin}`);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
