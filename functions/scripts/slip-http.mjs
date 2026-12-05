import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const identity = 'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1';
const functions = 'http://127.0.0.1:5001/demo-mtl/northamerica-northeast1';

async function post(url, data, token) {
  const response = await fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(15000), redirect: 'error',
    headers: {'Content-Type': 'application/json', ...(token ? {Authorization: `Bearer ${token}`} : {})},
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `Local request failed (${response.status})`, {cause: response.status});
  return result;
}

export async function localSession(actor = 'admin') {
  const credentials = {
    requestUri: 'http://127.0.0.1:9099',
    postBody: new URLSearchParams({
      providerId: 'google.com',
      id_token: JSON.stringify({sub: `local-slips-${actor}`, email: `${actor}@slips.example.test`, email_verified: true}),
    }).toString(),
    returnSecureToken: true,
  };
  const signIn = () => post(`${identity}/accounts:signInWithIdp?key=demo-mtl`, credentials);
  const user = await signIn();
  await post(`${identity}/projects/demo-mtl/accounts:update`, {
    localId: user.localId, customAttributes: JSON.stringify({staff: true, admin: actor !== 'staff'}),
  }, 'owner');
  return (await signIn()).idToken;
}

export async function slipCall(name, data, token) {
  return (await post(`${functions}/${name}`, {data}, token)).result;
}

export async function submitAndPoll(photo, token, onStatus = () => {}, requestId = randomUUID(), timeoutMs = 120000) {
  const task = await slipCall('submitOrderSlipTask', {requestId, photoBase64: photo.toString('base64')}, token);
  let status = task.status;
  onStatus(status);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await slipCall('readOrderSlipTasks', {action: 'get', taskId: task.taskId}, token);
    if (result.status !== status) {
      status = result.status;
      onStatus(status);
    }
    if (status === 'READY' || status === 'FAILED') return result;
    await delay(400);
  }
  throw new Error(`Local slip ${task.taskId} is still ${status}; poll its existing task before submitting again`);
}

async function main() {
  const [path, requestId = randomUUID(), ...rest] = process.argv.slice(2);
  if (!path || rest.length || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error('Usage: npm run slips:submit -- <photo.jpg> [request-uuid]');
  }
  const photo = await readFile(path);
  console.error(`Request ${requestId}`);
  const result = await submitAndPoll(photo, await localSession(), status => console.error(status), requestId);
  console.log(JSON.stringify(result, null, 2));
  if (result.status === 'FAILED') process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
