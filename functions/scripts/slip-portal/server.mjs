import {createServer} from 'node:http';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {localSession, slipCall} from '../slip-http.mjs';

const maxBytes = 4 * 1024 * 1024;
const modelId = /^[a-zA-Z0-9_.-]{1,80}$/;
const providers = ['deepseek', 'openai'];
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/portal.css', ['portal.css', 'text/css; charset=utf-8']],
  ['/portal.js', ['portal.js', 'text/javascript; charset=utf-8']],
]);
const taskRoute = /^\/api\/tasks\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\/(photo|model-outputs))?$/i;

function send(response, status, body, type = 'application/json; charset=utf-8') {
  response.writeHead(status, {'Content-Type': type, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"});
  response.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function body(request, limit) {
  const length = Number(request.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > limit) return undefined;
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function startSlipPortal({provider, model, catalog, catalogInfo, fixture, defaults, keys, workerToken, readModelOutputs, readCurrentPrompts}) {
  // Serve the browser code and routes from the same portal start.
  const staticAssets = new Map(await Promise.all([...assets].map(async ([path, [file, type]]) =>
    [path, [await readFile(new URL(file, import.meta.url)), type]])));
  const models = {...defaults};
  if (providers.includes(provider)) models[provider] = model;
  const ready = () => fixture || provider === 'vertex' || Boolean(keys[provider]);
  const selection = () => ({provider, model: models[provider] ?? model});
  const publicSettings = () => ({...selection(), catalog, catalogInfo, fixture, models,
    configured: Object.fromEntries(providers.map(name => [name, Boolean(keys[name])])), ready: ready()});
  let origin;
  let session;
  let expiresAt;
  function token() {
    if (!session || Date.now() >= expiresAt) {
      expiresAt = Date.now() + 45 * 60 * 1000;
      session = localSession().catch(error => { session = undefined; throw error; });
    }
    return session;
  }

  const server = createServer(async (request, response) => {
    try {
      if (`http://${request.headers.host}` !== origin) return send(response, 403, {error: 'Use the portal loopback address.'});
      const path = request.url;
      if (path.startsWith('/internal/')) {
        if (request.method !== 'GET' || request.headers.authorization !== `Bearer ${workerToken}` || request.headers.origin) {
          return send(response, 404, {error: 'Page unavailable.'});
        }
        if (path === '/internal/selection') return send(response, 200, {selection: selection(), ready: ready()});
        const name = path.slice('/internal/key/'.length);
        if (path.startsWith('/internal/key/') && providers.includes(name)) {
          return send(response, 200, {key: keys[name]});
        }
        return send(response, 404, {error: 'Page unavailable.'});
      }
      if (request.method === 'GET') {
        const asset = staticAssets.get(path);
        if (asset) return send(response, 200, ...asset);
        if (path === '/api/settings') return send(response, 200, publicSettings());
        if (path === '/api/prompts') return send(response, 200, {prompts: readCurrentPrompts()});
        if (path === '/api/tasks') {
          return send(response, 200, await slipCall('readOrderSlipTasks', {action: 'list'}, await token()));
        }
        const match = path.match(taskRoute);
        if (match) {
          const [, taskId, view] = match;
          if (view === 'model-outputs') return send(response, 200, {outputs: await readModelOutputs(taskId)});
          const photo = view === 'photo';
          const task = await slipCall('readOrderSlipTasks', {action: 'get', taskId, includePhoto: Boolean(photo)}, await token());
          return photo
            ? send(response, 200, Buffer.from(task.photoBase64, 'base64'), 'image/jpeg')
            : send(response, 200, task);
        }
      }
      if (request.method === 'POST' && (path === '/api/settings' || path === '/api/tasks')) {
        if (request.headers.origin !== origin) return send(response, 403, {error: 'Open the portal to make changes.'});
        if (path === '/api/settings') {
          const input = await body(request, 4096);
          if (!input || request.headers['content-type'] !== 'application/json') {
            return send(response, 400, {error: 'Invalid model settings.'});
          }
          let settings;
          try { settings = JSON.parse(input); }
          catch { return send(response, 400, {error: 'Invalid model settings.'}); }
          const {provider: nextProvider, model: nextModel, key} = settings ?? {};
          if (!providers.includes(nextProvider) || typeof nextModel !== 'string' || !modelId.test(nextModel)
              || (key !== undefined && (typeof key !== 'string' || !/^[!-~]{1,2048}$/.test(key)))) {
            return send(response, 400, {error: 'Use a valid provider, model ID, and API key.'});
          }
          if (key) keys[nextProvider] = key;
          models[nextProvider] = nextModel;
          provider = nextProvider;
          return send(response, 200, publicSettings());
        }

        if (request.headers['content-type'] !== 'image/jpeg') return send(response, 415, {error: 'Choose a JPEG image.'});
        const photo = await body(request, maxBytes);
        if (!photo) return send(response, 413, {error: 'Choose a JPEG up to 4 MiB.'});
        if (!ready()) return send(response, 400, {error: 'Add an API key in Model settings before running a slip.'});
        const task = await slipCall('submitOrderSlipTask', {
          requestId: request.headers['x-slip-request-id'], photoBase64: photo.toString('base64'),
        }, await token());
        return send(response, 202, task);
      }
      return send(response, 404, {error: 'Page unavailable.'});
    } catch (error) {
      const status = [400, 401, 403, 404, 409, 429, 503].includes(error.cause) ? error.cause : 502;
      send(response, status, {error: status === 502 ? 'The local emulator is unavailable.' : error.message});
    }
  });
  server.listen(4173, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
  return {origin, close: () => server.close()};
}
