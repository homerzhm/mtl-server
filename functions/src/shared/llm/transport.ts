import {GoogleRequest, readJson} from '../transport';
import {ProviderRequest} from './providers';

export function vertexRequest(google: GoogleRequest): ProviderRequest {
  return async (url, body, signal, headers) =>
    readJson(await google(url, {method: 'POST', body: JSON.stringify(body), headers, signal}));
}

export function apiKeyRequest(key: string): ProviderRequest {
  return async (url, body, signal) => readJson(await fetch(url, {
    method: 'POST', redirect: 'error', headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json'},
    body: JSON.stringify(body), signal,
  }));
}
