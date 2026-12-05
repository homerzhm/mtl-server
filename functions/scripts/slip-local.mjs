import EmbeddedPostgres from 'embedded-postgres';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
import {cp, mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {preview} from '../test/slips/fixtures.mjs';

const {values} = parseArgs({options: {
  provider: {type: 'string', default: 'deepseek'},
  'vertex-project': {type: 'string'},
  fixture: {type: 'boolean'},
  check: {type: 'boolean'},
}});
const {provider, fixture, check} = values;
if (check && !fixture) throw new Error('Use --fixture with --check');
const vertexProject = values['vertex-project'];
if (!['deepseek', 'openai', 'vertex'].includes(provider)) throw new Error('Choose deepseek, openai or vertex');
if (!fixture && provider === 'vertex' &&
    (!vertexProject || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(vertexProject) || vertexProject.startsWith('demo-'))) {
  throw new Error('Pass the model billing project with --vertex-project for Vertex');
}

const url = 'postgresql://postgres:test-only@127.0.0.1:15433/restaurant?sslmode=disable';
const settings = {
  STAFF_REGION: 'northamerica-northeast1',
  SLIPS_REGION: 'northamerica-northeast1',
  SLIPS_BUCKET: 'demo-mtl-order-slips',
  SLIPS_LLM_PROVIDER: provider,
  SLIPS_OPENAI_SECRET: 'mtl-slips-openai',
  SLIPS_DEEPSEEK_SECRET: 'mtl-slips-deepseek',
  SLIPS_OPENAI_MODEL: process.env.SLIPS_OPENAI_MODEL ?? 'gpt-5.4-mini',
  SLIPS_VERTEX_LOCATION: process.env.SLIPS_VERTEX_LOCATION ?? 'northamerica-northeast1',
  SLIPS_VERTEX_REQUEST_TYPE: process.env.SLIPS_VERTEX_REQUEST_TYPE ?? 'dedicated',
};
for (const topic of ['STAFF', 'ORDERS', 'REPORT', 'SLIPS']) {
  settings[`${topic}_SQL_INSTANCE`] = 'unused-emulator';
  settings[`${topic}_SQL_USER`] = 'postgres';
  settings[`${topic}_SQL_DATABASE`] = 'restaurant';
  settings[`${topic}_RUNTIME_SERVICE_ACCOUNT`] = `${topic.toLowerCase()}-local@demo-mtl.iam.gserviceaccount.com`;
  settings[`${topic}_LOCAL_DATABASE_URL`] = url;
}
for (const setting of Object.values(settings)) {
  if (/\r|\n/.test(setting)) throw new Error('Invalid multiline emulator setting');
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'mtl-slips-local-'));
const source = join(directory, 'functions');
const pg = new EmbeddedPostgres({
  databaseDir: join(directory, 'pg'), user: 'postgres', password: 'test-only',
  port: 15433, persistent: true, onLog: () => {}, onError: () => {},
});
const require = createRequire(import.meta.url);
const compile = [require.resolve('typescript/bin/tsc'), '-p', join(root, 'functions/tsconfig.json'), '--outDir', join(source, 'lib')];
const env = {...process.env, ...settings, GCLOUD_PROJECT: 'demo-mtl', GOOGLE_CLOUD_PROJECT: 'demo-mtl',
  FIREBASE_DATACONNECT_POSTGRESQL_STRING: url, CI: 'true', FIREBASE_CLI_DISABLE_UPDATE_CHECK: 'true',
  XDG_CONFIG_HOME: join(directory, 'config'),
  SLIPS_LOCAL_MODE: fixture ? 'fixture' : 'live',
  SLIPS_LOCAL_PORTAL_TOKEN: randomBytes(32).toString('hex'),
  SLIPS_LOCAL_CHECK: check ? 'true' : 'false',
  SLIPS_LOCAL_VERTEX_PROJECT: vertexProject ?? '',
  SLIPS_LOCAL_FIXTURE: join(directory, 'model.json')};
const childExit = child => new Promise((complete, reject) => {
  child.once('error', reject);
  child.once('exit', (code, signal) => complete(code ?? (signal ? 0 : 1)));
});

let started = false;
let watcher;
let emulator;
let stopping = false;
function stop() {
  stopping = true;
  if (emulator?.pid && emulator.exitCode === null && !emulator.signalCode) {
    // The Firebase CLI and its bootstrap command both need the interrupt.
    try { process.kill(-emulator.pid, 'SIGINT'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
try {
  await mkdir(source);
  await cp(join(root, 'functions/package.json'), join(source, 'package.json'));
  await symlink(join(root, 'functions/node_modules'), join(source, 'node_modules'), 'dir');
  await symlink(join(root, 'functions/scripts/slip-local-bootstrap.mjs'), join(directory, 'bootstrap.mjs'));
  await writeFile(join(source, '.env.local'), Object.entries(settings).map(([key, value]) => `${key}=${value}`).join('\n') + '\n');
  if (fixture) {
    const {sources, prefill, paperAmounts} = preview();
    const replies = {order_slip_transcript: {sources}, order_slip_review: {sourceCorrections: [], prefill, paperAmounts}};
    const modelReplies = check ? {
      'invalid-review-fixture': {...replies, order_slip_review: {invalid: true}},
    } : {};
    await writeFile(env.SLIPS_LOCAL_FIXTURE, JSON.stringify({replies, modelReplies}), {mode: 0o600});
    delete env.DEEPSEEK_API_KEY;
    delete env.OPENAI_API_KEY;
  }
  const config = join(directory, 'firebase.json');
  const address = port => ({host: '127.0.0.1', port});
  await writeFile(config, JSON.stringify({
    dataconnect: {source: join(root, 'dataconnect')},
    functions: [{source: 'functions', codebase: 'server', runtime: 'nodejs22'}],
    emulators: {auth: address(9099), functions: address(5001), dataconnect: address(9399),
      tasks: address(9499), hub: address(4400), logging: address(4500), ui: {enabled: false}},
  }));
  const build = spawn(process.execPath, compile, {stdio: 'inherit'});
  if (await childExit(build)) throw new Error('Initial Functions build failed');
  if (!stopping) {
    await pg.initialise();
    await pg.start();
    started = true;
    await pg.createDatabase('restaurant');
  }
  if (!stopping) {
    if (!check) watcher = spawn(process.execPath, [...compile, '--watch', '--preserveWatchOutput'], {stdio: 'inherit'});
    const args = ['emulators:exec', '--config', config, '--project', 'demo-mtl',
      '--only', 'auth,functions,dataconnect,tasks', 'node bootstrap.mjs'];
    const cli = process.env.MTL_FIREBASE_CLI;
    emulator = spawn(cli ? process.execPath : 'firebase', cli ? [resolve(cli), ...args] : args,
      {cwd: directory, env, stdio: 'inherit', detached: true});
    const code = await childExit(emulator);
    if (!stopping) process.exitCode = code;
  }
} finally {
  process.removeListener('SIGINT', stop);
  process.removeListener('SIGTERM', stop);
  if (watcher?.pid && watcher.exitCode === null && !watcher.signalCode) {
    const done = childExit(watcher);
    watcher.kill();
    await done;
  }
  try { if (started) await pg.stop(); }
  finally { await rm(directory, {recursive: true, force: true}); }
}
